import { scheduleSingle } from "./single-run.js";
import { initRunPolicy, importMode } from "./run-policy.js";
import { initTasks } from "./tasks.js";
import { initStorage } from "./storage.js";
import { providerPrices } from "./catalog.js";
import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { budgetSummary, chargeAttempt, initBudgets, overviewBudgets, setBudget, taskBudget } from "./budget.js";
import { normalizeUsage, tokenSum } from "./usage.js";
import { canonical, validateConfig, validateQuery, contentFilteredResult } from "./policy.js";
function parseErrorSafe(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return parsed;
    return { message: String(parsed) };
  } catch {
    return { message: String(raw) };
  }
}
function emptyUsage() {
  return {
    attempts: 0, cost: {}, costAttempts: 0, tokenAttempts: 0, unknownAttempts: 0,
    inputTokens: 0, outputTokens: 0,
  };
}
function emptyMetrics() {
  return {
    cost: {}, billedAttempts: 0, concludedAttempts: 0, inputTokens: 0, outputTokens: 0,
    cacheReadTokens: null, cacheWriteTokens: null,
    contentFiltered: 0,
  };
}
// A recovered request can have a local end time but no known outcome.
// Match the trend's measured attempts without dropping any billable rows.
const TIMED = "FILTER (WHERE a.state IN ('succeeded','failed') AND a.ended>=a.started)";
function archivedTiming(trend) {
  let durationMs = 0, durationSamples = 0;
  for (const bin of JSON.parse(trend)?.bins ?? []) {
    // Older archives retained rounded averages instead of sums and counts.
    const n = bin.durationSamples ?? (bin.avgMs == null ? 0 : bin.success + bin.failed);
    durationMs += bin.durationMs ?? n * (bin.avgMs ?? 0);
    durationSamples += n;
  }
  return { durationMs, durationSamples };
}
function addCacheTokens(target, source) {
  for (const k of ["cacheReadTokens", "cacheWriteTokens"])
    if (source[k] != null) target[k] = (target[k] ?? 0) + source[k];
}
function addAmounts(target, amounts) {
  for (const [key, amount] of Object.entries(amounts))
    target[key] = (target[key] ?? 0) + amount;
}
function cache(map, key, value, maxEntries) {
  if (!map.has(key) && map.size >= maxEntries) map.delete(map.keys().next().value);
  map.set(key, value);
  return value;
}
const JOBS = `SELECT j.*, coalesce(r.strategy,'full') strategy, coalesce(r.grace_days,7) graceDays, r.exported_at exportedAt,
  r.cleanup_at cleanupAt, r.summary_at summaryAt, t.id taskId, t.name taskName, t.submission_key taskKey
  FROM jobs j LEFT JOIN job_storage r ON r.job=j.id
  LEFT JOIN task_jobs m ON m.job=j.id LEFT JOIN tasks t ON t.id=m.task`;
const withRetention = job => job && { ...job, summaryOnly: job.summaryAt !== null };
const SINGLE = "SELECT job,item,state,EXISTS(SELECT 1 FROM auto_runs a WHERE a.job=single_runs.job) autoContinue FROM single_runs";
const singleInfo = r => r ? { item: r.item, state: r.state, ...(r.autoContinue && { autoContinue: true }) } : null;

export class Store {
  constructor(path) {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.statements = new Map();
    this.writeSeq = 0;
    this._overviewCache = new Map();
    this._completedRollups = new Map();
    this._jobMetaCache = new Map();
    this._metricsRevisions = new Map();
    this.db = new DatabaseSync(path);
    let previousUsage, normalized;
    this.db.function("legacy_token_count", { deterministic: true }, (json, key) => {
      if (previousUsage !== json) {
        normalized = normalizeUsage(JSON.parse(json));
        previousUsage = json;
      }
      return normalized[key];
    });
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, submission_key TEXT UNIQUE, name TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL, error TEXT);
      CREATE TABLE IF NOT EXISTS configs(id TEXT PRIMARY KEY, job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, batch TEXT NOT NULL, fingerprint TEXT NOT NULL, body TEXT NOT NULL, checked INTEGER NOT NULL DEFAULT 0, UNIQUE(job,batch));
      CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY, job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, config TEXT NOT NULL REFERENCES configs(id), query_id TEXT NOT NULL, input TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0, interruptions INTEGER NOT NULL DEFAULT 0, free_failures INTEGER NOT NULL DEFAULT 0, next INTEGER NOT NULL DEFAULT 0, error TEXT, result TEXT, UNIQUE(job,query_id));
      CREATE TABLE IF NOT EXISTS single_runs(job TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE, item INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, state TEXT NOT NULL);
      -- A retry on a stopped Job authorizes only its new online configs. Keep
      -- the allowlist across restarts, even if a config is later split or removed.
      CREATE TABLE IF NOT EXISTS online_retries(
        job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, config TEXT NOT NULL,
        PRIMARY KEY(job,config)
      ) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS end_online_retry AFTER UPDATE OF state ON jobs
        WHEN OLD.state='running' AND NEW.state!='running'
          AND EXISTS(SELECT 1 FROM online_retries WHERE job=NEW.id)
        BEGIN
          -- A failed probe cannot hand the paused queue to ordinary preflight recovery.
          UPDATE jobs SET state='paused' WHERE id=NEW.id AND NEW.state='preflight_blocked';
          DELETE FROM online_retries WHERE job=NEW.id;
        END;
      CREATE INDEX IF NOT EXISTS pending_singles ON single_runs(job,item) WHERE state='pending';
      CREATE INDEX IF NOT EXISTS items_job_id ON items(job,id);
      CREATE INDEX IF NOT EXISTS items_job_state_id ON items(job,state,id,config);
      -- This covering index also serves job/state checks. Dispatch scans by config.
      DROP INDEX IF EXISTS queue_idx;
      CREATE INDEX IF NOT EXISTS filtered_items ON items(job,id)
        WHERE state='succeeded' AND json_extract(result,'$.contentFiltered')=1;
      DROP INDEX IF EXISTS refused_items;
      CREATE INDEX IF NOT EXISTS config_queue ON items(config,state,next);
      CREATE INDEX IF NOT EXISTS batch_queue ON items(config,id) WHERE state IN ('queued','waiting');
      CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY, item INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, started INTEGER NOT NULL, ended INTEGER, state TEXT NOT NULL, counted INTEGER NOT NULL DEFAULT 1, error TEXT, usage TEXT, cost REAL, currency TEXT, request_id TEXT, partial TEXT);
      CREATE INDEX IF NOT EXISTS attempt_items ON attempts(item,started);
      CREATE INDEX IF NOT EXISTS recent_successes ON attempts(ended,item) WHERE state='succeeded';
      CREATE INDEX IF NOT EXISTS recent_failures ON attempts(ended,item) WHERE state='failed';
      CREATE TABLE IF NOT EXISTS native_batches(
        id TEXT PRIMARY KEY, job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        config TEXT NOT NULL, provider TEXT NOT NULL, total INTEGER NOT NULL, created INTEGER NOT NULL,
        phase TEXT NOT NULL, remote_id TEXT, status TEXT, next INTEGER NOT NULL DEFAULT 0,
        cancel INTEGER NOT NULL DEFAULT 0, error TEXT, cost REAL, UNIQUE(provider, remote_id)
      );
      CREATE INDEX IF NOT EXISTS native_pending ON native_batches(phase,next);
      CREATE INDEX IF NOT EXISTS native_jobs ON native_batches(job,config);
      CREATE TABLE IF NOT EXISTS native_items(
        batch TEXT NOT NULL REFERENCES native_batches(id) ON DELETE CASCADE,
        attempt TEXT PRIMARY KEY REFERENCES attempts(id) ON DELETE CASCADE, outcome TEXT
      );
      CREATE INDEX IF NOT EXISTS native_by_batch ON native_items(batch);
      CREATE TABLE IF NOT EXISTS controls(provider TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS actions(id INTEGER PRIMARY KEY, item INTEGER, job TEXT, time INTEGER, action TEXT, detail TEXT);
      CREATE INDEX IF NOT EXISTS actions_job_time ON actions(job,time);
      CREATE INDEX IF NOT EXISTS actions_item_time ON actions(item,time);
    `);
    if (!this.all("PRAGMA table_info(attempts)").some(c => c.name === "billing_config"))
      this.db.exec("ALTER TABLE attempts ADD COLUMN billing_config TEXT");
    initTasks(this);
    initRunPolicy(this);
    initBudgets(this);
    initStorage(this);
  }
  statement(sql) {
    // Bulk selections generate SQL with a variable number of placeholders.
    return this.statements.get(sql) ?? cache(this.statements, sql, this.db.prepare(sql), 256);
  }
  run(sql, ...params) {
    const res = this.statement(sql).run(...params);
    this.writeSeq++;
    if (this._metricsRevisions.size) {
      if (this._attemptJob) this._metricsRevisions.delete(this._attemptJob);
      else this._metricsRevisions.clear();
    }
    return res;
  }
  // Dispatch and settlement change item/attempt history for one job only.
  // Shared budgets, sibling job states and the dashboard still use writeSeq.
  // All other writes (including operator edits and recovery) invalidate all
  // revisions. Eviction merely forces a fresh read.
  metricsRevision(id) {
    return this._metricsRevisions.get(id) ?? cache(this._metricsRevisions, id, this.writeSeq, 256);
  }
  get(sql, ...params) {
    return this.statement(sql).get(...params);
  }
  all(sql, ...params) {
    return this.statement(sql).all(...params);
  }
  tx(fn, { attemptJob } = {}) {
    this.db.exec("BEGIN IMMEDIATE");
    this._attemptJob = attemptJob;
    try {
      const x = fn();
      this.db.exec("COMMIT");
      return x;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this._attemptJob = undefined;
    }
  }
  // Each Task shares a single commit boundary across all its child jobs for
  // header creation, each streamed chunk, and final release to the scheduler.
  importWrite(fn) {
    return this.db.isTransaction ? fn() : this.tx(fn);
  }
  begin(spec, sharedCurrency = null) {
    if (spec?.runOne !== undefined && typeof spec.runOne !== "boolean")
      throw Error("runOne 必须为 boolean");
    if (spec?.startPaused !== undefined && typeof spec.startPaused !== "boolean")
      throw Error("startPaused 必须为 boolean");
    const single = spec?.config !== undefined;
    if (single && spec.batches !== undefined) throw Error("config 与 batches 只能选一个");
    const definitions = single ? [{ id: "main", config: spec.config }] : spec?.batches;
    if (!Array.isArray(definitions) || !definitions.length) throw Error("batches 不能为空");
    if (definitions.length > 1000) throw Error("最多 1000 个配置批次");
    if (
      spec.submissionKey !== undefined &&
      (typeof spec.submissionKey !== "string" ||
        !spec.submissionKey ||
        spec.submissionKey.length > 256)
    )
      throw Error("submissionKey 无效");
    if (spec.submissionKey) {
      const previous = this.get(
        "SELECT id FROM jobs WHERE submission_key=?",
        spec.submissionKey,
      );
      if (previous) throw Error(`submissionKey 已存在，原 Job: ${previous.id}`);
    }
    const id = randomUUID();
    return this.importWrite(() => {
      this.run(
        "INSERT INTO jobs VALUES(?,?,?,?,?,NULL)",
        id,
        spec.submissionKey || null,
        String(spec.name || "Untitled").slice(0, 200),
        "importing",
        Date.now(),
      );
      this.run("INSERT INTO job_storage(job,strategy,grace_days) SELECT ?,strategy,grace_days FROM storage_policy", id);
      const batches = new Map();
      for (const b of definitions) {
        if (typeof b?.id !== "string" || !b.id || batches.has(b.id))
          throw Error("batch.id 缺失或重复");
        const config = validateConfig(b.config);
        const first = definitions[0].config;
        if (config.provider !== first.provider || config.model !== first.model)
          throw Error("每个 Job 仅支持一个平台和一个模型，多模型比较请使用 prepare_task()");
        const body = canonical(config);
        const cid = randomUUID();
        this.run(
          "INSERT INTO configs(id,job,batch,fingerprint,body) VALUES(?,?,?,?,?)",
          cid,
          id,
          b.id,
          createHash("sha256").update(body).digest("hex"),
          body,
        );
        batches.set(b.id, cid);
      }
      const deferred = new Set(definitions.filter(b => b.deferred === true).map(b => b.id));
      const prices = providerPrices(definitions.map(b => b.config));
      if (spec.budget !== undefined) setBudget(this, id, spec.budget, prices);
      else if (prices.length && (!sharedCurrency || sharedCurrency === prices[0].currency))
        setBudget(this, id, { currency: prices[0].currency }, prices);
      return { id, batches, deferred, single, count: 0, ...importMode(this, spec, definitions) };
    });
  }
  append(importer, rows) {
    if (importer.count + rows.length > 100000) throw Error("Job 最多 100000 条");
    this.importWrite(() => {
      for (const [index, row] of rows.entries()) {
        let q = row;
        if (importer.single) {
          const fields = typeof row === "string" ? { prompt: row } : row;
          q = { id: String(importer.count + index + 1), batch: "main", ...fields };
        }
        validateQuery(q);
        const config = importer.batches.get(q.batch);
        if (!config) throw Error(`未知 batch: ${q.batch}`);
        this.run(
          "INSERT INTO items(job,config,query_id,input) VALUES(?,?,?,?)",
          importer.id,
          config,
          q.id,
          JSON.stringify(q),
        );
      }
    });
    importer.count += rows.length;
  }
  // Only extend an existing, named config. The caller supplies stable query IDs.
  appendQueries(job, { batch, queries, activate = false }) {
    this.requireDetails(job);
    if (typeof batch !== "string" || !batch || !Array.isArray(queries) || !queries.length ||
        typeof activate !== "boolean") throw Error("追加的 batch、queries 或 activate 无效");
    return this.tx(() => {
      const current = this.get("SELECT state FROM jobs WHERE id=?", job);
      if (!current || current.state === "importing") throw Error("Job 不存在或尚未导入完成");
      const c = this.get("SELECT id FROM configs WHERE job=? AND batch=?", job, batch);
      if (!c) throw Error("找不到配置批次");
      if (this.get("SELECT 1 FROM online_retries WHERE job=? AND config=?", job, c.id))
        throw Error("该配置正在实时重试，请等待重试结束后再追加");
      const n = this.get("SELECT count(*) n FROM items WHERE job=?", job).n;
      const first = !this.get("SELECT 1 FROM items WHERE config=? LIMIT 1", c.id);
      let added = 0;
      for (const q of queries) {
        validateQuery(q);
        if (q.batch !== batch) throw Error("追加条目的 batch 不一致");
        const old = this.get("SELECT config,input FROM items WHERE job=? AND query_id=?", job, q.id);
        if (old) {
          if (old.config !== c.id || canonical(JSON.parse(old.input)) !== canonical(q))
            throw Error("已有 query.id 对应不同请求");
          continue;
        }
        if (++added + n > 100000) throw Error("Job 最多 100000 条");
        this.run("INSERT INTO items(job,config,query_id,input) VALUES(?,?,?,?)",
          job, c.id, q.id, JSON.stringify(q));
      }
      if (added) {
        if (first) this.run("UPDATE configs SET checked=0 WHERE id=?", c.id);
        // Never override a manual pause, a blocked preflight or an unresolved submission.
        if (["completed", "needs_attention"].includes(current.state))
          this.run("UPDATE jobs SET state=? WHERE id=?", activate ? "running" : "paused", job);
        this.run("INSERT INTO actions(job,time,action,detail) VALUES(?,?,?,?)",
          job,Date.now(),"append",JSON.stringify({batch,added}));
      }
      return { added, existing: queries.length - added };
    });
  }
  abortImport(importer) {
    this.run("DELETE FROM jobs WHERE id=? AND state='importing'", importer.id);
  }
  seal(importer) {
    if (!importer.count) throw Error("Job 不能为空");
    this.importWrite(() => {
      const paused = importer.startPaused || importer.runOne;
      this.run("UPDATE jobs SET state=? WHERE id=?", paused ? "paused" : "preflight", importer.id);
      if (importer.runOne) scheduleSingle(this, importer.id);
      if (importer.autoContinue)
        this.run("INSERT INTO auto_runs SELECT job FROM single_runs WHERE job=?", importer.id);
    });
    return importer.id;
  }
  recover() {
    this.tx(() => {
      this.run("DELETE FROM jobs WHERE state='importing'");
      this.run("UPDATE jobs SET state='paused' WHERE id IN (SELECT job FROM budget_risks WHERE approved=1)");
      this.run("UPDATE budget_risks SET approved=0 WHERE approved=1");
      // An interrupted sample is never automatically sent a second time.
      this.run("DELETE FROM single_runs WHERE job IN (SELECT job FROM auto_runs)");
      this.run("UPDATE single_runs SET state='done' WHERE state='running'");
      // Adopt previously held moderation blocks without sending them upstream again.
      const filtered = this.all(
        "SELECT * FROM items WHERE state='held' AND json_extract(error,'$.kind')='content'",
      );
      for (const item of filtered) {
        const attempt = this.get(
          "SELECT * FROM attempts WHERE item=? ORDER BY started DESC, rowid DESC LIMIT 1", item.id,
        );
        const partial = JSON.parse(attempt?.partial || "null") || {};
        const capture = {
          partial: partial.text || "", reasoning: partial.reasoning || "",
          usage: normalizeUsage(JSON.parse(attempt?.usage || "null")), cost: attempt?.cost ?? null,
          currency: attempt?.currency ?? null, requestId: attempt?.request_id ?? null,
        };
        this.run(
          "UPDATE items SET state='succeeded',next=0,error=NULL,result=? WHERE id=?",
          JSON.stringify(contentFilteredResult(capture, JSON.parse(item.error))), item.id,
        );
        this.run(
          "UPDATE configs SET checked=1 WHERE job=? AND fingerprint=(SELECT fingerprint FROM configs WHERE id=?)",
          item.job, item.config,
        );
        this.run(
          `UPDATE jobs SET state=CASE WHEN EXISTS(SELECT 1 FROM configs WHERE job=? AND checked=0)
           THEN 'preflight' ELSE 'running' END,error=NULL
           WHERE id=? AND state IN ('preflight_blocked','needs_attention')`,
          item.job, item.job,
        );
      }

      // A remote batch can outlive the process. Never run the online retry policy on it.
      const unknown = JSON.stringify({ kind: "uncertain", message: "Batch 创建时中断，请核对供应商记录并关联远端 ID，避免重复计费" });
      this.run("UPDATE native_batches SET phase='uncertain',error=? WHERE phase='creating'", unknown);
      this.run(`UPDATE jobs SET state='preflight_blocked',error=? WHERE state!='paused'
        AND id IN (SELECT job FROM native_batches WHERE phase='uncertain')`, unknown);
      this.run("UPDATE native_batches SET next=0 WHERE phase='pending'");
      const rows = this.all(
        `SELECT i.*,a.id AS attempt_id FROM items i JOIN attempts a ON a.item=i.id WHERE a.state='running'
         AND NOT EXISTS(SELECT 1 FROM native_items n WHERE n.attempt=a.id)`,
      );
      for (const i of rows) {
        const n = i.interruptions + 1;
        const state = n >= 2 || i.attempts >= 3 ? "held" : "waiting";
        const error = JSON.stringify({
          kind: "interrupted",
          message:
            "进程中断：上游可能已完成；5 分钟后最多恢复一次，可能重复计费",
        });
        this.run(
          "UPDATE attempts SET state=?,ended=?,error=? WHERE id=?",
          "uncertain",
          Date.now(),
          error,
          i.attempt_id,
        );
        this.run(
          "UPDATE items SET state=?,interruptions=?,next=?,error=? WHERE id=?",
          state,
          n,
          Date.now() + 300000,
          error,
          i.id,
        );
        const config = this.get("SELECT body FROM configs WHERE id=?", i.config);
        chargeAttempt(this, i.job, config.body, {}, true);
        if (state === "held")
          this.run(
            "UPDATE jobs SET state='preflight_blocked',error=? WHERE id=? AND state='preflight'",
            error,
            i.job,
          );
      }
    });
  }
  jobs() {
    return this.all(JOBS + " ORDER BY j.created DESC").map(withRetention);
  }
  job(id) {
    return withRetention(this.get(JOBS + " WHERE j.id=?", id));
  }
  requireDetails(id) {
    if (this.get("SELECT 1 FROM job_storage WHERE job=? AND summary_at IS NOT NULL", id))
      throw Object.assign(Error("此任务仅保留摘要，明细已清除"), { status: 410 });
  }
  // Overview and detail share the same per-config rollup. Count from the
  // covering config_queue index and read attempts just once, including retries.
  jobMetrics(job) {
    const id = job.id;
    const cached = this._jobMetaCache.get(id);
    const revision = this.metricsRevision(id);
    if (cached?.revision === revision) return cached;
    if (job.summaryOnly) {
      if (cached?.archived) return cached;
      const { metrics } = this.get("SELECT metrics FROM job_storage WHERE job=?", id);
      return cache(this._jobMetaCache, id, {
        ...JSON.parse(metrics), archived: true, topError: null, observations: [],
      }, 128);
    }
    // A completed job can only be reopened by an audited operator action
    // or append. Writes in a different job need not rescan its full history.
    const action = this.get("SELECT id,time,action FROM actions WHERE job=? ORDER BY time DESC,id DESC LIMIT 1", id);
    if (job.state === "completed" && cached?.completed && cached.action === action?.id)
      return cached;
    const counts = {}, totals = {}, metrics = emptyMetrics();
    // Keep the cause with the cached and archived snapshot. A later append
    // or retry supersedes the manual close and can finish normally again.
    if (job.state === "completed" && ["mark_complete", "complete"].includes(action?.action))
      metrics.manualCompletion = true;
    const timing = { durationMs: 0, durationSamples: 0 };
    const configs = this.all(`SELECT id,json_extract(body,'$.provider') provider,
      json_extract(body,'$.model') model,coalesce(json_extract(body,'$.execution'),'online') execution
      FROM configs WHERE job=? ORDER BY rowid`, id);
    const batchCounts = {}, batchUsage = {};
    const origins = new Map(), observations = [];
    let lastActivity = Math.max(job.created, action?.time ?? 0);
    for (const config of configs) {
      const c = batchCounts[config.id] = Object.fromEntries(this.all(
        "SELECT state,count(*) n FROM items WHERE config=? GROUP BY state", config.id,
      ).map(row => [row.state, row.n]));
      addAmounts(counts, c);
      batchUsage[config.id] = { ...emptyUsage(), cacheReadTokens: null, cacheWriteTokens: null, avgDurationMs: null };
      origins.set(config.id, { config, usage: batchUsage[config.id] });
    }

    // A batch may have been split, deleted, or edited in place. A former
    // model still contributes to job/provider totals, never to its successor.
    function billingGroup(key) {
      if (origins.has(key)) return origins.get(key);
      if (!key?.startsWith("{")) return null;
      const config = JSON.parse(key);
      const active = origins.get(config.id);
      if (active && ["provider", "model", "execution"].every(k => active.config[k] === config[k]))
        return active;
      const archived = { config, usage: emptyUsage() };
      origins.set(key, archived);
      return archived;
    }

    // A reported shard total replaces its per-attempt amounts, even if a
    // failed item was later moved to a different config. Skip the joins for
    // jobs without such receipts.
    const fees = this.all(`SELECT coalesce((SELECT a.billing_config FROM native_items n
        JOIN attempts a ON a.id=n.attempt WHERE n.batch=b.id LIMIT 1), b.config) AS origin,
        b.provider,sum(b.cost) amount FROM native_batches b
      WHERE b.job=? AND b.cost IS NOT NULL GROUP BY origin,b.provider`, id);
    const fee = fees.length ? "b.cost" : "NULL";
    const joins = fees.length ? `LEFT JOIN native_items n ON n.attempt=a.id
      LEFT JOIN native_batches b ON b.id=n.batch` : "";
    for (const row of this.all(`SELECT coalesce(a.billing_config,i.config) origin,
        CASE WHEN ${fee} IS NOT NULL THEN 'USD' WHEN a.cost IS NOT NULL THEN a.currency END receipt,
        count(*) n, count(coalesce(a.cost,${fee})) cost_count,
        sum(a.cost) FILTER (WHERE ${fee} IS NULL) cost,
        count(a.usage) token_count, sum(a.cost IS NULL AND ${fee} IS NULL AND a.usage IS NULL) unknown_count,
        sum(CASE WHEN a.state IN ('succeeded','uncertain') OR a.cost IS NOT NULL OR ${fee} IS NOT NULL
          OR a.usage IS NOT NULL THEN 1 WHEN json_extract(a.error,'$.kind') IN ('interrupted','uncertain')
          OR length(json_extract(a.partial,'$.text'))>0 OR length(json_extract(a.partial,'$.reasoning'))>0
          THEN 1 ELSE 0 END) samples,
        ${tokenSum("inputTokens")} input_tokens,
        ${tokenSum("outputTokens")} output_tokens,
        ${tokenSum("cacheReadTokens")} cacheReadTokens,
        ${tokenSum("cacheWriteTokens")} cacheWriteTokens,
        sum(a.ended-a.started) ${TIMED} duration_sum, count(*) ${TIMED} duration_count,
        max(coalesce(a.ended,a.started)) activity
      FROM items i JOIN attempts a ON a.item=i.id ${joins}
      WHERE i.job=? AND a.state!='running' GROUP BY origin,receipt`, id)) {
      const { config, usage: u } = billingGroup(row.origin);
      const currency = /^[a-z]{3}$/i.test(row.receipt) ? row.receipt.toUpperCase() : "unknown";
      u.attempts += row.n;
      u.costAttempts += row.cost_count;
      u.tokenAttempts += row.token_count;
      u.unknownAttempts += row.unknown_count;
      u.inputTokens += row.input_tokens ?? 0;
      u.outputTokens += row.output_tokens ?? 0;
      addCacheTokens(u, row);
      u.durationSum = (u.durationSum ?? 0) + (row.duration_sum ?? 0);
      u.durationCount = (u.durationCount ?? 0) + row.duration_count;
      timing.durationMs += row.duration_sum ?? 0;
      timing.durationSamples += row.duration_count;
      if (row.cost != null) addAmounts(u.cost, { [currency]: row.cost });
      if (row.samples) observations.push({
        config, currency, samples: row.samples, amount: row.cost ?? 0,
        missing: row.input_tokens == null || row.output_tokens == null ? row.samples : row.samples - row.token_count,
        inp: row.input_tokens, outp: row.output_tokens, cacheRead: row.cacheReadTokens, cacheWrite: row.cacheWriteTokens,
      });
      lastActivity = Math.max(lastActivity, row.activity);
    }
    if (counts.running) {
      const running = this.get(`SELECT max(a.started) AS t FROM items i JOIN attempts a ON a.item=i.id
        WHERE i.job=? AND i.state='running' AND a.state='running'`, id);
      lastActivity = Math.max(lastActivity, running.t ?? 0);
    }

    for (const { config: { provider }, usage: u } of origins.values()) {
      if (!u.attempts) continue;
      u.avgDurationMs = u.durationCount ? Math.round(u.durationSum / u.durationCount) : null;
      delete u.durationSum;
      delete u.durationCount;
      const t = totals[provider] ??= emptyUsage();
      for (const key of ["attempts", "costAttempts", "tokenAttempts", "unknownAttempts", "inputTokens", "outputTokens"])
        t[key] += u[key];
      addAmounts(t.cost, u.cost);
      addAmounts(metrics.cost, u.cost);
      addCacheTokens(t, u);
      addCacheTokens(metrics, u);
      metrics.billedAttempts += u.costAttempts;
      metrics.concludedAttempts += u.attempts;
      metrics.inputTokens += u.inputTokens;
      metrics.outputTokens += u.outputTokens;
    }
    for (const { origin, provider, amount } of fees) {
      const group = billingGroup(origin);
      if (group) {
        addAmounts(group.usage.cost, { USD: amount });
        observations.push({ config: group.config, currency: "USD", samples: 0, missing: 0, amount });
      }
      addAmounts((totals[provider] ??= emptyUsage()).cost, { USD: amount });
      addAmounts(metrics.cost, { USD: amount });
    }
    if (counts.succeeded) {
      metrics.contentFiltered = this.get(`SELECT count(*) n FROM items INDEXED BY filtered_items
        WHERE job=? AND state='succeeded' AND json_extract(result,'$.contentFiltered')=1`, id).n;
    }
    let topError = null;
    if (counts.held || counts.waiting) {
      const row = this.get(`SELECT error,count(*) n FROM items
        WHERE job=? AND state IN ('held','waiting') AND error IS NOT NULL
        GROUP BY error ORDER BY n DESC LIMIT 1`, id);
      if (row) {
        const e = parseErrorSafe(row.error);
        topError = { kind: e?.kind ?? null, message: e?.message ?? row.error, count: row.n };
      }
    }
    const models = [...new Set(configs.map(c => c.model))];
    const providers = [...new Set(configs.map(c => c.provider))];
    const meta = {
      revision, completed: job.state === "completed", action: action?.id,
      totals, batchCounts, batchUsage, counts, metrics, timing, lastActivity, topError, models, providers, observations, configs,
    };
    return this.db.isTransaction ? meta : cache(this._jobMetaCache, id, meta, 128);
  }
  overview(maxIdleMs = 3 * 24 * 3600 * 1000, now = Date.now(), { includeArchived = false } = {}) {
    const key = `${maxIdleMs}:${Boolean(includeArchived)}`;
    const cached = this._overviewCache.get(key);
    if (cached?.writeSeq === this.writeSeq && now >= cached.computedAt && now <= cached.validUntil)
      return cached.result;

    const allJobs = this.jobs();
    // Keep only dashboard aggregates for finished jobs. A sequential walk
    // through more than 128 jobs otherwise evicts the entire detail cache
    // and rereads every finished attempt on each live update.
    const completed = new Map();
    const singles = new Map(this.all(SINGLE).map(row => [row.job, singleInfo(row)]));
    const budgets = overviewBudgets(this);
    const jobs = [], attention = [];
    const totals = { counts: {}, attempts: 0, ...emptyMetrics() };
    let validUntil = Infinity;
    // A recent task must show every sibling, including a model that finished
    // before the date filter. Keep its aggregate cost and denominator stable.
    const visibleTasks = new Set(), records = [];
    for (const job of allJobs) {
      const done = job.state === "completed";
      const saved = done && this._completedRollups.get(job.id);
      const reusable = saved && saved.archived === job.summaryOnly &&
        (job.summaryOnly || saved.action === this.get(
          "SELECT id FROM actions WHERE job=? ORDER BY time DESC,id DESC LIMIT 1", job.id,
        )?.id);
      const meta = reusable ? saved : this.jobMetrics(job);
      const { counts, metrics, lastActivity, topError, models, providers } = meta;
      if (done) completed.set(job.id, reusable ? saved : {
        counts, metrics, lastActivity, topError, models, providers, action: meta.action,
        archived: job.summaryOnly, observations: meta.observations,
      });
      const budget = budgets(job, meta, singles.get(job.id));
      const needsAction = ["needs_attention", "preflight_blocked"].includes(job.state) ||
        counts.held > 0 || (job.state === "paused" && budget.budgetBlocked && (counts.queued || counts.waiting));
      const pinned = includeArchived || counts.running || needsAction || ["running","preflight"].includes(job.state);
      const visible = pinned || now - lastActivity <= maxIdleMs;
      if (visible && !pinned) validUntil = Math.min(validUntil, lastActivity + maxIdleMs);
      if (job.taskId && visible) visibleTasks.add(job.taskId);
      if (visible || job.taskId)
        records.push({ job, visible, counts, metrics, lastActivity, topError, models, providers, budget, needsAction });
    }
    for (const { job, visible, counts, metrics, lastActivity, topError, models, providers, budget, needsAction } of records) {
      if (!visible && !visibleTasks.has(job.taskId)) continue;
      (needsAction ? attention : jobs).push({
        ...job, counts, ...metrics, lastActivity, topError, models, providers,
        single: singles.get(job.id) ?? null,
        ...budget,
      });
      addAmounts(totals.counts, counts);
      addAmounts(totals.cost, metrics.cost);
      addCacheTokens(totals, metrics);
      for (const name of ["concludedAttempts", "billedAttempts", "inputTokens", "outputTokens", "contentFiltered"])
        totals[name] += metrics[name];
    }
    totals.attempts = totals.concludedAttempts;
    const result = { jobs: attention.concat(jobs), totals, hiddenCount: allJobs.length - jobs.length - attention.length };
    if (!this.db.isTransaction) {
      this._completedRollups = completed;
      cache(this._overviewCache, key, { writeSeq: this.writeSeq, computedAt: now, validUntil, result }, 2);
    }
    return result;
  }

  summary(id) {
    const job = this.job(id);
    if (!job) return null;
    const meta = this.jobMetrics(job);
    const { counts, totals, batchCounts, batchUsage, metrics, lastActivity, observations, action } = meta;
    // Only open an archive's compact series when its detail page is requested.
    meta.timing ??= archivedTiming(this.get("SELECT trend FROM job_storage WHERE job=?", id).trend);
    const batches = this.all("SELECT id,batch,body,checked FROM configs WHERE job=? ORDER BY rowid", id)
      .map(c => ({
        id: c.id, batch: c.batch, checked: Boolean(c.checked), config: JSON.parse(c.body),
        counts: batchCounts[c.id], usage: batchUsage[c.id],
      }));

    const errorGroups = this.all(
      `SELECT c.batch AS batch,i.config AS config_id,i.state AS state,i.error AS error,count(*) AS n
       FROM items i JOIN configs c ON c.id=i.config
       WHERE i.job=? AND i.state IN ('held','waiting') AND i.error IS NOT NULL
       GROUP BY i.config,i.state,i.error
       ORDER BY n DESC`,
      id,
    ).map((r) => ({
      batch: r.batch,
      configId: r.config_id,
      state: r.state,
      count: r.n,
      error: parseErrorSafe(r.error),
    }));

    const shared = taskBudget(this, job.taskId);
    const budget = budgetSummary(this, id, batches, observations);
    if (shared?.blocked) budget.blocked = shared.blocked;
    return {
      ...job, ...metrics, ...meta.timing, lastActivity, counts, totals, batches, actionId: action ?? null,
      budget, taskBudget: shared,
      ...(budget.risk && { budgetRisk: budget.risk }),
      single: singleInfo(this.get(SINGLE + " WHERE job=?", id)),
      nativeBatches: this.all(`SELECT * FROM native_batches WHERE job=? ORDER BY created`, id)
        .map(row => ({ ...row, error: parseErrorSafe(row.error) })),
      errorGroups,
      configs: batches.map(b => ({ batch: b.batch, body: b.config, checked: Number(b.checked) })),
    };
  }
}
