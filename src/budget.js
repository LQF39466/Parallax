import { isTokenCount, normalizeUsage } from "./usage.js";

// Keep estimates separate from provider receipts. One observation bucket per
// (job, model, execution mode, reported currency), never a copy of the responses.
export function initBudgets(store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS budgets (
      job TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      currency TEXT NOT NULL, ceiling REAL,
      reported REAL NOT NULL DEFAULT 0, estimated REAL NOT NULL DEFAULT 0,
      unknown INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS budget_rates (
      job TEXT NOT NULL REFERENCES budgets(job) ON DELETE CASCADE,
      model TEXT NOT NULL, input REAL NOT NULL, output REAL NOT NULL,
      cacheRead REAL, cacheWrite REAL, source TEXT, updatedAt INTEGER,
      PRIMARY KEY(job,model)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS budget_risks (
      job TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      config TEXT NOT NULL, signature TEXT NOT NULL, body TEXT NOT NULL,
      approved INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS budget_risk_task ON budget_risks(json_extract(body,'$.taskId'));
    -- A changed request, retry, or manual pause always cancels a pending exception.
    CREATE TRIGGER IF NOT EXISTS revoke_budget_exception AFTER INSERT ON actions
    WHEN NEW.action != 'budget_allow_once' AND EXISTS(SELECT 1 FROM budget_risks WHERE job=NEW.job)
    BEGIN
      UPDATE jobs SET state='paused' WHERE id=NEW.job AND state IN ('running','preflight');
      DELETE FROM budget_risks WHERE job=NEW.job;
    END;
    CREATE TABLE IF NOT EXISTS budget_usage (
      job TEXT NOT NULL REFERENCES budgets(job) ON DELETE CASCADE,
      model TEXT NOT NULL, currency TEXT NOT NULL,
      samples INTEGER NOT NULL, amount REAL NOT NULL,
      inp INTEGER NOT NULL, outp INTEGER NOT NULL, missing INTEGER NOT NULL,
      cacheRead INTEGER, cacheWrite INTEGER,
      PRIMARY KEY(job,model,currency)
    ) WITHOUT ROWID;
    -- The shared cap stays O(1) on the dispatch path, even with many models.
    CREATE TABLE IF NOT EXISTS task_budgets (
      task TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      currency TEXT NOT NULL, ceiling REAL NOT NULL,
      reported REAL NOT NULL, estimated REAL NOT NULL, unknown INTEGER NOT NULL
    );
    -- Child deletion must not make already spent funds available again.
    -- Retain only amounts, never a deleted Job's identity or samples.
    CREATE TABLE IF NOT EXISTS removed_charges (
      task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, currency TEXT NOT NULL,
      reported REAL NOT NULL, estimated REAL NOT NULL, unknown INTEGER NOT NULL,
      PRIMARY KEY(task,currency)
    ) WITHOUT ROWID;
  `);
  if (!store.all("PRAGMA table_info(budget_rates)").some((c) => c.name === "source")) {
    store.tx(() =>
      store.db.exec(`
      ALTER TABLE budget_rates ADD COLUMN source TEXT;
      ALTER TABLE budget_rates ADD COLUMN updatedAt INTEGER;
    `),
    );
  }
  if (!store.all("PRAGMA table_info(budget_usage)").some((c) => c.name === "cacheRead")) {
    store.tx(() => {
      store.db.exec(`
        ALTER TABLE budget_rates ADD COLUMN cacheRead REAL;
        ALTER TABLE budget_rates ADD COLUMN cacheWrite REAL;
        ALTER TABLE budget_usage ADD COLUMN cacheRead INTEGER;
        ALTER TABLE budget_usage ADD COLUMN cacheWrite INTEGER;
      `);
      // The old ledger may pin a model that was subsequently replaced. Only
      // refresh buckets whose identity and attempt count can be recovered.
      for (const { job } of store.all("SELECT job FROM budgets")) {
        for (const r of collectHistory(store, job).rows.values()) {
          store.run(
            `UPDATE budget_usage SET inp=?,outp=?,missing=?,cacheRead=?,cacheWrite=?
            WHERE job=? AND model=? AND currency=? AND samples=?`,
            r.inp,
            r.outp,
            r.missing,
            r.cacheRead,
            r.cacheWrite,
            job,
            r.model,
            r.currency,
            r.samples,
          );
        }
        reprice(store, job);
      }
    });
  }
}

export const modelKey = ({ provider, model, execution = "online" }) =>
  JSON.stringify([provider, model, execution]);
const validRate = (n) => Number.isFinite(n) && n >= 0;
export const readBudget = (s, job) =>
  s.get(
    `SELECT b.*,t.task,t.ceiling taskLimit,t.reported taskReported,t.estimated taskEstimated,t.unknown taskUnknown,
    r.approved, r.body risk, r.signature, r.config riskConfig
    FROM budgets b LEFT JOIN task_jobs m ON m.job=b.job LEFT JOIN task_budgets t ON t.task=m.task
    LEFT JOIN budget_risks r ON r.job=b.job
    WHERE b.job=?`,
    job,
  );

function validate(spec) {
  if (
    !spec ||
    typeof spec !== "object" ||
    Array.isArray(spec) ||
    Object.keys(spec).some((k) => !["currency", "limit", "prices"].includes(k))
  )
    throw Error("预算仅支持 currency、limit 和 prices");
  const { currency = "USD", limit = null, prices = [] } = spec;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) throw Error("预算币种须为三位大写字母");
  if (limit !== null && !(Number.isFinite(limit) && limit > 0)) throw Error("预算上限须为正数");
  if (!Array.isArray(prices) || prices.length > 1000) throw Error("价格表最多 1,000 行");
  const keys = new Set();
  for (const row of prices) {
    if (
      !row ||
      typeof row.provider !== "string" ||
      !row.provider.trim() ||
      typeof row.model !== "string" ||
      !row.model.trim() ||
      ![undefined, "online", "batch"].includes(row.execution) ||
      (row.input !== undefined && !validRate(row.input)) ||
      (row.output !== undefined && !validRate(row.output)) ||
      (row.cacheRead !== undefined && !validRate(row.cacheRead)) ||
      (row.cacheWrite !== undefined && !validRate(row.cacheWrite)) ||
      Object.keys(row).some(
        (k) => !["provider", "model", "execution", "input", "output", "cacheRead", "cacheWrite"].includes(k),
      )
    )
      throw Error("请核对价格表中的平台、模型、执行方式及输入和输出单价");
    const key = modelKey(row);
    if (keys.has(key)) throw Error("价格表中有重复的模型和执行方式");
    keys.add(key);
  }
  return { currency, limit, prices };
}

const kinds = ["input", "cacheRead", "cacheWrite", "output"];
const unitRate = (rate, kind) => rate?.[kind] ?? rate?.input ?? null;
function tokens(row) {
  if (row.samples === row.missing) return {};
  return {
    input: row.inp - (row.cacheRead ?? 0) - (row.cacheWrite ?? 0),
    cacheRead: row.cacheRead,
    cacheWrite: row.cacheWrite,
    output: row.outp,
  };
}

function price(row, currency, rate) {
  if (row.currency === currency) return { reported: row.amount, estimated: 0, unknown: 0 };
  if (!rate) return { reported: 0, estimated: 0, unknown: row.samples };
  const parts = tokens(row);
  const estimated = kinds.reduce((sum, k) => sum + (parts[k] ?? 0) * unitRate(rate, k), 0) / 1_000_000;
  return { reported: 0, estimated, unknown: row.missing };
}

// Same observation buckets and receipt precedence as the full-run projection.
export function unitCost(s, job, key, currency) {
  const rate = s.get("SELECT * FROM budget_rates WHERE job=? AND model=?", job, key);
  let amount = 0,
    samples = 0;
  for (const row of s.all("SELECT * FROM budget_usage WHERE job=? AND model=?", job, key)) {
    const bill = price(row, currency, rate);
    amount += bill.reported + bill.estimated;
    samples += row.samples - bill.unknown;
  }
  return { rate, average: samples ? amount / samples : null };
}

function reached(b) {
  // Allow for accumulated round-off at an exact decimal threshold.
  return b.ceiling != null && b.reported + b.estimated >= b.ceiling * (1 - 1e-11);
}

export function budgetBlockReason(b) {
  if (b?.ceiling != null) {
    if (reached(b)) return "已达到预算上限";
    if (b.unknown) return "部分费用无法核算，请核对币种、价格表和用量";
  }
  return b?.risk && !b.approved ? JSON.parse(b.risk).reason : null;
}

function sharedBlock(b) {
  if (reached(b)) return "已达到共享预算上限";
  if (b.unknown) return "共享预算中有费用无法核算，请核对各模型的价格和用量";
  return null;
}

function sharedBlockForJob(b) {
  if (!b?.task) return null;
  return sharedBlock({
    ceiling: b.taskLimit,
    reported: b.taskReported,
    estimated: b.taskEstimated,
    unknown: b.taskUnknown,
  });
}

export function jobBudgetBlock(s, job) {
  const b = readBudget(s, job);
  return sharedBlockForJob(b) || budgetBlockReason(b);
}

export function assertBudget(s, job) {
  const message = jobBudgetBlock(s, job);
  if (message) throw Error(message);
}

// Also called by the scheduler before each round, covering retries, append and
// recovery. Let jobs with only in-flight work settle into their terminal state.
export function pauseForBudget(s, job) {
  if (
    !jobBudgetBlock(s, job) ||
    !s.get("SELECT 1 FROM items WHERE job=? AND state IN ('queued','waiting') LIMIT 1", job)
  )
    return false;
  s.run("UPDATE jobs SET state='paused' WHERE id=? AND state IN ('running','preflight')", job);
  return true;
}

// Revoke pending work and the one-use continuation grant immediately. Editing
// a cap before the next scheduler tick must never silently restart a model.
export function pauseTask(s, task) {
  s.run("UPDATE budget_risks SET approved=0 WHERE approved=1 AND job IN (SELECT job FROM task_jobs WHERE task=?)", task);
  s.run("DELETE FROM auto_runs WHERE job IN (SELECT job FROM task_jobs WHERE task=?)", task);
  s.run(
    "DELETE FROM single_runs WHERE state='pending' AND job IN (SELECT job FROM task_jobs WHERE task=?)",
    task,
  );
  s.run(
    `UPDATE jobs SET state='paused' WHERE id IN (SELECT job FROM task_jobs WHERE task=?)
    AND state IN ('running','preflight') AND EXISTS(
      SELECT 1 FROM items WHERE job=jobs.id AND state IN ('queued','waiting')
    )`,
    task,
  );
}

function resetRisk(s, job, task) {
  const affected = task ? "job IN (SELECT job FROM task_jobs WHERE task=?)" : "job=?";
  s.run(
    `UPDATE jobs SET state='paused' WHERE state IN ('running','preflight') AND
    id IN (SELECT job FROM budget_risks WHERE approved=1 AND ${affected})`,
    task || job,
  );
  s.run(`DELETE FROM budget_risks WHERE ${affected}`, task || job);
}

const sharedRows = `SELECT b.*,coalesce(r.reported+r.estimated,0) removedSpent,
  coalesce(r.unknown,0) removedUnknown FROM task_budgets b
  LEFT JOIN removed_charges r ON r.task=b.task AND r.currency=b.currency`;

function sharedSummary(b) {
  if (!b) return null;
  const { currency, ceiling: limit, reported, estimated, unknown, removedSpent, removedUnknown } = b;
  return {
    currency,
    limit,
    reported,
    estimated,
    unknown,
    spent: reported + estimated,
    removedSpent,
    removedUnknown,
    exceeded: reached(b),
    blocked: sharedBlock(b),
  };
}

export function taskBudget(s, task) {
  return task ? sharedSummary(s.get(sharedRows + " WHERE b.task=?", task)) : null;
}

// Only edits re-sum child ledgers. Normal charges advance the shared meter
// incrementally in the very same transaction as the model response.
function refreshTask(s, task, currency, limit) {
  s.run(
    `INSERT OR REPLACE INTO task_budgets(task,currency,ceiling,reported,estimated,unknown)
    SELECT ?,?,?,sum(reported),sum(estimated),sum(unknown) FROM (
      SELECT b.reported,b.estimated,b.unknown FROM budgets b JOIN task_jobs m ON m.job=b.job WHERE m.task=?
      UNION ALL SELECT reported,estimated,unknown FROM removed_charges WHERE task=?
    )`,
    task,
    currency,
    limit,
    task,
    task,
  );
  const updated = taskBudget(s, task);
  if (updated.blocked) pauseTask(s, task);
  return updated;
}

// Called inside the Task import or editor transaction. Allocate a compact
// ledger for every sibling before authorizing any paid request.
export function setTaskBudget(s, task, spec) {
  if (!spec || !Object.hasOwn(spec, "limit") || Object.hasOwn(spec, "prices"))
    throw Error("共享预算需要 limit，价格表请按模型设置");
  const { currency, limit } = validate(spec);
  if (!s.get("SELECT 1 FROM tasks WHERE id=?", task))
    throw Object.assign(Error("评测任务不存在"), { status: 404 });
  resetRisk(s, null, task);
  if (limit === null) {
    s.run("DELETE FROM task_budgets WHERE task=?", task);
    return null;
  }
  if (s.get("SELECT 1 FROM removed_charges WHERE task=? AND currency<>?", task, currency))
    throw Error("共享预算币种须与已删除模型的历史费用一致");
  const jobs = s.all(
    `SELECT m.job,m.model,b.currency,b.ceiling,EXISTS(SELECT 1 FROM budget_rates WHERE job=m.job) priced
    FROM task_jobs m LEFT JOIN budgets b ON b.job=m.job WHERE m.task=?`,
    task,
  );
  for (const b of jobs) {
    if (b.currency !== currency && (b.ceiling != null || b.priced))
      throw Error(`${b.model} 的预算币种为 ${b.currency}，请统一币种后再设置共享预算`);
  }
  s.run("DELETE FROM task_budgets WHERE task=?", task);
  for (const b of jobs) if (b.currency !== currency) setBudget(s, b.job, { currency });
  return refreshTask(s, task, currency, limit);
}

export function retainTaskCharges(s, job) {
  const row = s.get(
    `SELECT task FROM task_jobs m WHERE job=? AND EXISTS(
      SELECT 1 FROM task_jobs sibling WHERE sibling.task=m.task AND sibling.job<>m.job
    )`,
    job,
  );
  if (!row) return;
  const { currency, reported, estimated, unknown } = readBudget(s, job) ?? s.summary(job).budget;
  if (!reported && !estimated && !unknown) return;
  s.run(
    `INSERT INTO removed_charges(task,currency,reported,estimated,unknown) VALUES(?,?,?,?,?)
    ON CONFLICT(task,currency) DO UPDATE SET reported=reported+excluded.reported,
    estimated=estimated+excluded.estimated,unknown=unknown+excluded.unknown`,
    row.task,
    currency,
    reported,
    estimated,
    unknown,
  );
}

// Create and commit within the same transaction as the completed request(s).
// A native shard only writes once per currency, even for 100,000 results.
function meter(s, job) {
  const budget = readBudget(s, job);
  if (!budget) return null;
  const rows = new Map();
  const billedShards = new Set();
  return {
    rows,
    add(key, capture, billable, shard) {
      let { cost, currency, usage } = capture;
      if (shard?.cost != null) {
        // A provider's shard total replaces all of its per-item charges.
        cost = billedShards.has(shard.id) ? 0 : shard.cost;
        currency = "USD";
        billedShards.add(shard.id);
      }
      if (!billable && cost == null && !usage && !capture.partial && !capture.reasoning) return;
      const source =
        validRate(cost) && typeof currency === "string" && /^[a-z]{3}$/i.test(currency)
          ? currency.toUpperCase()
          : "";
      const id = key + source;
      let row = rows.get(id);
      if (!row) {
        row = {
          model: key,
          currency: source,
          samples: 0,
          amount: 0,
          inp: 0,
          outp: 0,
          missing: 0,
          cacheRead: null,
          cacheWrite: null,
        };
        rows.set(id, row);
      }
      row.samples++;
      if (source) row.amount += cost;
      if (usage && usage.cacheReadTokens === undefined) usage = normalizeUsage(usage);
      if (
        isTokenCount(usage?.inputTokens) &&
        isTokenCount(usage.outputTokens) &&
        (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) <= usage.inputTokens
      ) {
        row.inp += usage.inputTokens;
        row.outp += usage.outputTokens;
        if (usage.cacheReadTokens != null) row.cacheRead = (row.cacheRead ?? 0) + usage.cacheReadTokens;
        if (usage.cacheWriteTokens != null) row.cacheWrite = (row.cacheWrite ?? 0) + usage.cacheWriteTokens;
      } else row.missing++;
    },
    commit() {
      if (!rows.size) return;
      const delta = { reported: 0, estimated: 0, unknown: 0 };
      for (const r of rows.values()) {
        s.run(
          `INSERT INTO budget_usage(job,model,currency,samples,amount,inp,outp,missing,cacheRead,cacheWrite)
          VALUES(?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(job,model,currency) DO UPDATE SET samples=samples+excluded.samples,
          amount=amount+excluded.amount,inp=inp+excluded.inp,outp=outp+excluded.outp,
          cacheRead=coalesce(cacheRead+excluded.cacheRead,cacheRead,excluded.cacheRead),
          cacheWrite=coalesce(cacheWrite+excluded.cacheWrite,cacheWrite,excluded.cacheWrite),
          missing=missing+excluded.missing`,
          job,
          r.model,
          r.currency,
          r.samples,
          r.amount,
          r.inp,
          r.outp,
          r.missing,
          r.cacheRead,
          r.cacheWrite,
        );
        const rate = s.get("SELECT * FROM budget_rates WHERE job=? AND model=?", job, r.model);
        const bill = price(r, budget.currency, rate);
        delta.reported += bill.reported;
        delta.estimated += bill.estimated;
        delta.unknown += bill.unknown;
      }
      budget.reported += delta.reported;
      budget.estimated += delta.estimated;
      budget.unknown += delta.unknown;
      saveTotals(s, budget, delta);
    },
  };
}

export function chargeAttempt(s, job, configBody, capture, billable) {
  const m = meter(s, job);
  if (!m) return;
  m.add(modelKey(JSON.parse(configBody)), capture, billable);
  m.commit();
}

export function batchMeter(s, id) {
  const shard = s.get(
    `SELECT b.id,b.job,b.cost,c.body FROM native_batches b
    JOIN configs c ON c.id=b.config WHERE b.id=?`,
    id,
  );
  const m = meter(s, shard.job);
  if (!m) return null;
  const key = modelKey(JSON.parse(shard.body));
  return { add: (capture, success) => m.add(key, capture, success, shard), commit: m.commit };
}

function saveTotals(s, b, delta) {
  s.run(
    "UPDATE budgets SET reported=?,estimated=?,unknown=? WHERE job=?",
    b.reported,
    b.estimated,
    b.unknown,
    b.job,
  );
  if (budgetBlockReason(b)) {
    s.run("DELETE FROM auto_runs WHERE job=?", b.job);
    s.run("DELETE FROM single_runs WHERE job=? AND state='pending'", b.job);
    pauseForBudget(s, b.job);
  }
  if (!b.task) return;
  if (!delta) return refreshTask(s, b.task, b.currency, b.taskLimit);
  const updated = s.get(
    `UPDATE task_budgets SET reported=reported+?,estimated=estimated+?,unknown=unknown+?
    WHERE task=? RETURNING *`,
    delta.reported,
    delta.estimated,
    delta.unknown,
    b.task,
  );
  // A manually resumed sibling can change the remaining allowance after a
  // warning. Never suggest, or consume, an exception based on the old amount.
  if (
    (delta.reported || delta.estimated || delta.unknown) &&
    s.get("SELECT 1 FROM budget_risks WHERE json_extract(body,'$.taskId')=? LIMIT 1", b.task)
  )
    resetRisk(s, null, b.task);
  if (sharedBlock(updated) && !sharedBlockForJob(b)) pauseTask(s, b.task);
}

// A price table can be added after a sample or to an older database. Read only
// attempt metadata once. Later edits use the compact model buckets above.
function collectHistory(s, job) {
  const keys = new Map(
    s.all("SELECT id,body FROM configs WHERE job=?", job).map((c) => [c.id, modelKey(JSON.parse(c.body))]),
  );
  const m = meter(s, job);
  for (const r of s
    .statement(
      `SELECT coalesce(a.billing_config,i.config) AS origin,a.state,a.cost,a.currency,a.usage,
      (a.state IN ('succeeded','uncertain') OR json_extract(a.error,'$.kind') IN ('interrupted','uncertain')
        OR length(json_extract(a.partial,'$.text'))>0 OR length(json_extract(a.partial,'$.reasoning'))>0) AS billable,
      b.id AS shard,b.cost AS fee FROM items i JOIN attempts a ON i.id=a.item
      LEFT JOIN native_items n ON n.attempt=a.id LEFT JOIN native_batches b ON b.id=n.batch
      WHERE i.job=? AND a.state!='running'`,
    )
    .iterate(job)) {
    r.usage = JSON.parse(r.usage);
    if (!keys.has(r.origin)) keys.set(r.origin, modelKey(JSON.parse(r.origin)));
    m.add(keys.get(r.origin), r, r.billable, { id: r.shard, cost: r.fee });
  }
  return m;
}

// Configs can be overwritten or deleted. Pin only the affected attempts, without
// creating a USD budget for a job whose operator has never selected a currency.
export function preserveCharges(s, rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.config)) groups.set(row.config, []);
    groups.get(row.config).push(row.id);
  }
  for (const [id, items] of groups) {
    const {
      provider,
      model,
      execution = "online",
    } = JSON.parse(s.get("SELECT body FROM configs WHERE id=?", id).body);
    const origin = JSON.stringify({ id, provider, model, execution });
    for (let i = 0; i < items.length; i += 500) {
      const part = items.slice(i, i + 500);
      s.run(
        `UPDATE attempts SET billing_config=? WHERE item IN (${part.map(() => "?").join(",")})
        AND billing_config IS NULL`,
        origin,
        ...part,
      );
    }
  }
}

export function setBudget(s, job, spec, providerPrices = []) {
  const current = readBudget(s, job);
  const parsed = validate(spec);
  const { prices } = parsed;
  const limit = Object.hasOwn(spec, "limit") ? parsed.limit : (current?.ceiling ?? null);
  const currency = spec.currency ?? current?.currency ?? parsed.currency;
  if (current?.task && current.currency !== currency)
    throw Error("该模型须使用共享预算币种 " + current.currency);
  // Pin the platform's rates for the lifetime of this Job. A catalog refresh
  // must not rewrite past work, even when the user only edits the cap.
  const previous = current ? s.all("SELECT * FROM budget_rates WHERE job=?", job) : [];
  const pinned = previous.filter((p) => p.source);
  if (pinned.length && current.currency !== currency)
    throw Error("平台单价币种为 " + current.currency + "，无法自动换汇");
  const merged = new Map(prices.map((p) => [modelKey(p), p]));
  if (current?.currency === currency && spec.prices === undefined)
    for (const row of previous) merged.set(row.model, row);
  const platform = new Map();
  for (const p of providerPrices) if (p.currency === currency) platform.set(modelKey(p), p);
  for (const p of pinned) platform.set(p.model, p);
  for (const [key, p] of platform) {
    const manual = merged.get(key);
    const supplied = p.source ? p.source.split(",") : kinds.filter((k) => p[k] != null);
    const entry = { source: supplied.join(","), updatedAt: p.updatedAt };
    for (const k of kinds) entry[k] = supplied.includes(k) ? p[k] : manual?.[k];
    merged.set(key, entry);
  }
  for (const rate of merged.values())
    if (!validRate(rate.input) || !validRate(rate.output)) throw Error("请核对价格表中的输入和输出单价");
  if (current) resetRisk(s, job, current.task);
  s.run(
    `INSERT INTO budgets(job,currency,ceiling) VALUES(?,?,?)
    ON CONFLICT(job) DO UPDATE SET currency=excluded.currency,ceiling=excluded.ceiling`,
    job,
    currency,
    limit,
  );
  s.run("DELETE FROM budget_rates WHERE job=?", job);
  for (const [key, row] of merged) {
    s.run(
      "INSERT INTO budget_rates(job,model,input,output,cacheRead,cacheWrite,source,updatedAt) VALUES(?,?,?,?,?,?,?,?)",
      job,
      key,
      row.input,
      row.output,
      row.cacheRead ?? null,
      row.cacheWrite ?? null,
      row.source ?? null,
      row.updatedAt ?? null,
    );
  }
  if (!current) return collectHistory(s, job).commit();
  reprice(s, job);
}

function reprice(s, job) {
  const rates = new Map(s.all("SELECT * FROM budget_rates WHERE job=?", job).map((r) => [r.model, r]));
  const b = { ...readBudget(s, job), reported: 0, estimated: 0, unknown: 0 };
  for (const r of s.all("SELECT * FROM budget_usage WHERE job=?", job)) {
    const bill = price(r, b.currency, rates.get(r.model));
    b.reported += bill.reported;
    b.estimated += bill.estimated;
    b.unknown += bill.unknown;
  }
  saveTotals(s, b);
}

function identity(key) {
  const [provider, model, execution] = JSON.parse(key);
  return { provider, model, execution };
}

// The dashboard uses the same price/forecast rules as the detail view.
// Load all compact ledgers in bounded queries, without scanning attempts a
// second time or constructing a per-token breakdown for every card.
export function overviewBudgets(s) {
  const ledgers = new Map(
    s
      .all(
        `SELECT b.*, EXISTS(SELECT 1 FROM budget_rates WHERE job=b.job) priced,
          r.body risk,r.approved FROM budgets b LEFT JOIN budget_risks r ON r.job=b.job`,
      )
      .map((b) => [b.job, { ...b, rates: [], rows: [] }]),
  );
  // Ignore unrelated rows from a large imported price list.
  for (const r of s
    .statement(
      `SELECT u.*,r.input,r.output,r.cacheRead AS readRate,r.cacheWrite AS writeRate FROM budget_usage u
    LEFT JOIN budget_rates r ON r.job=u.job AND r.model=u.model`,
    )
    .iterate()) {
    const b = ledgers.get(r.job);
    b.rows.push(r);
    if (r.input != null)
      b.rates.push({
        model: r.model,
        input: r.input,
        output: r.output,
        cacheRead: r.readRate,
        cacheWrite: r.writeRate,
      });
  }
  const shared = new Map(s.all(sharedRows).map((r) => [r.task, sharedSummary(r)]));
  const retries = new Map();
  for (const { job, config } of s.all("SELECT job,config FROM online_retries")) {
    if (!retries.has(job)) retries.set(job, new Set());
    retries.get(job).add(config);
  }
  return (job, meta, single) => {
    const b = ledgers.get(job.id);
    const taskBudget = shared.get(job.taskId) ?? null;
    const batches = (meta.configs ?? []).map((config) => ({ config, counts: meta.batchCounts[config.id] }));
    const risk = b?.risk ? JSON.parse(b.risk) : null;
    const full = ["running", "preflight"].includes(job.state) || single?.autoContinue;
    const totals = calculate(b, batches, meta.observations, false);
    const pending = single?.state === "pending" ? 1 : 0;
    const retry = retries.get(job.id);
    let authorizedCount = meta.counts.running || 0;
    let authorizedProjected;
    if (b?.approved) {
      authorizedCount = risk.count;
      authorizedProjected = risk.next == null ? null : totals.spent + risk.next;
    } else if (retry) {
      const authorized = batches.map(({ config, counts }) => {
        if (!retry.has(config.id)) return { config, counts: { running: counts.running } };
        authorizedCount += (counts.queued || 0) + (counts.waiting || 0);
        return { config, counts };
      });
      authorizedProjected = calculate(b, authorized, meta.observations, false).projected;
    } else if (full) {
      authorizedCount += (meta.counts.queued || 0) + (meta.counts.waiting || 0);
      authorizedProjected = totals.projected;
    } else {
      authorizedCount += pending;
      authorizedProjected = pending ? null : totals.inFlightProjected;
    }
    const budgetConfigured = b?.ceiling != null || !!b?.priced;
    const otherModel = (c) => c.provider !== meta.providers[0] || c.model !== meta.models[0];
    const mixedUsage =
      meta.models.length !== 1 ||
      meta.providers.length !== 1 ||
      (b
        ? b.rows.some((r) => otherModel(identity(r.model)))
        : meta.observations.some((r) => otherModel(r.config)));
    return {
      taskBudget,
      ...(risk && !b.approved && { budgetRisk: risk }),
      authorizedCount,
      authorizedProjected,
      budgetBlocked: Boolean(taskBudget?.blocked || budgetBlockReason(b)),
      budgetConfigured,
      mixedUsage,
      currencyKnown: !!taskBudget || budgetConfigured || Object.hasOwn(meta.metrics.cost, totals.currency),
      budgetCurrency: totals.currency,
      budgetLimit: totals.limit,
      budgetUnknown: totals.unknown,
      reported: totals.reported,
      estimated: totals.estimated,
      estimatedSamples: totals.estimatedSamples,
      pricedSamples: totals.breakdown.reduce((n, g) => n + g.samples - g.unknown, 0),
      unknown: totals.unknown,
      spent: totals.spent,
      projected: totals.projected,
    };
  };
}

export function budgetSummary(s, job, batches, observations) {
  const b = readBudget(s, job);
  if (b) {
    b.rates = s.all("SELECT * FROM budget_rates WHERE job=?", job);
    b.rows = s.all("SELECT * FROM budget_usage WHERE job=?", job);
  }
  return calculate(b, batches, observations, true);
}

function calculate(b, batches, observations, detail) {
  const rates = new Map(),
    groups = new Map(),
    missingRates = new Set();
  const prices = [],
    priceSources = [];
  let estimatedSamples = 0;
  let { currency = "USD", ceiling: limit = null } = b ?? {};
  if (b) {
    for (const r of b.rates) {
      rates.set(r.model, r);
      if (!detail) continue;
      const rate = { ...identity(r.model), input: r.input, output: r.output };
      if (r.cacheRead != null) rate.cacheRead = r.cacheRead;
      if (r.cacheWrite != null) rate.cacheWrite = r.cacheWrite;
      prices.push(rate);
      if (r.source)
        priceSources.push({
          ...identity(r.model),
          source: "provider",
          fields: r.source.split(","),
          updatedAt: r.updatedAt,
        });
    }
  }

  // Never distribute a receipt among token categories. Keep all observed
  // tokens separately so the UI can compare the rate card with the receipt.
  function group(key) {
    if (!groups.has(key)) {
      if (!detail) {
        const minimal = { reported: 0, estimated: 0, unknown: 0, samples: 0 };
        groups.set(key, minimal);
        return minimal;
      }
      const items = kinds.map((kind) => ({
        kind,
        rate: unitRate(rates.get(key), kind),
        tokens: null,
        allTokens: null,
        amount: null,
      }));
      groups.set(key, { ...identity(key), reported: 0, estimated: 0, unknown: 0, samples: 0, items });
    }
    return groups.get(key);
  }
  function observe(r, bill, local) {
    const g = group(r.model);
    g.reported += bill.reported;
    g.estimated += bill.estimated;
    g.unknown += bill.unknown;
    g.samples += r.samples;
    if (!detail) return;
    const parts = tokens(r);
    for (const item of g.items) {
      const n = parts[item.kind];
      if (n == null) continue;
      item.allTokens = (item.allTokens ?? 0) + n;
      if (!local) continue;
      item.tokens = (item.tokens ?? 0) + n;
      if (item.rate != null) item.amount = (item.tokens * item.rate) / 1_000_000;
    }
  }
  if (detail) for (const { config } of batches) group(modelKey(config));
  if (b) {
    for (const r of b.rows) {
      const bill = price(r, currency, rates.get(r.model));
      if (r.currency !== currency) estimatedSamples += r.samples - bill.unknown;
      if (detail && bill.unknown && !rates.has(r.model)) missingRates.add(r.model);
      observe(r, bill, r.currency !== currency);
    }
  } else {
    // A job without a budget incurs no extra ledger writes or history scan.
    const currencies = new Set(observations.map((r) => r.currency).filter((c) => /^[A-Z]{3}$/.test(c)));
    if (currencies.size === 1) currency = [...currencies][0];
    for (const r of observations) {
      observe({ ...r, model: modelKey(r.config) }, price(r, currency), r.currency !== currency);
    }
  }
  const breakdown = [...groups.values()];
  let reported = 0,
    estimated = 0,
    unknown = 0;
  for (const g of breakdown) {
    reported += g.reported;
    estimated += g.estimated;
    unknown += g.unknown;
  }
  const spent = reported + estimated;
  let projected = unknown ? null : spent;
  let inFlightProjected = projected;
  for (const { config, counts } of batches) {
    const remaining = (counts.queued || 0) + (counts.waiting || 0) + (counts.running || 0);
    if (!remaining || unknown) continue;
    const g = group(modelKey(config));
    const average = (g.reported + g.estimated) / g.samples;
    if (projected != null) projected = g.samples ? projected + average * remaining : null;
    if (counts.running && inFlightProjected != null)
      inFlightProjected = g.samples ? inFlightProjected + average * counts.running : null;
  }
  return {
    currency,
    limit,
    prices,
    ...(detail && { priceSources }),
    ...(!detail && { inFlightProjected }),
    ...(b?.risk && !b.approved && { risk: JSON.parse(b.risk) }),
    breakdown,
    unpricedModels: [...missingRates].map(identity),
    spent,
    reported,
    estimated,
    estimatedSamples,
    unknown,
    projected,
    exceeded: Boolean(b && reached(b)),
    blocked: budgetBlockReason(b),
  };
}
