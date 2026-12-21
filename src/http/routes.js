import { TaskImport, taskInfo, taskReview, releaseReviewed, taskBudgetInfo } from "../tasks.js";
import { settingsRoutes } from "./settings.js";
import { listProviders, listModels, providerPrices } from "../catalog.js";
import { normalizeUsage } from "../usage.js";
import { setBudget, setTaskBudget } from "../budget.js";
import { allowOnce } from "../budget-guard.js";
import { retryOnline } from "../online-retry.js";
import { createTrendReader } from "../trend.js";
import { beginExport, markComplete, markExportRead, storageActions } from "../storage.js";
import { monitorRoutes, stream } from "./monitor.js";
import { pipeline } from "node:stream/promises";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { HttpError, readJSON, sendJSON } from "./util.js";
import { importJob } from "./importer.js";

const ITEM_COLUMNS = `i.id,i.query_id,i.state,i.attempts,i.interruptions,i.free_failures,i.next,i.error,i.config,
  c.batch AS batch,
  json_extract(c.body,'$.provider') AS provider,
  json_extract(c.body,'$.model') AS model,
  substr(coalesce(json_extract(i.input,'$.prompt'), (
    SELECT CASE json_type(m.value,'$.content')
      WHEN 'text' THEN json_extract(m.value,'$.content')
      WHEN 'array' THEN (
        SELECT json_extract(p.value,'$.text') FROM json_each(m.value,'$.content') p
        WHERE p.type='object' AND json_type(p.value,'$.text')='text' LIMIT 1)
    END FROM json_each(i.input,'$.messages') m
    WHERE json_extract(m.value,'$.role')='user' ORDER BY m.key DESC LIMIT 1
  ),''),1,120) AS inputPreview,
  coalesce(substr(json_extract(i.result,'$.partial'),1,200),'') AS preview,
  CASE WHEN length(json_extract(i.result,'$.reasoning'))>0 THEN 1 ELSE 0 END AS hasReasoning,
  json_extract(i.result,'$.contentFiltered') AS contentFiltered,
  json_extract(i.result,'$.usage') AS usage,
  json_extract(i.result,'$.cost') AS cost,
  json_extract(i.result,'$.currency') AS currency,
  (SELECT a.ended - a.started FROM attempts a WHERE a.item=i.id AND a.ended IS NOT NULL ORDER BY a.started DESC, a.rowid DESC LIMIT 1) AS durationMs`;
const ATTEMPT_COLUMNS = `SELECT a.*,n.batch AS native_batch,b.remote_id FROM attempts a
  LEFT JOIN native_items n ON n.attempt=a.id LEFT JOIN native_batches b ON b.id=n.batch
  WHERE a.item=? ORDER BY a.started,a.rowid`;
const PAGE_SIZE = 100;
const parseJSON = (s) => JSON.parse(s);
const escapeLike = (s) => s.replace(/[\\%_]/g, "\\$&");

// Keep the existing encoded fields on the wire for full records and history.
function resultWithUsage(raw) {
  const result = raw ? parseJSON(raw) : null;
  if (result?.usage) result.usage = normalizeUsage(result.usage);
  return result;
}
function attempts(store, id) {
  const rows = store.all(ATTEMPT_COLUMNS, id);
  for (const row of rows) {
    if (row.usage) row.usage = JSON.stringify(normalizeUsage(parseJSON(row.usage)));
  }
  return rows;
}

function compactRecord(row, input, config, result) {
  const contentFiltered = Boolean(result?.contentFiltered);
  const manualRefusal = Boolean(result?.manualRefusal);
  const usable = row.state === "succeeded" && !contentFiltered && !manualRefusal;
  return {
    query_id: row.query_id,
    batch: row.batch,
    metadata: input.metadata ?? null,
    state: row.state,
    contentFiltered,
    manualRefusal,
    text: usable ? (result?.partial ?? null) : null,
    decision: usable ? (result?.decision ?? null) : null,
    error: row.error ? parseJSON(row.error) : null,
    usage: result?.usage ?? null,
    model: config.model,
    provider: config.provider,
    cost: result?.cost ?? null,
    currency: result?.currency ?? null,
  };
}

async function* exportJSONL(store, job, compact, signal) {
  const select = store.statement(`SELECT i.*,c.body AS config_body,c.batch FROM items i
    JOIN configs c ON c.id=i.config WHERE i.job=? AND i.id>? ORDER BY i.id LIMIT ${PAGE_SIZE}`);
  let cursor = 0;
  while (!signal.aborted) {
    const first = cursor === 0;
    // Close the SQLite iterator before yielding to a slow client. One large
    // multimodal row may exceed the chunk target, but we never buffer 100 of them.
    let chunk = "",
      inspected = 0;
    for (const row of select.iterate(job, cursor)) {
      cursor = row.id;
      inspected += row.input.length + row.config_body.length + (row.result?.length ?? 0);
      const input = parseJSON(row.input);
      const config = parseJSON(row.config_body);
      const result = resultWithUsage(row.result);
      const record = compact
        ? compactRecord(row, input, config, result)
        : {
            ...row,
            input,
            config,
            config_body: undefined,
            batch: undefined,
            result,
            attemptHistory: attempts(store, row.id),
          };
      chunk += JSON.stringify(record) + "\n";
      if (chunk.length >= 256_000 || inspected >= 1_000_000) break;
    }
    if (!chunk) return;
    if (first) markExportRead(store, job);
    yield chunk;
    await yieldLoop();
  }
}

/** 构造路由表。每个 handler 接收 ctx = { req, res, url, params, store, scheduler }。 */
export function buildRoutes({ store, scheduler, instance }) {
  const routes = [];
  const add = (method, pattern, handler) =>
    routes.push({
      method,
      regex: new RegExp("^" + pattern.replace(/:(\w+)/g, "(?<$1>[^/]+)") + "$"),
      handler,
    });
  const noFault = (msg) => {
    if (scheduler.fatal) throw Error(msg);
  };
  const requireJob = (id) => {
    if (!store.get("SELECT 1 FROM jobs WHERE id=?", id)) throw new HttpError(404, "Job 不存在");
  };

  function summary(id) {
    const job = store.summary(id);
    return job && Object.assign(job, storageActions(scheduler, job));
  }
  monitorRoutes(add, store, scheduler, instance);

  settingsRoutes(add, scheduler, instance);
  add("GET", "/api/providers", ({ res }) => sendJSON(res, 200, listProviders()));
  add("GET", "/api/providers/:provider/models", async ({ params, url, res }) => {
    const models = await listModels(params.provider, {
      protocol: url.searchParams.get("protocol"),
      source: url.searchParams.get("source"),
      retry: url.searchParams.get("retry") === "1",
    });
    sendJSON(res, 200, models);
  });

  add("GET", "/api/tasks", ({ res }) =>
    sendJSON(res, 200, store.all("SELECT * FROM tasks ORDER BY created DESC")),
  );
  add("GET", "/api/tasks/:id", ({ res, params }) => sendJSON(res, 200, taskInfo(store, params.id)));
  add("GET", "/api/tasks/:id/budget", ({ res, params }) =>
    sendJSON(res, 200, taskBudgetInfo(store, params.id)),
  );
  add("POST", "/api/tasks/:id/budget", async ({ req, res, params }) => {
    const body = await readJSON(req);
    noFault("存储故障，无法修改共享预算");
    sendJSON(
      res,
      200,
      store.tx(() => setTaskBudget(store, params.id, body)),
    );
  });
  add("GET", "/api/tasks/:id/review", ({ res, params }) => sendJSON(res, 200, taskReview(store, params.id)));
  add("POST", "/api/tasks/:id/run", async ({ res, params, req }) => {
    const { choices } = await readJSON(req);
    noFault("存储故障，无法开始运行");
    sendJSON(res, 200, releaseReviewed(store, params.id, choices));
  });
  for (const scope of ["tasks", "jobs"])
    add("POST", `/api/${scope}/:id/mark-complete`, async ({ req, res, params }) => {
      const body = await readJSON(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "确认参数无效");
      noFault("存储故障，无法标记完成");
      sendJSON(res, 200, markComplete(scheduler, scope, params.id, body));
    });
  add("POST", "/api/tasks/:id/pause", ({ res, params }) => {
    const { jobs } = taskInfo(store, params.id);
    let count = 0;
    store.tx(() => {
      for (const job of jobs)
        if (
          ["running", "preflight"].includes(job.state) ||
          store.get("SELECT 1 FROM single_runs WHERE job=? AND state!='done'", job.id)
        ) {
          scheduler.jobAction(job.id, "pause");
          count++;
        }
    });
    sendJSON(res, 200, { count });
  });
  add("POST", "/api/tasks", async ({ req, res }) => {
    noFault("存储故障：停止接收任务");
    sendJSON(res, 201, await importJob(req, new TaskImport(store)));
  });
  add("GET", "/api/jobs", ({ res }) => sendJSON(res, 200, store.jobs()));

  add("POST", "/api/jobs", async ({ req, res }) => {
    noFault("存储故障：停止接收任务");
    sendJSON(res, 201, { id: await importJob(req, store) });
  });

  add("POST", "/api/jobs/:id/run-one", async ({ req, res, params }) => {
    const body = await readJSON(req);
    requireJob(params.id);
    store.requireDetails(params.id);
    noFault("存储故障，无法运行");
    scheduler.runOne(params.id, body.itemId);
    sendJSON(res, 202, { ok: true, item: body.itemId });
  });

  add("POST", "/api/jobs/:id/budget/allow-once", async ({ req, res, params }) => {
    const { token } = await readJSON(req);
    requireJob(params.id);
    noFault("存储故障，无法确认");
    if (scheduler.stopped) throw Error("调度已停止");
    sendJSON(res, 202, allowOnce(store, params.id, token));
  });
  add("POST", "/api/jobs/:id/budget", async ({ req, res, params }) => {
    const body = await readJSON(req);
    requireJob(params.id);
    noFault("存储故障，无法修改预算");
    const prices = providerPrices(
      store.all("SELECT body FROM configs WHERE job=?", params.id).map((row) => JSON.parse(row.body)),
    );
    store.tx(() => setBudget(store, params.id, body, prices));
    sendJSON(res, 200, store.summary(params.id).budget);
  });

  add("POST", "/api/jobs/:id/append", async ({ req, res, params }) => {
    const body = await readJSON(req, 128_000_000);
    requireJob(params.id);
    noFault("存储故障：停止追加任务");
    sendJSON(res, 200, store.appendQueries(params.id, body));
  });

  add("GET", "/api/jobs/:id", ({ res, params }) => {
    requireJob(params.id);
    sendJSON(res, 200, summary(params.id));
  });

  const trend = createTrendReader(store);
  add("GET", "/api/jobs/:id/trend", ({ res, params }) => {
    requireJob(params.id);
    const archived = store.get(
      "SELECT trend FROM job_storage WHERE job=? AND summary_at IS NOT NULL",
      params.id,
    );
    sendJSON(res, 200, archived ? JSON.parse(archived.trend) : trend(params.id));
  });

  add("POST", "/api/jobs/:id/native-batches/:batch", async ({ req, res, params }) => {
    requireJob(params.id);
    store.requireDetails(params.id);
    noFault("存储故障：停止处置任务");
    scheduler.batches.action(params.id, params.batch, await readJSON(req));
    sendJSON(res, 200, { ok: true });
  });

  add("DELETE", "/api/jobs/:id", ({ res, params }) => {
    requireJob(params.id);
    noFault("存储故障：停止处置任务");
    scheduler.deleteJob(params.id);
    sendJSON(res, 200, { ok: true });
  });

  add("POST", "/api/jobs/:id/items/bulk", async ({ req, res, params }) => {
    requireJob(params.id);
    store.requireDetails(params.id);
    noFault("存储故障：停止处置任务");
    const result = scheduler.bulkAction(params.id, await readJSON(req));
    sendJSON(res, 200, { ok: true, ...result });
  });

  add("POST", "/api/jobs/:id/retry-online", async ({ req, res, params }) => {
    const body = await readJSON(req);
    requireJob(params.id);
    noFault("存储故障，无法重试");
    sendJSON(res, 200, retryOnline(scheduler, params.id, body));
  });

  add("POST", "/api/jobs/:id/batch-ops", async ({ req, res, params }) => {
    requireJob(params.id);
    store.requireDetails(params.id);
    noFault("存储故障：停止处置任务");
    const result = scheduler.batchOperate(params.id, await readJSON(req));
    sendJSON(res, 200, { ok: true, ...result });
  });

  for (const action of ["pause", "continue", "resume", "complete"])
    add("POST", `/api/jobs/:id/${action}`, ({ res, params }) => {
      requireJob(params.id);
      store.requireDetails(params.id);
      if (action !== "pause") noFault("存储故障，无法执行操作");
      scheduler.jobAction(params.id, action);
      sendJSON(res, 200, { ok: true });
    });

  add("GET", "/api/jobs/:id/items", ({ res, url, params }) => {
    requireJob(params.id);
    store.requireDetails(params.id);
    const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
    const limit = Number(url.searchParams.get("limit"));
    const state = url.searchParams.get("state");
    const batch = url.searchParams.get("batch");
    const q = (url.searchParams.get("q") || "").trim();
    const conds = ["i.job=?", "i.id>?"];
    const queryParams = [params.id, after];
    let index = "";
    if (state === "filtered") {
      index = "INDEXED BY filtered_items";
      conds.push("i.state='succeeded'", "json_extract(i.result,'$.contentFiltered')=1");
    } else if (state) {
      conds.push("i.state=?");
      queryParams.push(state);
    }
    if (batch) {
      // Resolve the batch through UNIQUE(job,batch) once per page.
      conds.push("c.job=? AND c.batch=?");
      queryParams.push(params.id, batch);
    }
    if (q) {
      const pattern = `%${escapeLike(q)}%`;
      conds.push(
        "(i.query_id LIKE ? ESCAPE '\\' OR coalesce(i.error,'') LIKE ? ESCAPE '\\' OR coalesce(i.result,'') LIKE ? ESCAPE '\\')",
      );
      queryParams.push(pattern, pattern, pattern);
    }
    const visible =
      url.searchParams.get("visible") === "1"
        ? ",json_extract(i.result,'$.partial') AS partial,json_extract(i.result,'$.finishReason') AS finishReason"
        : "";
    const rows = store.all(
      `SELECT ${ITEM_COLUMNS}${visible} FROM items i ${index} JOIN configs c ON c.id=i.config
       WHERE ${conds.join(" AND ")} ORDER BY i.id LIMIT ?`,
      ...queryParams,
      Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, PAGE_SIZE) : PAGE_SIZE,
    );
    for (const row of rows) {
      const usage = row.usage && normalizeUsage(parseJSON(row.usage));
      row.usage = undefined;
      for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"])
        row[key] = usage?.[key] ?? null;
      row.inputPreview = row.inputPreview.replace(/data:[^,\s]*;base64,[\s\S]*/i, "…");
    }
    sendJSON(res, 200, rows);
  });

  add("GET", "/api/jobs/:id/events", ({ res, params }) => {
    requireJob(params.id);
    // Export readers release their deletion lock without a database write.
    stream(
      res,
      () => JSON.stringify(summary(params.id)),
      () => `${store.writeSeq}:${store.exports.has(params.id)}`,
    );
  });

  add("GET", "/api/jobs/:id/export", async ({ res, params, url }) => {
    requireJob(params.id);
    const compact = url.searchParams.get("format") === "compact";
    const end = beginExport(store, params.id);
    try {
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson",
        "Content-Disposition": `attachment; filename="${params.id}${compact ? ".compact" : ""}.jsonl"`,
      });
      await pipeline(({ signal }) => exportJSONL(store, params.id, compact, signal), res);
    } finally {
      end();
    }
  });

  add("GET", "/api/items/:id", ({ res, params }) => {
    const id = Number(params.id);
    const row = store.get("SELECT * FROM items WHERE id=?", id);
    if (!row) throw new HttpError(404, "条目不存在");
    const cfg = store.get("SELECT batch,body FROM configs WHERE id=?", row.config);
    sendJSON(res, 200, {
      ...row,
      result: row.result && JSON.stringify(resultWithUsage(row.result)),
      batch: cfg?.batch || null,
      configBody: parseJSON(cfg.body),
      attemptHistory: attempts(store, id),
      actions: store.all("SELECT * FROM actions WHERE item=? ORDER BY time, id", id),
    });
  });

  add("POST", "/api/items/:id", async ({ req, res, params }) => {
    const body = await readJSON(req);
    scheduler.itemAction(Number(params.id), body.action, body.patch, body);
    sendJSON(res, 200, { ok: true });
  });

  return (method, pathname) => {
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.regex.exec(pathname);
      if (m) return { handler: r.handler, params: { ...m.groups } };
    }
    return null;
  };
}
