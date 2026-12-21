import { statfsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { createTrendReader } from "./trend.js";
import { setBudget } from "./budget.js";

const graceColumn = "grace_days INTEGER NOT NULL DEFAULT 7 CHECK(grace_days BETWEEN 1 AND 365)";

export function initStorage(store) {
  store.exports = new Map();
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS storage_policy(
      id INTEGER PRIMARY KEY CHECK(id=1), strategy TEXT NOT NULL DEFAULT 'full', ${graceColumn}
    );
    INSERT OR IGNORE INTO storage_policy(id) VALUES(1);
    CREATE TABLE IF NOT EXISTS job_storage(
      job TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      strategy TEXT NOT NULL DEFAULT 'full', exported_at INTEGER, cleanup_at INTEGER,
      summary_at INTEGER, metrics TEXT, trend TEXT, ${graceColumn}
    );
    CREATE INDEX IF NOT EXISTS due_cleanup ON job_storage(cleanup_at) WHERE cleanup_at IS NOT NULL;
    -- Existing jobs always retain full results, even after changing the default.
    INSERT OR IGNORE INTO job_storage(job) SELECT id FROM jobs;
    CREATE TRIGGER IF NOT EXISTS invalidate_export AFTER UPDATE OF state ON jobs
      WHEN OLD.state='completed' AND NEW.state!='completed'
      BEGIN
        UPDATE job_storage SET exported_at=NULL,cleanup_at=NULL WHERE job=NEW.id;
      END;
    CREATE TRIGGER IF NOT EXISTS invalidate_edited_export AFTER INSERT ON actions
      WHEN EXISTS(SELECT 1 FROM job_storage WHERE job=NEW.job AND exported_at IS NOT NULL)
      BEGIN
        UPDATE job_storage SET exported_at=NULL,cleanup_at=NULL WHERE job=NEW.job;
      END;
  `);
  for (const table of ["storage_policy", "job_storage"]) {
    if (!store.all(`PRAGMA table_info(${table})`).some((c) => c.name === "grace_days"))
      store.db.exec(`ALTER TABLE ${table} ADD COLUMN ${graceColumn}`);
  }
}

const lastAction = (store, id) =>
  store.get("SELECT id FROM actions WHERE job=? ORDER BY time DESC,id DESC LIMIT 1", id)?.id ?? null;

// Keep a lease for each simultaneous reader, including repeated exports.
export function beginExport(store, id) {
  store.requireDetails(id);
  store.exports.set(id, (store.exports.get(id) ?? 0) + 1);
  return () => {
    const readers = store.exports.get(id) - 1;
    if (readers) store.exports.set(id, readers);
    else store.exports.delete(id);
  };
}

// The first output chunk, in either format, counts as a read. A disconnect
// after that point does not cancel the clock. Repeated reads never extend it.
export function markExportRead(store, id, now = Date.now()) {
  store.run(
    `UPDATE job_storage SET exported_at=?,
      cleanup_at=CASE WHEN strategy='summary' THEN ? + grace_days * 86400000 END
    WHERE job=? AND exported_at IS NULL AND summary_at IS NULL
      AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND state='completed')`,
    now,
    now,
    id,
    id,
  );
}

function blockReason(w, job, counts) {
  const s = w.s,
    id = job.id;
  if (w.fatal) return "存储异常，请先恢复服务";
  if (job.state === "importing") return "正在导入";
  if (s.exports.has(id)) return "正在导出";
  if (counts.running || [...w.active.values()].some((a) => a.job === id)) return "仍有在途请求";
  if (s.get("SELECT 1 FROM single_runs WHERE job=? AND state!='done'", id)) return "单条运行尚未结束";
  if (s.get("SELECT 1 FROM native_batches WHERE job=? AND phase NOT IN ('done','failed') LIMIT 1", id))
    return "原生 Batch 尚未结束";
  // Local request preparation can precede creation of the remote batch.
  if (
    w.batches.active?.size &&
    s.all("SELECT id FROM configs WHERE job=?", id).some((row) => w.batches.active.has(row.id))
  )
    return "正在提交 Batch";
  if (["preflight", "running"].includes(job.state) && (counts.queued || counts.waiting))
    return "请先暂停任务";
  return null;
}

function jobCounts(s, job) {
  if (job.summaryAt != null) return s.jobMetrics(job).counts;
  return Object.fromEntries(
    s.all("SELECT state,count(*) n FROM items WHERE job=? GROUP BY state", job.id).map((r) => [r.state, r.n]),
  );
}
const total = (counts) => Object.values(counts).reduce((sum, n) => sum + n, 0);

export function assertDeletable(w, id, expected = {}) {
  const job = w.s.job(id);
  if (!job) throw Error("任务不存在");
  const counts = jobCounts(w.s, job);
  if (
    (expected.expectedState !== undefined && expected.expectedState !== job.state) ||
    (expected.expectedActionId !== undefined && expected.expectedActionId !== lastAction(w.s, id)) ||
    (expected.expectedTotal !== undefined && expected.expectedTotal !== total(counts)) ||
    (expected.expectedSummaryOnly !== undefined && expected.expectedSummaryOnly !== job.summaryOnly)
  )
    throw Error("任务已变化，请刷新后重新确认");
  const reason = blockReason(w, job, counts);
  if (reason) throw Error(reason);
  return { job, counts };
}

const completed = (job, counts) =>
  job.state === "completed" &&
  !job.summaryOnly &&
  Object.keys(counts).every((k) => k === "succeeded" || k === "skipped");

export function storageActions(w, job, counts = job.counts) {
  const blocked = blockReason(w, job, counts);
  return { canClear: !blocked && completed(job, counts), canDelete: !blocked, blocked };
}

// A manual close may skip requests. Keep it separate from the scheduler's
// drained-job transition and bind approval to every sibling in the preview.
export function markComplete(w, scope, id, { confirmation }) {
  const s = w.s;
  return s.tx(() => {
    const isTask = scope === "tasks";
    const target = isTask ? s.get("SELECT name FROM tasks WHERE id=?", id) : s.job(id);
    if (!target) throw Object.assign(Error("任务不存在"), { status: 404 });
    const members = isTask
      ? s.all("SELECT job FROM task_jobs WHERE task=? ORDER BY job", id).map((row) => s.job(row.job))
      : [target];
    const plan = { name: target.name, jobs: 0, skipped: 0, succeeded: 0, held: 0 };
    const pending = [];
    const signature = createHash("sha256").update(JSON.stringify([scope, id, target.name]));
    for (const job of members) {
      const counts = jobCounts(s, job);
      signature.update(JSON.stringify([job.id, job.state, counts, lastAction(s, job.id)]));
      plan.succeeded += counts.succeeded || 0;
      // Previously completed siblings retain their export and cleanup dates.
      if (job.state === "completed") continue;
      const reason = blockReason(w, job, counts);
      if (reason) throw Error(isTask ? job.name + " · " + reason : reason);
      if (!["paused", "preflight_blocked", "needs_attention", "failed"].includes(job.state))
        throw Error("请先暂停任务");
      s.requireDetails(job.id);
      const skipped = (counts.queued || 0) + (counts.waiting || 0) + (counts.held || 0);
      if (skipped + (counts.succeeded || 0) + (counts.skipped || 0) !== total(counts))
        throw Error("存在无法跳过的请求");
      plan.jobs++;
      plan.skipped += skipped;
      plan.held += counts.held || 0;
      pending.push({ job, counts });
    }
    if (!pending.length) throw Error("任务已完成");
    const token = signature.digest("hex");
    if (confirmation === undefined) return { ...plan, confirmation: token };
    if (confirmation !== token) throw Error("任务已变化，请重新确认");

    const now = w.clock();
    for (const { job, counts } of pending) {
      // Keep attempt history, errors, results and both levels of charges.
      s.run("UPDATE items SET state='skipped',next=0 WHERE job=? AND state IN ('queued','waiting','held')", job.id);
      s.run("DELETE FROM single_runs WHERE job=?", job.id);
      s.run("UPDATE jobs SET state='completed',error=NULL WHERE id=?", job.id);
      // Inserting the action also revokes any outstanding budget exception.
      s.run(
        "INSERT INTO actions(job,time,action,detail) VALUES(?,?,'mark_complete',?)",
        job.id,
        now,
        JSON.stringify({ state: job.state, counts, error: job.error }),
      );
    }
    return { ok: true, ...plan };
  });
}

export function clearDetails(w, id, expected = {}) {
  const s = w.s;
  s.tx(() => {
    const { job, counts } = assertDeletable(w, id, expected);
    if (!completed(job, counts)) throw Error("仅可清除已完成任务的明细");
    const { totals, batchCounts, batchUsage, metrics, lastActivity, models, providers, observations } =
      s.jobMetrics(job);
    const snapshot = { totals, batchCounts, batchUsage, counts, metrics, lastActivity, models, providers };
    const trend = createTrendReader(s)(id);
    // Materialize compact billing observations before deleting attempts. This
    // keeps later price edits possible even for previously unpriced jobs.
    if (!s.get("SELECT 1 FROM budgets WHERE job=?", id)) {
      const codes = new Set(observations.map((r) => r.currency).filter((code) => /^[A-Z]{3}$/.test(code)));
      setBudget(s, id, { currency: codes.size === 1 ? [...codes][0] : "USD" });
    }
    // Never archive provider-specific payloads, prompts, errors or responses.
    for (const c of s.all("SELECT id,body FROM configs WHERE job=?", id)) {
      const config = JSON.parse(c.body);
      const body = JSON.stringify(config, [
        "provider",
        "model",
        "protocol",
        "execution",
        "batchSize",
        "maxOutputTokens",
        "temperature",
        "topP",
        "topK",
        "stream",
        "logprobs",
        "topLogprobs",
        "thinking",
        "enabled",
        "effort",
        "budget",
        "seed",
      ]);
      s.run(
        "UPDATE configs SET body=?,fingerprint=? WHERE id=?",
        body,
        createHash("sha256").update(body).digest("hex"),
        c.id,
      );
    }
    s.run("DELETE FROM actions WHERE job=?", id);
    s.run("DELETE FROM native_batches WHERE job=?", id);
    s.run("DELETE FROM items WHERE job=?", id);
    s.run("UPDATE jobs SET error=NULL WHERE id=?", id);
    s.run(
      "UPDATE job_storage SET summary_at=?,metrics=?,trend=?,cleanup_at=NULL WHERE job=?",
      Date.now(),
      JSON.stringify(snapshot),
      JSON.stringify(trend),
      id,
    );
  });
  s._jobMetaCache.delete(id);
}

function busy(w) {
  const s = w.s;
  return (
    w.fatal ||
    s.exports.size ||
    w.active.size ||
    w.batches.active?.size ||
    s.db.isTransaction ||
    s.get(`SELECT 1 FROM jobs j WHERE j.state IN ('importing','preflight','running')
      OR EXISTS(SELECT 1 FROM items i WHERE i.job=j.id AND i.state='running') LIMIT 1`) ||
    s.get("SELECT 1 FROM single_runs WHERE state!='done' LIMIT 1") ||
    s.get("SELECT 1 FROM native_batches WHERE phase NOT IN ('done','failed') LIMIT 1")
  );
}

// A long export (or a running task elsewhere) must not starve other expired jobs.
export function cleanupDue(w, now = Date.now()) {
  if (w.fatal || w.s.db.isTransaction) return false;
  const due = w.s
    .all(
      `SELECT r.job FROM job_storage r JOIN jobs j ON j.id=r.job
    WHERE r.cleanup_at<=? AND r.strategy='summary' AND j.state='completed'
      AND r.summary_at IS NULL AND r.exported_at IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM native_batches b WHERE b.job=r.job AND b.phase NOT IN ('done','failed'))
    ORDER BY r.cleanup_at LIMIT ?`,
      now,
      w.s.exports.size + 1,
    )
    .find((row) => !w.s.exports.has(row.job));
  if (!due) return false;
  clearDetails(w, due.job);
  return true;
}

export function diskFreeBytes(s) {
  const path = s.db.location();
  if (!path) return null;
  try {
    const { bavail, bsize } = statfsSync(path);
    return bavail * bsize;
  } catch {
    return null;
  }
}

function storageSpace(w) {
  const s = w.s,
    path = s.db.location();
  const page = s.get("PRAGMA page_size").page_size;
  const allocated = s.get("PRAGMA page_count").page_count * page;
  const reusableBytes = s.get("PRAGMA freelist_count").freelist_count * page;
  const fs = path && statfsSync(path);
  const freeBytes = fs ? fs.bavail * fs.bsize : null;
  const diskBytes = fs ? fs.blocks * fs.bsize : null;
  const databaseBytes = path ? statSync(path).size : allocated;
  const walBytes = path ? (statSync(path + "-wal", { throwIfNoEntry: false })?.size ?? 0) : 0;
  const compactReason = !path
    ? "内存数据库无需压缩"
    : busy(w)
      ? "请等待任务和导出结束"
      : !reusableBytes && !walBytes
        ? "暂无可回收空间"
        : freeBytes < 2 * allocated
          ? "压缩所需磁盘空间不足"
          : null;
  return {
    databaseBytes,
    walBytes,
    reusableBytes,
    freeBytes,
    diskBytes,
    compactReason,
    compactable: compactReason === null,
  };
}

// octet_length reads the SQLite record header without materializing large
// payloads. Estimate logical row sizes only on an explicit storage view.
function sizeOf(s, id) {
  return s.get(
    `SELECT
    coalesce((SELECT sum(octet_length(input)+coalesce(octet_length(result),0)+coalesce(octet_length(error),0)
      +octet_length(query_id)+96) FROM items WHERE job=?),0) +
    coalesce((SELECT sum(coalesce(octet_length(a.usage),0)+coalesce(octet_length(a.error),0)
      +coalesce(octet_length(a.partial),0)+96) FROM items i JOIN attempts a ON i.id=a.item WHERE i.job=?),0) +
    coalesce((SELECT sum(octet_length(body)+128) FROM configs WHERE job=?),0) +
    coalesce((SELECT sum(coalesce(octet_length(detail),0)+48) FROM actions WHERE job=?),0) +
    coalesce((SELECT sum(octet_length(n.outcome)) FROM native_batches b JOIN native_items n ON n.batch=b.id
      WHERE b.job=? AND b.phase='pending'),0) +
    coalesce((SELECT octet_length(metrics)+octet_length(trend) FROM job_storage WHERE job=?),0)
    AS bytes`,
    id,
    id,
    id,
    id,
    id,
    id,
  ).bytes;
}

export function storageSummary(w) {
  const s = w.s;
  const jobs = s.jobs().map((job) => {
    const { id, name, state, created, summaryOnly, summaryAt, strategy, graceDays, exportedAt, cleanupAt } =
      job;
    const counts = jobCounts(s, job);
    const configs = s.all(
      `SELECT DISTINCT json_extract(body,'$.model') model,
      json_extract(body,'$.provider') provider FROM configs WHERE job=?`,
      id,
    );
    const models = [...new Set(configs.map((c) => c.model))];
    const providers = [...new Set(configs.map((c) => c.provider))];
    return {
      id,
      name,
      state,
      created,
      taskName: job.taskName ?? null,
      taskId: job.taskId ?? null,
      models,
      providers,
      counts,
      total: total(counts),
      bytes: sizeOf(s, id),
      actionId: lastAction(s, id),
      summaryOnly,
      summaryAt,
      strategy,
      graceDays,
      exportedAt,
      cleanupAt,
      ...storageActions(w, job, counts),
    };
  });
  const policy = s.get("SELECT strategy,grace_days AS graceDays FROM storage_policy");
  return { ...policy, ...storageSpace(w), jobs };
}

export function registerStorage(route, w) {
  const s = w.s;
  route("GET", "/storage", () => storageSummary(w));
  route("POST", "/storage/policy", (_, { strategy, graceDays }) => {
    if (!["full", "summary"].includes(strategy)) throw Error("请选择存储策略");
    if (graceDays !== undefined && (!Number.isInteger(graceDays) || graceDays < 1 || graceDays > 365))
      throw Error("保留天数须为 1 至 365 的整数");
    s.run(
      "UPDATE storage_policy SET strategy=?,grace_days=coalesce(?,grace_days)",
      strategy,
      graceDays ?? null,
    );
    return storageSummary(w);
  });
  route("POST", "/storage/:id/clear", ({ id }, expected) => {
    clearDetails(w, id, expected);
    return storageSummary(w);
  });
  route("POST", "/storage/:id/keep", ({ id }) => {
    const result = s.run(
      "UPDATE job_storage SET strategy='full',cleanup_at=NULL WHERE job=? AND summary_at IS NULL",
      id,
    );
    if (!result.changes) throw Error("任务不存在或明细已清除");
    return storageSummary(w);
  });
  route("POST", "/storage/:id/delete", ({ id }, expected) => {
    assertDeletable(w, id, expected);
    w.deleteJob(id);
    return storageSummary(w);
  });
  route("POST", "/storage/compact", () => {
    const { compactReason, reusableBytes } = storageSpace(w);
    if (compactReason) throw Error(compactReason);
    const checkpoint = () => {
      if (s.get("PRAGMA wal_checkpoint(TRUNCATE)").busy) throw Error("数据库正在使用，请稍后重试");
    };
    checkpoint();
    if (reusableBytes) {
      s.db.exec("VACUUM");
      checkpoint();
    }
    return storageSummary(w);
  });
  if (s.db.location()) {
    // Catch up on deadlines missed while stopped. Yield between archived jobs.
    function sweep() {
      if (!s.db.isOpen) return;
      let more = false;
      try {
        more = cleanupDue(w);
      } catch (error) {
        if (error.code?.startsWith("ERR_SQLITE")) w.storageFault(error);
      }
      setTimeout(sweep, more ? 0 : 60_000).unref();
    }
    setImmediate(sweep).unref();
  }
}
