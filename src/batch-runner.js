import { randomUUID } from "node:crypto";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { BatchAPI, encodeBatchBody, decodeBatchResult, remoteId } from "./batch-api.js";
import { batchEndpoint } from "./endpoints.js";
import { bodyOptions, credential, errorRecord } from "./providers.js";
import { classify, contentFilteredResult } from "./retry.js";
import { batchMeter, jobBudgetBlock, pauseForBudget } from "./budget.js";
import { canDispatch, canPrepareBatch } from "./budget-guard.js";

const POLL_MS = 60_000;
const MAX_WORKERS = 4;
const MAX_OPEN = 8;
const MAX_BYTES = 12_000_000;
const errorJSON = (error, provider, kind) => JSON.stringify({
  ...errorRecord(error), kind: kind || classify(error, provider).kind,
});

export class BatchRunner {
  constructor(scheduler) {
    this.scheduler = scheduler;
    this.s = scheduler.s;
    this.clock = scheduler.clock;
    this.active = new Map();
    this.abort = new AbortController();
    this.nextScan = 0;
  }

  launch(key, work) {
    const task = work().catch(e => this.scheduler.storageFault(e)).finally(() => this.active.delete(key));
    this.active.set(key, task);
  }

  async stop() {
    this.abort.abort();
    await Promise.all(this.active.values());
  }

  // Poll even while paused. Pausing only prevents new submissions.
  tick() {
    const now = this.clock();
    if (this.nextScan > now || this.active.size >= MAX_WORKERS) return;
    this.nextScan = now + 1000;
    const rows = this.s.all(`SELECT n.*,c.body FROM native_batches n JOIN configs c ON c.id=n.config
      WHERE n.phase='pending' AND n.next<=? ORDER BY n.next LIMIT 8`, now);
    for (const b of rows) {
      if (this.active.size >= MAX_WORKERS) break;
      if (!this.active.has(b.id)) this.launch(b.id, () => this.poll(b));
    }
  }

  dispatch(c, config) {
    if (this.active.has(c.id)) return;
    if (!this.s.get(`SELECT 1 FROM jobs WHERE id=? AND state IN ('running','preflight')
        AND NOT EXISTS(SELECT 1 FROM online_retries WHERE job=jobs.id)`, c.job)) return;
    if (this.s.get("SELECT 1 FROM native_batches WHERE job=? AND phase='uncertain'", c.job)) {
      this.block(c.job, JSON.stringify({ kind: "uncertain", message: "请先核对 Batch 提交状态" }));
      return;
    }
    const s = this.s;
    const first = s.get(`SELECT id FROM items INDEXED BY batch_queue WHERE config=? AND state IN ('queued','waiting')
      AND next<=? ORDER BY id LIMIT 1`, c.id, this.clock());
    if (!c.checked) {
      // Local validation only. A real probe would be charged at the online rate.
      try {
        if (first) {
          credential(config.provider);
          bodyOptions(config, batchEndpoint(config).protocol);
        }
        s.run("UPDATE configs SET checked=1 WHERE id=?", c.id);
      } catch (e) {
        this.reject(c, first.id, e, config.provider);
      }
      return;
    }
    if (!first || this.active.size >= MAX_WORKERS) return;
    if (!canPrepareBatch(s, c.job, c, this.scheduler.flights)) return;
    if (s.get(`SELECT count(*) n FROM native_batches WHERE provider=?
      AND phase IN ('creating','pending','uncertain')`, config.provider).n >= MAX_OPEN) return;
    this.launch(c.id, () => this.submit(c, config, first.id));
    return true;
  }

  block(job, error) {
    this.s.run(`UPDATE jobs SET state='preflight_blocked',error=?
      WHERE id=? AND state IN ('preflight','running')`, error, job);
  }

  reject(c, item, e, provider) {
    if (!this.s.get("SELECT 1 FROM items WHERE id=? AND config=? AND state IN ('queued','waiting')", item, c.id)) return;
    const error = errorJSON(e, provider, e.kind === "auth" ? "auth" : "parameter");
    this.s.tx(() => {
      this.s.run("UPDATE items SET state='held',error=? WHERE id=? AND config=? AND state IN ('queued','waiting')",
        error, item, c.id);
      this.block(c.job, error);
    });
  }

  async submit(c, config, first) {
    const s = this.s;
    const signal = this.abort.signal;
    const id = randomUUID();
    const entries = [], items = [];
    let api, current = first, bytes = 0;
    try {
      api = new BatchAPI(config, signal);
      // Bound both row count and payload. Never load an unbounded job into memory.
      // Leave room for the OpenCode JSON envelope. Larger uploads require explicit batchSize.
      const maxBytes = config.batchSize > 5000 && config.provider === "opencode"
        ? 64 * 1024 * 1024 - 65536
        : config.batchSize > 5000 && config.provider === "mimo" ? 128_000_000 : MAX_BYTES;
      const limit = config.batchSize ?? (api.kind === "google" ? 250 : 1000);
      while (items.length < limit) {
        const item = s.get(`SELECT id,input,state,error FROM items INDEXED BY batch_queue WHERE config=? AND id>=?
          AND state IN ('queued','waiting') AND next<=? ORDER BY id LIMIT 1`, c.id, current, this.clock());
        if (!item) break;
        current = item.id;
        const body = await encodeBatchBody(config, JSON.parse(item.input), signal);
        const attempt = randomUUID();
        const entry = api.entry(attempt, body);
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (bytes > maxBytes) {
          if (!items.length) throw Error("单项请求超过 Batch 字节上限");
          break;
        }
        entries.push(entry);
        items.push({ ...item, attempt });
        current++;
        if (items.length % 32 === 0) await yieldLoop();
        if (signal.aborted) return;
      }
    } catch (e) {
      if (e.code?.startsWith?.("ERR_SQLITE")) throw e;
      if (!signal.aborted) this.reject(c, current, e, config.provider);
      return;
    }
    // Re-check optimistic reads after asynchronous encoding, including pause/edit races.
    if (!items.length || signal.aborted || this.scheduler.stopped ||
        pauseForBudget(s, c.job) ||
        !s.get(`SELECT 1 FROM jobs j JOIN configs c ON c.job=j.id WHERE j.state='running'
          AND NOT EXISTS(SELECT 1 FROM online_retries WHERE job=j.id)
          AND c.id=? AND c.fingerprint=?`, c.id, c.fingerprint) ||
        items.some(i => !s.get(`SELECT 1 FROM items WHERE id=? AND config=? AND input=?
          AND state=?`, i.id, c.id, i.input, i.state))) return;
    if (s.get(`SELECT count(*) n FROM native_batches WHERE provider=?
      AND phase IN ('creating','pending','uncertain')`, config.provider).n >= MAX_OPEN) return;

    const { flights } = this.scheduler;
    if (!canDispatch(s, c.job, c, items, flights, "batch")) return;
    const started = this.clock();
    s.tx(() => {
      s.run(`INSERT INTO native_batches(id,job,config,provider,total,created,phase)
        VALUES(?,?,?,?,?,?,'creating')`, id, c.job, c.id, config.provider, items.length, started);
      for (const i of items) {
        s.run("UPDATE items SET state='running',attempts=attempts+1,error=NULL WHERE id=?", i.id);
        s.run("INSERT INTO attempts(id,item,started,state) VALUES(?,?,?,'running')", i.attempt, i.id, started);
        s.run("INSERT INTO native_items(batch,attempt) VALUES(?,?)", id, i.attempt);
      }
    });

    flights.add(c, items.length);
    const postponed = Error("已暂停提交，未创建远端 Batch");
    let sent = false, remote;
    try {
      remote = await api.submit("llm-req-" + id, entries, () => {
        // Uploading a file can take minutes. Check again before the paid
        // create call even if this shard already owns every queued row.
        if (signal.aborted || this.scheduler.stopped ||
            !s.get(`SELECT 1 FROM jobs WHERE id=? AND state='running'
              AND NOT EXISTS(SELECT 1 FROM online_retries WHERE job=jobs.id)`, c.job) ||
            jobBudgetBlock(s, c.job)) throw postponed;
        // The proposed shard counts once, even when another shard of this
        // config is already being processed upstream. No await in this gap.
        flights.remove(c.job, c.id, items.length);
        try {
          if (!canDispatch(s, c.job, c, items, flights, "create")) throw postponed;
        } finally {
          flights.add(c, items.length);
        }
        sent = true;
      });
    } catch (e) {
      if (e === postponed) {
        // The file upload alone is not a model request. Return its exact
        // rows to the queue without inventing failed attempts or retries.
        s.tx(() => {
          s.run("DELETE FROM native_batches WHERE id=?", id);
          for (const i of items) {
            s.run("DELETE FROM attempts WHERE id=?", i.attempt);
            s.run("UPDATE items SET state=?,error=?,attempts=attempts-1 WHERE id=?", i.state, i.error, i.id);
          }
          pauseForBudget(s, c.job);
        });
        flights.remove(c.job, c.id, items.length);
        return;
      }
      if (e.code?.startsWith?.("ERR_SQLITE")) throw e;
      // No automatic replay after a lost acknowledgement, even on process restart.
      const uncertain = sent && !(e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 408);
      const kind = classify(e, config.provider).kind;
      const error = errorJSON(e, config.provider, uncertain ? "uncertain" : kind === "content" ? "batch" : kind);
      s.tx(() => {
        if (uncertain) s.run("UPDATE native_batches SET phase='uncertain',error=? WHERE id=?", error, id);
        else this.finish(id, "failed", error);
        this.block(c.job, error);
      });
      return;
    }
    s.run("UPDATE native_batches SET phase='pending',remote_id=?,next=? WHERE id=?",
      remote, this.clock() + POLL_MS, id);
  }

  async poll(b) {
    const config = JSON.parse(b.body);
    const s = this.s;
    const signal = this.abort.signal;
    try {
      const api = new BatchAPI(config, signal);
      if (b.cancel === 1) {
        try { await api.cancel(b.remote_id); }
        catch (e) { if (e.statusCode !== 409) throw e; }
        s.run("UPDATE native_batches SET cancel=2 WHERE id=?", b.id);
      }
      const info = await api.poll(b.remote_id);
      if (!info.done) {
        s.run("UPDATE native_batches SET status=?,next=?,error=NULL WHERE id=?",
          info.status, this.clock() + POLL_MS, b.id);
        return;
      }
      // Discard staged records from an earlier interrupted or malformed download.
      s.run("UPDATE native_items SET outcome=NULL WHERE batch=? AND outcome IS NOT NULL", b.id);
      const seen = new Set();
      const staged = [];
      let stagedBytes = 0;
      const flush = () => {
        if (!staged.length) return;
        s.tx(() => {
          for (const [key, data] of staged)
            s.run("UPDATE native_items SET outcome=? WHERE batch=? AND attempt=?", data, b.id, key);
        });
        staged.length = stagedBytes = 0;
      };
      for await (const row of info.rows) {
        const key = row.key;
        if (typeof key !== "string" ||
            !s.get("SELECT 1 FROM native_items WHERE batch=? AND attempt=?", b.id, key))
          throw Error("Batch 结果 ID 不匹配，请核对远端任务");
        if (seen.has(key)) throw Error("Batch 返回重复 ID");
        seen.add(key);
        let result, error;
        try {
          result = await decodeBatchResult(config, row, signal);
        } catch (e) {
          if (signal.aborted) return;
          const record = JSON.parse(errorJSON(e, config.provider));
          if (record.kind === "content") result = contentFilteredResult(e.capture || {}, record);
          else error = { record, capture: e.capture };
        }
        // Stage each record, so a truncated download cannot expose a partial batch
        // to retry actions. Re-reading results never submits a generation request.
        const data = JSON.stringify({ result, error });
        staged.push([key, data]);
        stagedBytes += Buffer.byteLength(data);
        if (staged.length >= 32 || stagedBytes >= 4_000_000) {
          flush();
          await yieldLoop();
        }
        if (signal.aborted) return;
      }
      flush();
      const missing = seen.size < b.total
        ? errorJSON(Error(info.error?.message || "Batch 未返回对应结果 (" + info.status + ")"), b.provider, "batch")
        : null;
      s.tx(() => {
        s.run("UPDATE native_batches SET status=?,cost=? WHERE id=?", info.status, info.cost, b.id);
        this.finish(b.id, seen.size ? "done" : "failed", missing);
        if (!seen.size && s.get("SELECT 1 FROM items WHERE config=? AND state='queued'", b.config))
          this.block(b.job, missing);
      });
    } catch (e) {
      if (e.code?.startsWith?.("ERR_SQLITE")) throw e;
      if (signal.aborted) return;
      const error = errorJSON(e, b.provider);
      // GETs are safe to retry; an operator may also refresh credentials and poll now.
      s.run("UPDATE native_batches SET next=?,error=? WHERE id=?", this.clock() + 300_000, error, b.id);
      if ([400, 401, 403, 404, 410].includes(e.statusCode) || e.kind === "auth" ||
          /Batch (结果 ID|返回重复|返回内容过大)/.test(e.message)) this.block(b.job, error);
    }
  }

  // Called inside a transaction; attempts and exportable results become visible together.
  finish(id, phase, fallback) {
    const s = this.s;
    const now = this.clock();
    const charges = batchMeter(s, id);
    for (const { attempt, item } of s.all(`SELECT n.attempt,a.item FROM native_items n
        JOIN attempts a ON n.attempt=a.id WHERE n.batch=?`, id)) {
      const raw = s.get("SELECT outcome FROM native_items WHERE attempt=?", attempt).outcome;
      const { result, error } = JSON.parse(raw || "{}");
      const capture = result || error?.capture || {};
      const message = result ? null : error ? JSON.stringify(error.record) : fallback;
      charges?.add(capture, Boolean(result) || ["interrupted","uncertain"].includes(JSON.parse(message || "null")?.kind));
      s.run(`UPDATE attempts SET ended=?,state=?,error=?,usage=?,cost=?,currency=?,request_id=?,partial=?
        WHERE id=?`, now, result ? "succeeded" : "failed", message,
        capture.usage ? JSON.stringify(capture.usage) : null, capture.cost ?? null, capture.currency ?? null,
        capture.requestId ?? null, error ? JSON.stringify({ text: capture.partial || "",
          reasoning: capture.reasoning || "", logprobs: capture.logprobs }) : null, attempt);
      s.run("UPDATE items SET state=?,next=0,error=?,result=? WHERE id=?",
        result ? "succeeded" : "held", message, result ? JSON.stringify(result) : null, item);
    }
    s.run("UPDATE native_items SET outcome=NULL WHERE batch=?", id);
    const shard = s.get("UPDATE native_batches SET phase=?,error=?,next=0 WHERE id=? RETURNING job,config,total", phase, fallback, id);
    charges?.commit();
    this.scheduler.flights.remove(shard.job, shard.config, shard.total);
  }

  action(job, id, { action, remoteId: remote } = {}) {
    const s = this.s;
    const b = s.get(`SELECT n.*,c.body FROM native_batches n JOIN configs c ON c.id=n.config
      WHERE n.id=? AND n.job=?`, id, job);
    if (!b || this.active.has(id)) throw Error("找不到该 Batch 或正在查询，请稍后重试");
    s.tx(() => {
      if ((b.phase === "uncertain" || (b.phase === "pending" && b.error)) && action === "attach") {
        const value = remoteId(remote, batchEndpoint(JSON.parse(b.body)).kind);
        s.run("UPDATE native_batches SET remote_id=?,phase='pending',status=NULL,cancel=0,next=0,error=NULL WHERE id=?", value, id);
      } else if ((b.phase === "uncertain" || (b.phase === "pending" && b.error)) && action === "abandon") {
        s.run("UPDATE native_items SET outcome=NULL WHERE batch=?", id);
        this.finish(id, "failed", errorJSON(Error("已放弃关联，重试可能重复计费"), b.provider, "uncertain"));
      } else if (b.phase === "pending" && action === "cancel") {
        s.run("UPDATE jobs SET state='paused' WHERE id=?", job);
        s.run("UPDATE native_batches SET cancel=1,next=0 WHERE id=?", id);
      } else if (b.phase === "pending" && action === "poll") {
        if (JSON.parse(b.error || "null")?.kind === "auth") this.scheduler.reloadCredentials(b.provider);
        s.run("UPDATE native_batches SET next=0 WHERE id=?", id);
      } else throw Error("Batch 状态不允许该操作");
      s.run("INSERT INTO actions(job,time,action,detail) VALUES(?,?,?,?)", job, this.clock(),
        "batch_" + action, JSON.stringify({ id }));
      this.nextScan = 0;
    });
  }
}
