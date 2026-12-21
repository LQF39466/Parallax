import { createHash, randomUUID } from "node:crypto";
import { assertBudget, modelKey, preserveCharges, readBudget, setBudget } from "./budget.js";
import { providerPrices } from "./catalog.js";
import { endpoint, keyVariable } from "./endpoints.js";
import { canonical, validateConfig, validateQuery } from "./policy.js";

const hash = (value) => createHash("sha256").update(value).digest("hex");

function selection(s, job, body) {
  const { ids, batch, state } = body;
  if (ids !== undefined) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000 ||
        !ids.every((id) => Number.isSafeInteger(id) && id > 0) ||
        new Set(ids).size !== ids.length || state !== undefined || batch !== undefined)
      throw Error("请选择 1–1,000 条不重复的请求");
  } else if (state !== "held" || (batch !== undefined && (typeof batch !== "string" || !batch))) {
    throw Error("请选择待处理的 Batch 请求");
  }
  const rows = s.all(
    `SELECT i.id,i.config,CASE WHEN json_valid(i.error) THEN json_extract(i.error,'$.kind') END kind
     FROM configs c JOIN items i ON i.config=c.id
     WHERE c.job=? AND i.job=? AND i.state='held' AND json_extract(c.body,'$.execution')='batch'
     ${ids ? "AND i.id IN (SELECT value FROM json_each(?))" : batch ? "AND c.batch=?" : ""}
     ORDER BY i.id`,
    job, job, ...(ids ? [JSON.stringify(ids)] : batch ? [batch] : []),
  );
  if (!rows.length || (ids && ids.length !== rows.length))
    throw Error("只能实时重试待处理的 Batch 请求，请刷新后重新选择");
  return rows;
}

function retryConfigs(s, rows, { config, maxOutputTokens }) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.config)) {
      const { batch, body } = s.get("SELECT batch,body FROM configs WHERE id=?", row.config);
      const original = JSON.parse(body);
      const next = { ...(config ?? original), execution: "online" };
      if (next.provider !== original.provider || next.model !== original.model)
        throw Error("实时重试须保留原平台和模型");
      // Some gateways pick different protocols by default for Batch and online.
      if (!next.protocol && endpoint(next).protocol !== endpoint(original).protocol)
        next.protocol = endpoint(original).protocol;
      delete next.batchSize;
      if (maxOutputTokens !== undefined) next.maxOutputTokens = maxOutputTokens;
      groups.set(row.config, { source: row.config, batch, original, next: validateConfig(next), ids: [] });
    }
    groups.get(row.config).ids.push(row.id);
  }
  const all = [...groups.values()];
  if (all.some((g) => modelKey(g.next) !== modelKey(all[0].next)))
    throw Error("所选请求包含多个模型，请按批次重试");
  return all;
}

// Match the Job's ledger. Never infer a discount or use Batch rates for online calls.
function quote(s, job, groups) {
  const budget = readBudget(s, job);
  const { original, next } = groups[0];
  const saved = (c) => s.get("SELECT * FROM budget_rates WHERE job=? AND model=?", job, modelKey(c));
  const batch = saved(original);
  const online = saved(next);
  const [live] = online?.source ? [] : providerPrices(groups.map((g) => g.next));
  const [native] = batch ? [] : providerPrices(groups.map((g) => g.original));
  const currency = budget?.currency ?? live?.currency ?? native?.currency;
  // Only add the live rate to an existing ledger. A later catalog refresh
  // must not change the amount already booked for native attempts.
  const rates = [live, !budget && native].filter((r) => r && r.currency === currency);
  if (rates.length && budget?.task && s.get(
    `SELECT 1 FROM budget_risks r JOIN task_jobs m ON m.job=r.job
     WHERE m.task=? AND r.job<>? AND r.approved=1 LIMIT 1`, budget.task, job,
  )) throw Error("共享预算有单次授权正在执行，请等待该请求完成");
  const price = (r) => r && ({
    currency: r.currency ?? currency, input: r.input, output: r.output,
    cacheRead: r.cacheRead ?? null, cacheWrite: r.cacheWrite ?? null,
  });
  return {
    currency, rates,
    batch: price(batch ?? native) ?? null,
    online: price(rates.includes(live) ? { ...online, ...live } : online) ?? null,
    limited: budget?.ceiling != null || budget?.taskLimit != null,
  };
}

function enqueue(s, job, groups, scoped, time) {
  for (const { batch, next, ids } of groups) {
    const id = randomUUID();
    const config = canonical(next);
    const name = batch + " · 实时 #" + id.slice(0, 6);
    s.run("INSERT INTO configs(id,job,batch,fingerprint,body) VALUES(?,?,?,?,?)",
      id, job, name, hash(config), config);
    if (scoped) s.run("INSERT INTO online_retries(job,config) VALUES(?,?)", job, id);
    const selected = JSON.stringify(ids);
    // Batch attempts already contain the full error. Only a local rejection
    // can lack an attempt, so avoid duplicating error payloads for every row.
    s.run(`INSERT INTO actions(item,job,time,action,detail)
      SELECT id,job,?,'retry_online',
        CASE WHEN attempts=0 AND error IS NOT NULL
          THEN json_object('batch',?,'target',?,'error',error)
          ELSE ? END
      FROM items WHERE id IN (SELECT value FROM json_each(?))`,
      time, batch, name, JSON.stringify({ batch, target: name }), selected);
    s.run(`UPDATE items SET config=?,state='queued',attempts=0,interruptions=0,free_failures=0,next=0,error=NULL
      WHERE id IN (SELECT value FROM json_each(?))`, id, selected);
  }
  if (scoped) {
    s.run("DELETE FROM single_runs WHERE job=?", job);
    s.run("UPDATE jobs SET state='running',error=NULL WHERE id=?", job);
  }
}

const fields = new Set(["ids", "state", "batch", "expectedCount", "expectedJobState", "expectedActionId",
  "confirmation", "maxOutputTokens", "config", "prompt"]);

// Both calls rebuild the plan. A changed selection, mode, price or edit requires a new review.
export function retryOnline(scheduler, id, body) {
  const s = scheduler.s;
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((k) => !fields.has(k)))
    throw Error("无效的实时重试参数");
  if (scheduler.stopped || scheduler.fatal) throw Error("调度已停止");
  return s.tx(() => {
    s.requireDetails(id);
    const job = s.job(id);
    if (!job || job.state === "importing") throw Error("任务不存在或尚未导入完成");
    if (s.get("SELECT 1 FROM native_batches WHERE job=? AND phase='uncertain'", id))
      throw Error("请先核对 Batch 提交状态，避免重复计费");
    if (s.get("SELECT 1 FROM single_runs WHERE job=? AND state!='done'", id))
      throw Error("请等待单条运行结束");
    if (s.get("SELECT 1 FROM budget_risks WHERE job=? AND approved=1", id))
      throw Error("请先等待已授权的请求完成");
    assertBudget(s, id);
    const rows = selection(s, id, body);
    scheduler.checkScope(job, rows.length, body);
    const groups = retryConfigs(s, rows, body);
    const { provider, model } = groups[0].next;
    let input;
    if (body.prompt !== undefined) {
      if (body.ids?.length !== 1) throw Error("仅可修改单条请求的输入");
      const q = JSON.parse(s.get("SELECT input FROM items WHERE id=?", rows[0].id).input);
      delete q.messages;
      input = JSON.stringify(validateQuery({ ...q, prompt: body.prompt }));
    }
    const scoped = !["running", "preflight"].includes(job.state);
    const { rates, currency, ...prices } = quote(s, id, groups);
    const plan = {
      provider, model, count: rows.length, ...prices,
      uncertain: rows.filter((row) => row.kind === "uncertain").length,
      paused: scoped && !!s.get("SELECT 1 FROM items WHERE job=? AND state IN ('queued','waiting') LIMIT 1", id),
    };
    const last = s.get("SELECT id FROM actions WHERE job=? ORDER BY time DESC,id DESC LIMIT 1", id);
    const confirmation = hash(JSON.stringify([id, job.state, last?.id, plan, input, groups]));
    if (body.confirmation === undefined) return { ...plan, confirmation };
    if (body.confirmation !== confirmation) throw Error("请求或价格已变化，请重新确认");
    if (rows.some((r) => r.kind === "auth") && !scheduler.reloadCredentials(provider))
      throw Error(keyVariable(provider) + " 未配置，请先配置密钥");
    if (rates.length) setBudget(s, id, { currency }, rates);
    assertBudget(s, id);
    preserveCharges(s, rows);
    if (input) s.run("UPDATE items SET input=? WHERE id=?", input, rows[0].id);
    enqueue(s, id, groups, scoped, scheduler.clock());
    return { ok: true, count: rows.length };
  });
}
