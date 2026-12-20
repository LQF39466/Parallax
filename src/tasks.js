import { randomUUID } from "node:crypto";
import { setTaskBudget, taskBudget } from "./budget.js";

export function initTasks(s) {
  s.db.exec(`
    CREATE TABLE IF NOT EXISTS tasks(
      id TEXT PRIMARY KEY, name TEXT NOT NULL, submission_key TEXT NOT NULL UNIQUE, created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_jobs(
      job TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      task TEXT NOT NULL REFERENCES tasks(id), provider TEXT NOT NULL, model TEXT NOT NULL,
      UNIQUE(task,provider,model)
    );
    CREATE TRIGGER IF NOT EXISTS remove_empty_task AFTER DELETE ON task_jobs
      WHEN NOT EXISTS(SELECT 1 FROM task_jobs WHERE task=OLD.task)
      BEGIN DELETE FROM tasks WHERE id=OLD.task; END;
  `);
}

export function taskInfo(s, id) {
  const task = s.get("SELECT * FROM tasks WHERE id=?", id);
  if (!task) throw Object.assign(Error("评测任务不存在"), { status: 404 });
  const jobs = new Map();
  for (const r of s.all(
    `SELECT m.job id,m.provider,m.model,j.state,c.batch FROM task_jobs m
    JOIN jobs j ON j.id=m.job JOIN configs c ON c.job=m.job WHERE task=? ORDER BY m.rowid,c.rowid`,
    id,
  )) {
    if (!jobs.has(r.id))
      jobs.set(r.id, { id: r.id, provider: r.provider, model: r.model, state: r.state, batches: [] });
    jobs.get(r.id).batches.push(r.batch);
  }
  return { ...task, budget: taskBudget(s, id), jobs: [...jobs.values()] };
}

export function taskBudgetInfo(s, id) {
  const { name, budget, jobs } = taskInfo(s, id);
  return {
    name,
    budget,
    removed: s.all(
      "SELECT currency,reported+estimated spent,unknown FROM removed_charges WHERE task=? ORDER BY currency",
      id,
    ),
    jobs: jobs.map(({ id, provider, model }) => {
      const b = s.summary(id).budget;
      const { currency, spent, estimated, limit, projected, unknown } = b;
      return {
        id,
        provider,
        model,
        currency,
        spent,
        estimated,
        limit,
        projected,
        unknown,
        configured: limit != null || b.prices.length > 0,
      };
    }),
  };
}

// The existing streaming parser supplies the same bounded chunks for Tasks
// and Jobs. Each row is stored once, only in its target model's Job.
export class TaskImport {
  constructor(store) {
    this.s = store;
  }
  get(sql, ...args) {
    return this.s.get(sql, ...args);
  }
  begin(spec) {
    const { name, submissionKey, batches, budgets = {}, runPolicy } = spec || {};
    if (typeof name !== "string" || !name.trim() || name.length > 200)
      throw Error("请提供 1–200 字符的 Task 名称");
    if (typeof submissionKey !== "string" || !submissionKey.trim() || submissionKey.length > 256)
      throw Error("Task 需要稳定的 submissionKey");
    if (!Array.isArray(batches) || !batches.length || batches.length > 1000 || spec.config !== undefined)
      throw Error("Task 需要 1–1000 个配置批次");
    if (!budgets || typeof budgets !== "object" || Array.isArray(budgets))
      throw Error("请使用 budgets 逐个设置模型预算");
    if (
      spec.runOne !== undefined ||
      spec.startPaused === false ||
      (spec.startPaused !== undefined && spec.startPaused !== true) ||
      (spec.prepare !== undefined && spec.prepare !== true)
    )
      throw Error("Task 请使用 prepare 或 startPaused");
    const paused = spec.startPaused === true && spec.prepare === undefined;
    if (paused && runPolicy !== undefined) throw Error("仅导入时不能同时指定 runPolicy");
    const groups = new Map(),
      destinations = new Map();
    for (const b of batches) {
      if (b?.budget !== undefined) throw Error("请通过顶层 budgets 为各模型设置预算");
      if (typeof b?.id !== "string" || !b.id || destinations.has(b.id))
        throw Error("Task 中的批次 ID 缺失或重复");
      const { provider, model } = b.config || {};
      if (typeof provider !== "string" || typeof model !== "string") throw Error("批次需要平台和模型");
      const key = JSON.stringify([provider, model]);
      if (!groups.has(key)) groups.set(key, { provider, model, definitions: [] });
      groups.get(key).definitions.push(b);
      destinations.set(b.id, groups.get(key));
    }
    for (const k of Object.keys(budgets))
      if (destinations.get(k)?.definitions[0].id !== k) throw Error("budgets 请使用每个模型首个批次的 ID");
    const s = this.s;
    return s.tx(() => {
      const previous = s.get("SELECT id FROM tasks WHERE submission_key=?", submissionKey);
      if (previous) throw Error("submissionKey 已存在，原 Task: " + previous.id);
      const id = randomUUID();
      s.run("INSERT INTO tasks VALUES(?,?,?,?)", id, name.trim(), submissionKey, Date.now());
      const batchMap = new Map(),
        deferred = new Set();
      const sharedCurrency = spec.budget?.limit != null ? spec.budget.currency ?? "USD" : null;
      for (const group of groups.values()) {
        const first = group.definitions[0].id;
        const child = s.begin(
          {
            name: group.model,
            batches: group.definitions,
            budget: Object.hasOwn(budgets, first) ? budgets[first] : undefined,
            ...(paused ? { startPaused: true } : { prepare: true, runPolicy }),
          },
          sharedCurrency,
        );
        group.child = child;
        for (const [batch, cid] of child.batches) batchMap.set(batch, cid);
        for (const batch of child.deferred) deferred.add(batch);
        s.run("INSERT INTO task_jobs VALUES(?,?,?,?)", child.id, id, group.provider, group.model);
      }
      if (spec.budget !== undefined) setTaskBudget(s, id, spec.budget);
      return { id, batches: batchMap, deferred, groups, destinations, single: false };
    });
  }
  append(task, rows) {
    const chunks = new Map();
    for (const row of rows) {
      const target = task.destinations.get(row?.batch)?.child;
      if (!target) throw Error("请求需要有效的 batch");
      if (!chunks.has(target)) chunks.set(target, []);
      chunks.get(target).push(row);
    }
    this.s.tx(() => {
      for (const [target, chunk] of chunks) this.s.append(target, chunk);
    });
  }
  seal(task) {
    // Nothing can run until *every* job has passed validation.
    return this.s.tx(() => {
      for (const { child } of task.groups.values()) this.s.seal(child);
      return taskInfo(this.s, task.id);
    });
  }
  abortImport(task) {
    this.s.tx(() => {
      for (const { child } of task.groups.values()) this.s.abortImport(child);
    });
  }
}

// Include an explicitly selectable resume option for partially run models.
// Keep waits, uncertain native submissions and blocked budgets out of scope.
export function taskReview(s, id) {
  const { jobs, budget } = taskInfo(s, id);
  const choices = [];
  for (const job of jobs) {
    if (job.state !== "paused") continue;
    const j = s.summary(job.id),
      c = j.counts;
    if (
      !c.queued ||
      c.held ||
      c.running ||
      c.waiting ||
      j.budget.blocked ||
      j.nativeBatches.some((b) => !["done", "failed"].includes(b.phase)) ||
      (j.single && j.single.state !== "done")
    )
      continue;
    const sample =
      j.single &&
      s.get(
        `SELECT i.id,i.query_id,i.state,c.batch,
      substr(coalesce(json_extract(i.input,'$.prompt'), (SELECT json_extract(m.value,'$.content') FROM json_each(i.input,'$.messages') m
      WHERE json_extract(m.value,'$.role')='user' AND json_type(m.value,'$.content')='text' ORDER BY m.key DESC LIMIT 1)),1,301) input,
      substr(coalesce(json_extract(i.result,'$.partial'),json_extract(i.result,'$.decision')),1,501) output,
      json_extract(i.result,'$.contentFiltered') filtered
      FROM items i JOIN configs c ON c.id=i.config WHERE i.job=? AND i.id=?`,
        j.id,
        j.single.item,
      );
    if (j.single && (sample?.state !== "succeeded" || sample.filtered || !sample.output)) continue;
    if (sample) {
      sample.clipped = sample.input == null || Array.from(sample.input).length > 300;
      if (sample.clipped && sample.input)
        sample.input = Array.from(sample.input).slice(0, 300).join("") + "…";
      if (Array.from(sample.output).length > 500)
        sample.output = Array.from(sample.output).slice(0, 500).join("") + "…";
    }
    choices.push({
      id: j.id,
      provider: job.provider,
      model: job.model,
      remaining: c.queued,
      sample,
      batch: j.batches.some((b) => b.config.execution === "batch" && b.counts.queued),
      actionId: j.actionId,
      resume: !!(j.actionId != null || (!sample && j.concludedAttempts)),
      spent: j.budget.spent,
      limit: j.budget.limit,
      taskLimit: budget?.limit ?? null,
      currency: j.budget.currency,
      projected: j.budget.projected,
    });
  }
  return choices;
}
export function releaseReviewed(s, taskId, choices) {
  if (
    !Array.isArray(choices) ||
    !choices.length ||
    choices.length > 1000 ||
    new Set(choices.map((c) => c.id)).size !== choices.length
  )
    throw Error("请选择要运行的模型");
  return s.tx(() => {
    const ready = new Map(taskReview(s, taskId).map((row) => [row.id, row]));
    for (const c of choices) {
      const current = ready.get(c.id);
      if (
        !current ||
        c.remaining !== current.remaining ||
        c.actionId !== current.actionId ||
        c.item !== (current.sample?.id ?? null) ||
        (c.resume ?? false) !== current.resume ||
        (c.taskLimit ?? null) !== current.taskLimit ||
        c.limit !== current.limit ||
        c.currency !== current.currency ||
        c.projected !== current.projected
      )
        throw Error("待确认的模型或预算已变化，请刷新后重新核对");
      s.run("DELETE FROM single_runs WHERE job=?", c.id);
      // Keep provider cooldowns unchanged. Preflight reuses all valid samples.
      s.run("UPDATE jobs SET state='preflight',error=NULL WHERE id=? AND state='paused'", c.id);
      s.run(
        "INSERT INTO actions(job,time,action,detail) VALUES(?,?,?,?)",
        c.id,
        Date.now(),
        "resume",
        JSON.stringify({ task: taskId }),
      );
    }
    return { count: choices.length };
  });
}
