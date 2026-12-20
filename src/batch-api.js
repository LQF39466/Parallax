import { setTimeout as delay } from "node:timers/promises";
import { batchEndpoint } from "./endpoints.js";
import { credential, invoke } from "./providers.js";
import { captureUsage } from "./usage.js";

// Use the same SDK serialization, extraBody merging and result validation as online
// requests. The codec has no real key and cannot send a generation request.
export async function encodeBatchBody(config, query, signal) {
  const stop = Error("Batch body captured");
  let body;
  try {
    await invoke({ ...config, stream: false }, query, {
      signal,
      localFetch: async (_, init) => {
        body = JSON.parse(init.body);
        throw stop;
      },
    });
  } catch (error) {
    if (error !== stop) throw error;
  }
  if (!body) throw Error("未生成批量请求体");
  delete body.stream;
  delete body.stream_options;
  return body;
}

export async function decodeBatchResult(config, row, signal) {
  if (row.error || !row.body || row.status >= 400) {
    const error = row.error || row.body?.error || { message: "Batch 缺少结果" };
    const usage = row.body?.usage ?? row.body?.usageMetadata ?? error.usage;
    const capture = { requestId: row.requestId ?? null };
    if (usage) captureUsage(capture, usage, config.provider);
    throw Object.assign(Error(error.message || JSON.stringify(error)), {
      responseBody: JSON.stringify(error), statusCode: row.status || error.status_code || error.code, capture,
    });
  }
  let consumed = false;
  return invoke({ ...config, stream: false }, { prompt: "batch" }, {
    signal,
    localFetch: async () => {
      if (consumed) throw Error("Batch 不支持自动追加生成");
      consumed = true;
      return new Response(JSON.stringify(row.body), { headers: {
        "Content-Type": "application/json",
        ...(row.requestId && { "x-request-id": row.requestId }),
      } });
    },
  });
}

const endpoints = { chat: "/v1/chat/completions", responses: "/v1/responses", anthropic: "/v1/messages" };

function resource(id) {
  // Never follow result URLs or redirects with provider credentials.
  if (typeof id !== "string" || !/^[\w-][\w.:-]{0,511}$/.test(id)) throw Error("无效的 Batch 资源 ID");
  return encodeURIComponent(id);
}

export function remoteId(value, kind) {
  const id = kind === "google" && typeof value === "string" ? value.replace(/^batches\//, "") : value;
  resource(id);
  return id;
}

async function readText(response, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body || []) {
    if ((bytes += chunk.length) > limit) {
      if (response.ok) throw Error("Batch 返回内容过大，请减小 batchSize");
      break;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function* lines(response) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    const rows = pending.split("\n");
    pending = rows.pop();
    if (pending.length > 32_000_000) throw Error("Batch 结果单行过大");
    for (const line of rows) if (line.trim()) yield JSON.parse(line);
  }
  pending += decoder.decode();
  if (pending.trim()) yield JSON.parse(pending);
}

export class BatchAPI {
  constructor(config, signal) {
    Object.assign(this, batchEndpoint(config));
    this.config = config;
    this.signal = signal;
    this.endpoint = endpoints[this.protocol];
    this.key = credential(config.provider);
  }

  async request(path, body, stream = false) {
    const headers = this.kind === "google" ? { "x-goog-api-key": this.key }
      : this.kind === "anthropic" ? { "x-api-key": this.key, "anthropic-version": "2023-06-01" }
      : { Authorization: "Bearer " + this.key };
    const timeout = AbortSignal.timeout(this.config.timeout?.totalMs ?? 300_000);
    const signal = this.signal ? AbortSignal.any([timeout, this.signal]) : timeout;
    const method = body === undefined ? "GET" : "POST";
    if (body !== undefined && !(body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }
    const res = await fetch(this.base + path, { method, headers, body, signal, redirect: "error" });
    if (!res.ok) {
      const detail = (await readText(res, 64_000)).replaceAll(this.key, "[REDACTED]");
      throw Object.assign(Error("Batch HTTP " + res.status + " " + detail.slice(0, 800)), {
        statusCode: res.status, responseBody: detail,
      });
    }
    if (stream) return res;
    const text = await readText(res, 128_000_000);
    return text ? JSON.parse(text) : {};
  }

  entry(custom_id, body) {
    switch (this.kind) {
      case "google": return { request: body, metadata: { key: custom_id } };
      case "anthropic": return { custom_id, params: body };
      case "opencode": return { custom_id, body };
      case "files": return { custom_id, method: "POST", url: this.endpoint, body };
    }
  }

  async submit(name, entries, beforeCreate) {
    const { model, provider } = this.config;
    let body, path = "/batches";
    switch (this.kind) {
      case "google":
        path = "/models/" + resource(model) + ":batchGenerateContent";
        body = { batch: { display_name: name, input_config: { requests: { requests: entries } } } };
        break;
      case "anthropic":
        path = "/messages/batches";
        body = { requests: entries };
        break;
      case "opencode":
        body = { endpoint: this.endpoint, model, requests: entries };
        break;
      case "files": {
        const form = new FormData();
        form.set("purpose", "batch");
        form.set("file", new Blob(entries.map(e => JSON.stringify(e) + "\n"),
          { type: "application/jsonl" }), name + ".jsonl");
        let file = await this.request("/files", form);
        const id = resource(file.id);
        for (let n = 0; ["pending", "processing", "uploaded"].includes(file.status); n++) {
          if (n === 60) throw Error("上传文件尚未就绪，未创建 Batch");
          await delay(2000, undefined, { signal: this.signal });
          file = await this.request("/files/" + id);
        }
        if (["error", "failed"].includes(file.status)) throw Error("Batch 文件处理失败");
        body = { input_file_id: file.id, endpoint: this.endpoint, completion_window: "24h",
          ...(provider === "mimo" ? { name } : { metadata: { llm_req: name } }) };
        break;
      }
    }
    beforeCreate();
    const result = await this.request(path, body);
    return remoteId(this.kind === "google" ? result.name : result.id, this.kind);
  }

  path(id) {
    return (this.kind === "anthropic" ? "/messages" : "") + "/batches/" + resource(id);
  }

  cancel(id) {
    return this.request(this.path(id) + (this.kind === "google" ? ":cancel" : "/cancel"), {});
  }

  async poll(id) {
    const info = await this.request(this.path(id));
    const state = info.metadata?.state && this.kind === "google" ? info.metadata.state
      : info.processing_status || info.status || info.state;
    const done = info.done === true ||
      /^(?:(?:JOB|BATCH)_STATE_)?(?:succeeded|completed|ended|failed|cancelled|canceled|expired|partially_succeeded)$/i.test(state);
    if (!done && !state && info.done !== false) throw Error("Batch 缺少状态");
    return {
      done, status: state || (info.error ? "failed" : done ? "completed" : "pending"),
      error: info.error || info.errors?.data?.[0],
      cost: this.kind === "opencode" && Number.isFinite(info.usage?.cost) ? info.usage.cost : null,
      rows: this.results(id, info),
    };
  }

  async *results(id, info) {
    if (this.kind === "google") {
      const inline = info.response?.inlinedResponses;
      const list = inline?.inlinedResponses ?? inline ?? [];
      if (!Array.isArray(list)) throw Error("无法解析 Google Batch 内联结果");
      for (const row of list)
        yield { key: row.metadata?.key, body: row.response, error: row.error };
    } else if (this.kind === "anthropic") {
      const res = await this.request(this.path(id) + "/results", undefined, true);
      for await (const { custom_id, result } of lines(res))
        yield { key: custom_id, body: result.message,
          error: result.type === "succeeded" ? null : result.error?.error || result.error || { message: result.type } };
    } else if (this.kind === "opencode") {
      const seen = new Set();
      let cursor = "";
      do {
        const page = Array.isArray(info.results) ? { data: info.results }
          : await this.request(this.path(id) + "/results?limit=500" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""));
        for (const row of page.data)
          yield { key: row.custom_id, body: row.response, error: row.error, requestId: id + "/" + row.custom_id };
        if (!page.has_more) return;
        cursor = page.next_cursor;
        if (!cursor || seen.has(cursor)) throw Error("OpenCode Batch 分页游标无效");
        seen.add(cursor);
      } while (cursor);
    } else {
      for (const file of new Set([info.output_file_id, info.error_file_id].filter(Boolean))) {
        const res = await this.request("/files/" + resource(file) + "/content", undefined, true);
        for await (const { custom_id, response, error } of lines(res))
          yield { key: custom_id, body: response?.body, requestId: response?.request_id,
            status: response?.status_code, error: error || response?.body?.error };
      }
    }
  }
}
