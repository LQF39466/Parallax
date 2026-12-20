import { controlKey } from "./concurrency.js";
import { jobBudgetBlock } from "./budget.js";

// A single run grants one dispatch to a specific queued item. The job itself
// stays paused until the result and its charges have been committed together.
export function scheduleSingle(store, job, itemId = null) {
  if (itemId === null) {
    const first = store.get(
      `SELECT i.id FROM items i JOIN configs c ON c.id=i.config
      WHERE i.job=? AND i.state='queued' AND json_extract(c.body,'$.execution') IS NOT 'batch'
      ORDER BY i.id LIMIT 1`,
      job,
    );
    if (!first) return; // A native-only job needs explicit full-run confirmation.
    itemId = first.id;
  } else {
    const row = store.get(
      `SELECT i.state, c.body, j.state AS jobState
      FROM items i JOIN configs c ON c.id=i.config JOIN jobs j ON j.id=i.job
      WHERE i.job=? AND i.id=?`,
      job,
      itemId,
    );
    if (!row || row.jobState !== "paused" || row.state !== "queued")
      throw Error("单条运行仅适用于已暂停任务中的排队请求");
    if (JSON.parse(row.body).execution === "batch") throw Error("原生 Batch 仅支持整片提交");
    if (
      store.get("SELECT 1 FROM items WHERE job=? AND state='running' LIMIT 1", job) ||
      store.get("SELECT 1 FROM single_runs WHERE job=? AND state!='done'", job) ||
      store.get("SELECT 1 FROM native_batches WHERE job=? AND phase='uncertain'", job)
    )
      throw Error("请等待在途请求结束并核对远端提交状态");
  }
  store.run(
    `INSERT INTO single_runs(job,item,state) VALUES(?,?,'pending')
    ON CONFLICT(job) DO UPDATE SET item=excluded.item,state='pending'`,
    job,
    itemId,
  );
}

export function dispatchSingles(scheduler) {
  const { s, active, globalMax } = scheduler;
  for (const { job, item } of s.all("SELECT job,item FROM single_runs WHERE state='pending'")) {
    if (active.size >= globalMax) break;
    const c = s.get(
      `SELECT c.*,m.task FROM configs c JOIN items i ON i.config=c.id
      JOIN jobs j ON j.id=i.job JOIN single_runs r ON r.job=i.job AND r.item=i.id
      LEFT JOIN task_jobs m ON m.job=i.job
      WHERE i.id=? AND r.state='pending' AND j.state='paused' AND i.state='queued'`,
      item,
    );
    const config = c && JSON.parse(c.body);
    if (!c || config.execution === "batch" || jobBudgetBlock(s, job)) {
      s.run("DELETE FROM single_runs WHERE job=?", job);
      continue;
    }
    const scope = controlKey(config);
    const control = scheduler.control(scope);
    const now = scheduler.clock();
    if (control.cooldown > now || control.next > now || scheduler.inFlight(scope) >= control.cap) continue;
    if (scheduler.dispatch(s.get("SELECT * FROM items WHERE id=?", item), c, config, "single"))
      control.next = now + control.interval;
  }
}

// Called inside the attempt transaction after accounting. Consume the grant
// even on failure so retrying a sample can never start a full run.
export function finishSingle(scheduler, item, result) {
  const { s } = scheduler;
  const { job } = item;
  const auto = s.run("DELETE FROM auto_runs WHERE job=?", job).changes;
  s.run("UPDATE single_runs SET state='done' WHERE job=? AND item=?", job, item.id);
  if (!result) return;
  if (!s.get("SELECT 1 FROM items WHERE job=? AND state NOT IN ('succeeded','skipped') LIMIT 1", job)) {
    s.run("UPDATE jobs SET state='completed',error=NULL WHERE id=?", job);
    return;
  }
  if (
    !auto ||
    scheduler.stopped ||
    result.contentFiltered ||
    typeof result.partial !== "string" ||
    !result.partial.trim() ||
    (result.finishReason !== undefined && result.finishReason !== "stop") ||
    jobBudgetBlock(s, job) ||
    // Appending rows or editing another config changes the authorized scope.
    s.get("SELECT 1 FROM actions WHERE job=? LIMIT 1", job)
  )
    return;
  s.run("DELETE FROM single_runs WHERE job=?", job);
  s.run(
    `UPDATE jobs SET state=CASE WHEN EXISTS(SELECT 1 FROM configs WHERE job=? AND checked=0)
    THEN 'preflight' ELSE 'running' END,error=NULL WHERE id=? AND state='paused'`,
    job,
    job,
  );
}
