import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { Scheduler } from "../src/scheduler.js";
import { validateConfig } from "../src/policy.js";
import { invoke, credential } from "../src/providers.js";
import { batchEndpoint } from "../src/endpoints.js";
import { BatchAPI, encodeBatchBody } from "../src/batch-api.js";

const google = { provider: "google_ai_studio", model: "gemini-helium", execution: "batch", maxOutputTokens: 64 };
const query = { id: "长编号".repeat(50), messages: [
  { role: "system", content: "system" }, { role: "user", content: "question" },
  { role: "assistant", content: "answer" }, { role: "user", content: "score?" },
] };
const googleResult = (text) => ({
  responseId: "gemini-1",
  candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 1, totalTokenCount: 10, cachedContentTokenCount: 4 },
});
const chatResult = { choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "chat" } }],
  usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } };
const responseResult = {
  id: "resp_123", created_at: 1, model: "gpt-6-luna", status: "completed",
  output: [{ id: "msg_1", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "ok", annotations: [] }] }],
  usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
};
const claudeResult = { id: "msg_1", type: "message", role: "assistant", model: "claude-test",
  content: [{ type: "text", text: "yes" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 1 } };

function env(t, values) {
  for (const [k, v] of Object.entries(values)) {
    const old = process.env[k];
    t.after(() => { if (old == null) delete process.env[k]; else process.env[k] = old; });
    if (v == null) delete process.env[k]; else process.env[k] = v;
  }
}

function fixture(t, handler, config = google, queries = [query, "second"], paused = false) {
  const prefix = config.provider.toUpperCase();
  env(t, {
    [prefix + "_API_KEY"]: "upstream-secret",
    [prefix + "_BASE_URL"]: undefined,
    [prefix + "_BATCH_BASE_URL"]: config.provider === "mimo" ? "https://mimo.invalid/v1" : undefined,
  });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { headers, method } = options;
    const body = typeof options.body === "string" ? JSON.parse(options.body) : options.body;
    const call = { url, method, body, headers };
    requests.push(call);
    const result = await handler(call, requests.length);
    return result instanceof Response ? result : Response.json(result);
  });
  let now = 100_000, online = 0;
  const s = new Store(":memory:");
  const w = new Scheduler(s, { clock: () => now, call: async () => { online++; throw Error("online"); } });
  const imp = s.begin({ config, startPaused: paused });
  s.append(imp, queries);
  const id = s.seal(imp);
  t.after(async () => {
    await w.stop();
    s.db.close();
    assert.equal(online, 0);
  });
  const step = async (n = 1, advance = 0) => {
    now += advance;
    for (let i = 0; i < n; i++) {
      w.tick();
      await Promise.all(w.batches.active.values());
      assert.equal(w.fatal, null);
    }
  };
  const summary = () => s.summary(id);
  const results = () => s.all("SELECT result FROM items ORDER BY id").map(i => JSON.parse(i.result));
  return { id, w, s, step, summary, requests, results };
}

test("Studio credentials, validation and no implicit online fallback", async t => {
  env(t, { GOOGLE_AI_STUDIO_API_KEY: null, GOOGLE_API_KEY: "legacy", GEMINI_API_KEY: "studio",
    MIMO_BATCH_BASE_URL: null, DEEPSEEK_BATCH_BASE_URL: null });
  assert.equal(credential("google_ai_studio"), "studio");
  assert.equal(credential("google"), "legacy");
  assert.throws(() => validateConfig({ ...google, provider: "deepseek" }), /Batch/);
  assert.throws(() => validateConfig({ ...google, provider: "mimo" }), /MIMO_BATCH/);
  assert.throws(() => validateConfig({ ...google, stream: true }), /stream/);
  assert.throws(() => validateConfig({ ...google, batchSize: 0 }), /batchSize/);
  assert.throws(() => validateConfig({ ...google, execution: "online", batchSize: 10 }), /batchSize/);
  assert.throws(() => validateConfig({ ...google, provider: "opencode", model: "jev-1.13" }), /Batch/);
  assert.equal(batchEndpoint({ ...google, provider: "opencode" }).protocol, "chat");
  await assert.rejects(invoke(google, query), /Batch/);
  await assert.rejects(encodeBatchBody(google, { messages: [{ role: "user", content: [null] }] }));
});

test("Studio inline multi-turn, pause, restart, shuffled results, token capture and deletion", async t => {
  let entries;
  const f = fixture(t, ({ method, body }) => {
    if (method === "POST") {
      entries = body.batch.input_config.requests.requests;
      return { name: "batches/b1" };
    }
    return { done: true, metadata: { state: "BATCH_STATE_SUCCEEDED" },
      response: { inlinedResponses: { inlinedResponses: entries.map(({ metadata }, i) => ({
        metadata, response: googleResult("score" + i),
      })).reverse() } } };
  }, { ...google, thinking: "low" }, [query, "second"], true);
  await f.step(3);
  assert.equal(f.requests.length, 0);
  f.w.jobAction(f.id, "resume");
  await f.step(4);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:batchGenerateContent");
  assert.equal(f.requests[0].headers["x-goog-api-key"], "upstream-secret");
  const first = entries[0].request;
  assert.deepEqual(first.contents.map(c => c.role), ["user", "model", "user"]);
  assert.equal(first.systemInstruction.parts[0].text, "system");
  assert.equal(first.generationConfig.thinkingConfig.thinkingLevel, "low");
  assert.equal(first.generationConfig.maxOutputTokens, 64);
  assert.ok(entries[0].metadata.key.length <= 64);
  assert.equal(f.summary().counts.running, 2);
  assert.throws(() => f.w.deleteJob(f.id), /在途/);
  f.w.jobAction(f.id, "pause");
  f.s.recover();
  await f.step(2, 61_000);
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests[1].url.endsWith("/batches/b1"));
  assert.equal(f.summary().state, "paused");
  assert.deepEqual(f.results().map(r => r.partial), ["score0", "score1"]);
  assert.equal(f.results()[0].rawUsage.cachedContentTokenCount, 4);
  assert.equal(f.results()[0].requestId, "gemini-1");
  f.w.jobAction(f.id, "resume");
  await f.step();
  assert.equal(f.summary().state, "completed");
  f.w.deleteJob(f.id);
  assert.equal(f.s.get("SELECT count(*) n FROM native_batches").n, 0);
});

for (const provider of ["openai", "bailian", "mimo"]) {
  test(provider + " multipart upload, JSONL output/error files and operator-only retry", async t => {
    let lines, spec;
    const f = fixture(t, async ({ url, body }) => {
      if (url.endsWith("/files")) {
        lines = (await body.get("file").text()).trim().split("\n").map(JSON.parse);
        return { id: "file_1", status: "processed" };
      }
      if (url.endsWith("/batches")) { spec = body; return { id: "batch_1" }; }
      if (url.endsWith("/batches/batch_1"))
        return { status: "completed", output_file_id: "out", error_file_id: "failed" };
      if (url.endsWith("/out/content"))
        return new Response(JSON.stringify({ custom_id: lines[1].custom_id,
          response: { status_code: 200, request_id: "upstream-request",
            body: provider === "openai" ? responseResult : chatResult } }) + "\n");
      return new Response(JSON.stringify({ custom_id: lines[0].custom_id, error: { message: "expired" } }));
    }, { ...google, provider, model: provider === "openai" ? "gpt-6-luna" : "test" });
    await f.step(4);
    assert.equal(f.requests[0].headers.Authorization, "Bearer upstream-secret");
    assert.equal(f.requests[0].body.get("purpose"), "batch");
    assert.equal(spec.endpoint, provider === "openai" ? "/v1/responses" : "/v1/chat/completions");
    assert.equal(lines[0].url, spec.endpoint);
    assert.equal(lines[0].body.stream, undefined);
    if (provider === "mimo") {
      assert.ok(spec.name);
      assert.equal(f.requests[0].url, "https://mimo.invalid/v1/files");
    }
    await f.step(4, 61_000);
    assert.equal(f.summary().state, "needs_attention");
    assert.deepEqual(f.summary().counts, { held: 1, succeeded: 1 });
    assert.equal(f.results()[1].partial, provider === "openai" ? "ok" : "chat");
    assert.equal(f.results()[1].requestId, "upstream-request");
    assert.equal(f.requests.length, 5);
  });
}

test("Anthropic Message Batches use the configured origin, preserve successes on cancellation", async t => {
  let submitted;
  const f = fixture(t, ({ url, body }) => {
    if (url.endsWith("/messages/batches")) { submitted = body.requests; return { id: "msgbatch_1" }; }
    if (url.endsWith("/cancel")) return {};
    if (url.endsWith("/results")) return new Response([
      { custom_id: submitted[1].custom_id, result: { type: "canceled" } },
      { custom_id: submitted[0].custom_id, result: { type: "succeeded", message: claudeResult } },
    ].map(r => JSON.stringify(r)).join("\n"));
    return { processing_status: "ended", results_url: "https://untrusted.invalid" };
  }, { ...google, provider: "anthropic", model: "claude-test" });
  await f.step(4);
  assert.equal(f.requests[0].headers["x-api-key"], "upstream-secret");
  assert.equal(submitted[0].params.max_tokens, 64);
  f.w.batches.action(f.id, f.summary().nativeBatches[0].id, { action: "cancel" });
  await f.step(2, 2000);
  assert.equal(f.summary().state, "paused");
  assert.equal(f.results()[0].partial, "yes");
  assert.equal(f.summary().counts.held, 1);
  assert.ok(f.requests[1].url.endsWith("/cancel"));
  assert.ok(f.requests.every(r => r.url.startsWith("https://api.anthropic.com/v1/")));
});

test("OpenCode polls pages, retains reported batch cost and backs off on GET failure", async t => {
  let entries;
  const f = fixture(t, ({ url, body }, n) => {
    if (n === 1) { entries = body.requests; return { id: "oc_1" }; }
    if (n === 2) return new Response("upstream-secret", { status: 503 });
    if (url.endsWith("/oc_1")) return { status: "completed", usage: { cost: 0.003 } };
    const second = url.includes("cursor=");
    return { data: [{ custom_id: entries[Number(second)].custom_id, response: claudeResult }],
      has_more: !second, next_cursor: second ? null : "abc&123" };
  }, { ...google, provider: "opencode", model: "claude-test" });
  await f.step(4);
  assert.equal(f.requests[0].url, "https://opencode.ai/inference/v1/batches");
  assert.equal(f.requests[0].body.endpoint, "/v1/messages");
  await f.step(3, 61_000);
  assert.equal(f.requests.length, 2);
  assert.doesNotMatch(JSON.stringify(f.summary()), /upstream-secret/);
  await f.step(2, 301_000);
  assert.ok(f.requests.at(-1).url.endsWith("cursor=abc%26123"));
  assert.equal(f.summary().counts.succeeded, 2);
  assert.equal(f.summary().nativeBatches[0].cost, 0.003);
  assert.equal(f.summary().totals.opencode.cost.USD, 0.003);
  assert.equal(f.s.overview().totals.cost.USD, 0.003);
});

test("lost POST acknowledgement and interrupted creation stay locked until attached", async t => {
  let entries;
  const f = fixture(t, ({ method, body }) => {
    if (method === "POST") { entries = body.batch.input_config.requests.requests; throw Error("connection reset"); }
    return { done: true, response: { inlinedResponses: entries.map(({ metadata }) =>
      ({ metadata, response: googleResult("recovered") })) } };
  });
  await f.step(5);
  assert.equal(f.summary().nativeBatches[0].phase, "uncertain");
  f.s.run("UPDATE native_batches SET phase='creating'");
  f.s.recover();
  await f.step(5, 500_000);
  assert.equal(f.requests.length, 1);
  assert.throws(() => f.w.jobAction(f.id, "resume"), /关联/);
  const batch = f.summary().nativeBatches[0];
  f.w.batches.action(f.id, batch.id, { action: "attach", remoteId: "batches/abc" });
  f.w.jobAction(f.id, "resume");
  await f.step(3, 1000);
  assert.equal(f.requests.length, 2);
  assert.equal(f.summary().state, "completed");
  assert.equal(f.results()[1].partial, "recovered");
});

test("shards keep unique request IDs, duplicate IDs never give a partial success", async t => {
  const shards = [];
  const f = fixture(t, ({ method, body, url }) => {
    if (method === "POST") {
      shards.push(body.batch.input_config.requests.requests);
      return { name: "batches/part" + shards.length };
    }
    const index = url.endsWith("1") ? 0 : 1;
    const metadata = shards[index][0].metadata;
    const row = { metadata, response: googleResult("text") };
    return { done: true, response: { inlinedResponses: index ? [row] : [row, row] } };
  }, { ...google, batchSize: 1 });
  await f.step(5);
  assert.equal(shards.length, 2);
  assert.notEqual(shards[0][0].metadata.key, shards[1][0].metadata.key);
  await f.step(2, 61_000);
  assert.deepEqual(f.summary().counts, { running: 1, succeeded: 1 });
  assert.match(f.summary().nativeBatches[0].error.message, /重复/);
});

test("custom provider Batch requires explicit opt-in and rejects untrusted IDs", t => {
  env(t, { LLM_STUB_BASE_URL: "https://stub.invalid/v1", LLM_STUB_BATCH_BASE_URL: undefined, LLM_STUB_API_KEY: "dummy" });
  const config = { ...google, provider: "stub", model: "custom" };
  assert.throws(() => validateConfig(config), /Batch/);
  process.env.LLM_STUB_BATCH_BASE_URL = "https://batch.invalid/v1";
  const api = new BatchAPI(validateConfig(config));
  assert.throws(() => api.path("../escape"));
  assert.equal(api.base, "https://batch.invalid/v1");
});

test("Python client to local service, Studio HTTP and export after a real SQLite reopen", async t => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { promisify } = await import("node:util");
  const { execFile } = await import("node:child_process");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { app } = await import("../src/server.js");
  const dir = mkdtempSync(join(tmpdir(), "llm-req-batch-"));
  const path = join(dir, "test.sqlite");
  let calls = 0, entry;
  const remote = createServer(async (req, res) => {
    const parts = [];
    for await (const c of req) parts.push(c);
    calls++;
    res.setHeader("Content-Type", "application/json");
    if (req.headers["x-goog-api-key"] !== "studio-test-key") {
      res.writeHead(401);
      return res.end("{}");
    }
    if (req.method === "POST" && req.url === "/v1beta/models/gemini-helium:batchGenerateContent") {
      entry = JSON.parse(Buffer.concat(parts)).batch.input_config.requests.requests[0];
      return res.end(JSON.stringify({ name: "batches/remote" }));
    }
    if (req.method === "GET" && req.url === "/v1beta/batches/remote")
      return res.end(JSON.stringify({ done: true, metadata: { state: "JOB_STATE_SUCCEEDED" },
        response: { inlinedResponses: { inlinedResponses: [{ metadata: entry.metadata, response: googleResult("0.9") }] } } }));
    res.writeHead(404);
    res.end("{}");
  });
  async function listen(server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return "http://127.0.0.1:" + server.address().port;
  }
  const base = await listen(remote);
  env(t, { GOOGLE_AI_STUDIO_BASE_URL: base + "/v1beta", GOOGLE_AI_STUDIO_BATCH_BASE_URL: null,
    GOOGLE_AI_STUDIO_API_KEY: null, GEMINI_API_KEY: "studio-test-key" });
  let s, w, server, url;
  async function open() {
    s = new Store(path);
    s.recover();
    w = new Scheduler(s);
    server = app(s, w);
    url = await listen(server);
  }
  async function close() {
    await w.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    s.db.close();
  }
  t.after(async () => {
    await close();
    remote.closeAllConnections();
    await new Promise(resolve => remote.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  await open();
  const python = async script => (await promisify(execFile)("python3", ["-B", "-c",
    'import sys,json;sys.path.insert(0,"examples");from python_client import LLMJobs\nc=LLMJobs("' + url + '")\n' + script
  ], { timeout: 10000 })).stdout.trim();
  const job = await python('d=json.load(open("examples/studio-batch.json")); print(c.submit(config=d["config"],queries=d["queries"],start_paused=True,submission_key=d["submissionKey"]))');
  w.tick();
  assert.equal(calls, 0);
  const reply = await fetch(url + "/api/jobs/" + job + "/resume", { method: "POST" });
  assert.equal(reply.status, 200);
  for (let i = 0; i < 4; i++) { w.tick(); await Promise.all(w.batches.active.values()); }
  assert.equal(calls, 1);
  assert.equal(s.summary(job).nativeBatches[0].remote_id, "remote");
  await close();
  await open();
  await python('j="' + job + '"\nb=c.status(j)["nativeBatches"][0]\nc.native_batch(j,b["id"],"poll")');
  w.tick();
  await Promise.all(w.batches.active.values());
  w.tick();
  const result = JSON.parse(await python('print(json.dumps(next(c.results("' + job + '"))))'));
  assert.equal(calls, 2);
  assert.equal(result.query_id, "q1");
  assert.equal(result.result.partial, "0.9");
  assert.equal(result.attemptHistory[0].remote_id, "remote");
  assert.equal(result.attemptHistory[0].id, entry.metadata.key);
  assert.equal(s.summary(job).state, "completed");
});

test("preflight guards credentials and preserves online configs in mixed jobs", async t => {
  env(t, { GEMINI_API_KEY: null, GOOGLE_AI_STUDIO_API_KEY: null, GOOGLE_API_KEY: null });
  const s = new Store(":memory:");
  t.after(() => s.db.close());
  let online = 0;
  const w = new Scheduler(s, { call: async () => { online++; return { partial: "ok" }; } });
  const imp = s.begin({ batches: [{ id: "a", config: { provider: "openai", model: "test" } },
    { id: "b", config: google }] });
  s.append(imp, [{ id: "a", batch: "a", prompt: "1" }, { id: "b", batch: "b", prompt: "2" }]);
  const job = s.seal(imp);
  for (let i = 0; i < 5; i++) { w.tick(); await new Promise(r => setImmediate(r)); }
  assert.equal(s.summary(job).state, "preflight_blocked");
  assert.equal(s.summary(job).errorGroups[0].error.kind, "auth");
  assert.deepEqual(s.summary(job).counts, { held: 1, succeeded: 1 });
  assert.equal(online, 1);
  assert.equal(s.summary(job).nativeBatches.length, 0);
  await w.stop();
});
