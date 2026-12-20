import { createHash, randomUUID } from "node:crypto";
import { modelKey, pauseTask, readBudget, unitCost, jobBudgetBlock } from "./budget.js";

// Never persist prompts or the uploaded batch envelope in a confirmation.
// Bind the grant to exactly the items, order and settings the operator saw.
function signature(c, items) {
  const hash = createHash("sha256").update(c.fingerprint);
  for (const row of items) hash.update(String(row.id)).update(":").update(row.input).update("\n");
  return hash.digest("hex");
}

function limits(b) {
  const result = [];
  if (b.ceiling != null) result.push({ scope: "job", limit: b.ceiling, spent: b.reported + b.estimated });
  if (b.task) result.push({ scope: "task", limit: b.taskLimit, spent: b.taskReported + b.taskEstimated });
  return result.sort((a, b) => a.limit - a.spent - (b.limit - b.spent));
}

const exceeds = (cap, next) => next == null || cap.spent + next > cap.limit * (1 + 1e-11);

// Cold start only. A rough text size and the requested output ceiling are a
// screening estimate, never recorded as a charge. Media has no flat text rate.
function initialEstimate(config, items, rate) {
  if (!rate) return null;
  if (config.execution === "batch" && rate.output && config.maxOutputTokens == null) return null;
  let input = 0;
  for (const item of items) {
    const q = JSON.parse(item.input);
    const messages = q.messages ?? [{ content: q.prompt }];
    for (const m of messages) {
      if (typeof m.content !== "string") return null;
      input += 4 + Math.ceil(Buffer.byteLength(m.content) / 3);
    }
  }
  return (input * rate.input + items.length * (config.maxOutputTokens ?? 0) * rate.output) / 1e6;
}

// Price only active configurations. A single cold probe may establish the
// first receipt. Do not issue a burst of probes against the same shared cap.
function reserved(s, b, flights, current, average) {
  let task = 0,
    own = 0,
    count = 0;
  for (const [job, configs] of flights.counts(b.job, b.task)) {
    for (const [id, n] of configs) {
      if (!n) continue;
      count += n;
      if (average == null) return null;
      let price = average;
      if (id !== current) {
        const row = s.get("SELECT body FROM configs WHERE id=?", id);
        if (!row) return null;
        price = unitCost(s, job, modelKey(JSON.parse(row.body)), b.currency).average;
      }
      if (price == null) return null;
      task += price * n;
      if (job === b.job) own += price * n;
    }
  }
  return { task, job: own, count };
}

// Batch encoding can be expensive. When held for settlement, wait for the
// in-flight count to change before rebuilding a large payload.
const deferred = new WeakMap();
function countOpen(flights, b) {
  let n = 0;
  for (const [, configs] of flights.counts(b.job, b.task)) for (const count of configs.values()) n += count;
  return n;
}
export function canPrepareBatch(s, job, c, flights) {
  const b = readBudget(s, job);
  if (!b || (!b.task && b.ceiling == null)) return true;
  if (b.risk && (!b.approved || b.riskConfig !== c.id)) return false;
  const wait = deferred.get(flights);
  if (wait?.has(c.id)) {
    if (wait.get(c.id) === waitKey(flights, b)) return false;
    wait.delete(c.id);
  }
  return true;
}

function waitKey(flights, b) {
  return [
    countOpen(flights, b),
    b.ceiling,
    b.taskLimit,
    b.reported,
    b.estimated,
    b.taskReported,
    b.taskEstimated,
  ].join("/");
}

function pause(s, b, c, items, next, caps, rate) {
  const { provider, model, maxOutputTokens, execution = "online" } = JSON.parse(c.body);
  const [cap, another] = caps;
  const reason =
    next == null
      ? "分片费用未知，请核对预算"
      : cap.scope === "task"
        ? "预计超出共享预算"
        : "预计超出模型预算";
  const risk = {
    ...cap,
    another,
    currency: b.currency,
    provider,
    model,
    execution,
    batchId: c.batch,
    ...(next == null && rate && { missing: !maxOutputTokens ? "output" : "media" }),
    ...(b.task && { taskId: b.task }),
    count: items.length,
    itemId: execution === "online" ? items[0].id : null,
    next,
    inFlight: 0,
    reason,
    token: randomUUID(),
  };
  s.tx(() => {
    if (caps.some((x) => x.scope === "task")) pauseTask(s, b.task);
    s.run("UPDATE jobs SET state='paused' WHERE id=?", b.job);
    s.run("DELETE FROM single_runs WHERE job=? AND state='pending'", b.job);
    s.run("DELETE FROM auto_runs WHERE job=?", b.job);
    s.run(
      "INSERT OR REPLACE INTO budget_risks(job,config,signature,body) VALUES(?,?,?,?)",
      b.job,
      c.id,
      signature(c, items),
      JSON.stringify(risk),
    );
  });
  return false;
}

export function canDispatch(s, job, c, items, flights, phase = "online") {
  const b = readBudget(s, job);
  if (!b || (!b.task && b.ceiling == null)) return true;
  if (b.risk && (!b.approved || b.riskConfig !== c.id)) return false;
  const config = JSON.parse(c.body);
  const { average, rate } = unitCost(s, job, modelKey(config), b.currency);
  const open = reserved(s, b, flights, c.id, average);
  const caps = limits(b);
  const next = !open ? null : average == null ? initialEstimate(config, items, rate) : average * items.length;
  if (!open || (open.count && (next == null || caps.some((cap) => exceeds(cap, open[cap.scope] + next))))) {
    if (phase !== "online") {
      let wait = deferred.get(flights);
      if (!wait) deferred.set(flights, (wait = new Map()));
      if (wait.size >= 128) wait.delete(wait.keys().next().value);
      wait.set(c.id, waitKey(flights, b));
    }
    return false;
  }
  // Online can establish a receipt with a single sample. A native shard
  // without an available estimate must be explicitly authorized as a whole.
  const risks = next == null && phase === "online" ? [] : caps.filter((cap) => exceeds(cap, next));
  if (b.approved) {
    const old = JSON.parse(b.risk);
    if (
      b.signature === signature(c, items) &&
      old.next === next &&
      old.spent === caps[0].spent &&
      old.scope === caps[0].scope &&
      old.limit === caps[0].limit
    ) {
      if (phase !== "batch")
        s.tx(() => {
          s.run("DELETE FROM budget_risks WHERE job=?", job);
          s.run("UPDATE jobs SET state='paused' WHERE id=?", job);
        });
      return true;
    }
    // Inputs or the amount changed after approval. Never transfer the grant.
    if (!risks.length) {
      s.tx(() => {
        s.run("DELETE FROM budget_risks WHERE job=?", job);
        s.run("UPDATE jobs SET state='paused' WHERE id=?", job);
      });
      return false;
    }
  }
  if (!risks.length) return true;
  return pause(s, b, c, items, next, risks, rate);
}

export function allowOnce(s, job, token) {
  s.requireDetails(job);
  return s.tx(() => {
    const b = readBudget(s, job);
    const risk = b?.risk && JSON.parse(b.risk);
    if (
      !risk ||
      b.approved ||
      token !== risk.token ||
      !s.get("SELECT 1 FROM jobs WHERE id=? AND state='paused'", job)
    )
      throw Error("预算或请求已变化，请重新核对");
    const cap = limits(b)[0];
    if (cap.scope !== risk.scope || cap.spent !== risk.spent || cap.limit !== risk.limit)
      throw Error("剩余额度已变化，请重新核对预算");
    s.run("UPDATE budget_risks SET approved=1 WHERE job=?", job);
    const blocked = jobBudgetBlock(s, job);
    if (blocked) throw Error(blocked);
    if (s.get("SELECT 1 FROM native_batches WHERE job=? AND phase='uncertain'", job))
      throw Error("请先核对 Batch 提交状态");
    s.run("UPDATE jobs SET state='running',error=NULL WHERE id=?", job);
    s.run(
      "INSERT INTO actions(job,time,action,detail) VALUES(?,?,'budget_allow_once',?)",
      job,
      Date.now(),
      JSON.stringify({ count: risk.count, estimated: risk.next, limit: cap.limit }),
    );
    return { ok: true, count: risk.count };
  });
}
