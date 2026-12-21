import { scheduleSingle, dispatchSingles, finishSingle } from "./single-run.js";
import { randomUUID, createHash } from "node:crypto";
import { canonical, validateConfig, validateQuery } from "./policy.js";
import { classify, contentFilteredResult, decide } from "./retry.js";
import { invoke, errorRecord, refreshCredentials } from "./providers.js";
import { ConcurrencyTrace, ConcurrencyWindow, controlKey } from "./concurrency.js";
import { BatchRunner } from "./batch-runner.js";
import { assertBudget, chargeAttempt, pauseForBudget, preserveCharges, retainTaskCharges } from "./budget.js";
import { canDispatch } from "./budget-guard.js";
import { keyVariable } from "./endpoints.js";
import { assertDeletable } from "./storage.js";
export { controlKey };

// Count outstanding requests, not dollars. A price change can then revalue
// active configs without walking the queue, the attempts or the individual
// items of a remote shard. The job and task indexes share the same counters.
class FlightCounts {
  #jobs = new Map();
  #tasks = new Map();

  constructor(s) {
    // Online attempts are reconciled by Store.recover. Native work survives
    // a process restart, including creation calls of uncertain outcome.
    for (const c of s.all(`SELECT b.job,b.config id,m.task,sum(b.total) total
      FROM native_batches b LEFT JOIN task_jobs m ON m.job=b.job
      WHERE b.phase IN ('creating','pending','uncertain') GROUP BY b.job,b.config`))
      this.add(c, c.total);
  }

  counts(job, task = null) {
    if (task) return this.#tasks.get(task) ?? [];
    const entry = this.#jobs.get(job);
    return entry ? [[job, entry.configs]] : [];
  }

  add({ job, task, id }, count = 1) {
    if (!this.#jobs.has(job)) {
      const configs = new Map();
      this.#jobs.set(job, { task, configs });
      if (task) {
        if (!this.#tasks.has(task)) this.#tasks.set(task, new Map());
        this.#tasks.get(task).set(job, configs);
      }
    }
    const { configs } = this.#jobs.get(job);
    configs.set(id, (configs.get(id) ?? 0) + count);
  }

  remove(job, config, count = 1) {
    const { task, configs } = this.#jobs.get(job);
    const left = configs.get(config) - count;
    if (left) configs.set(config, left);
    else configs.delete(config);
    if (configs.size) return;
    this.#jobs.delete(job);
    if (task) {
      const siblings = this.#tasks.get(task);
      siblings.delete(job);
      if (!siblings.size) this.#tasks.delete(task);
    }
  }
}

// Any subset can keep its original model, including in legacy mixed jobs.
// Switching models requires every config and every row to be editable.
function checkModelEdit(s, job, selected, count, next) {
  const configs = s.all(`SELECT id,json_extract(body,'$.provider') provider,
    json_extract(body,'$.model') model FROM configs WHERE job=?`, job);
  const matches = (a, b) => a.provider === b.provider && a.model === b.model;
  if (configs.every(c => !selected.has(c.id) || matches(c, next))) return;
  if (s.get("SELECT 1 FROM task_jobs WHERE job=?", job))
    throw Error("评测任务中的 Job 不可更换平台或模型");
  if (configs.some(c => !selected.has(c.id) || !matches(c, configs[0])) ||
      count !== s.get("SELECT count(*) n FROM items WHERE job=?", job).n)
    throw Error("无法为部分请求更换平台或模型，请保留原模型或另建 Job");
}

export class Scheduler {
  #turns = new Map();

  constructor(
    store,
    {
      call = invoke,
      reloadCredentials = refreshCredentials,
      clock = Date.now,
      globalMax = Number(process.env.GLOBAL_CONCURRENCY || 128),
      probeMax = Number(process.env.PROBE_MAX_CONCURRENCY || 64),
      probeInterval = Number(process.env.PROBE_INTERVAL_MS || 10),
    } = {},
  ) {
    if (
      !Number.isInteger(globalMax) ||
      globalMax < 1 ||
      !Number.isInteger(probeMax) ||
      probeMax < 1 ||
      !Number.isInteger(probeInterval) ||
      probeInterval < 0
    )
      throw Error("并发配置必须是正整数，发送间隔必须为非负整数");
    this.s = store;
    this.call = call;
    this.reloadCredentials = reloadCredentials;
    this.clock = clock;
    this.flights = new FlightCounts(store);
    this.batches = new BatchRunner(this);
    this.globalMax = globalMax;
    this.probeMax = Math.min(globalMax, probeMax);
    this.probeInterval = probeInterval;
    this.startCaps = JSON.parse(process.env.PROVIDER_CONCURRENCY_OVERRIDES || "{}");
    if (!this.startCaps || typeof this.startCaps !== "object" || Array.isArray(this.startCaps) ||
        Object.entries(this.startCaps).some(([scope, cap]) =>
          !/^[a-z][a-z0-9_]*(?::[A-Za-z0-9_.-]+)?$/.test(scope) ||
          !Number.isInteger(cap) || cap < 1 || cap > this.probeMax))
      throw Error("PROVIDER_CONCURRENCY_OVERRIDES 必须为供应商到有效并发数的映射");
    this.active = new Map();
    this.concurrency = new ConcurrencyTrace(clock());
    this.controls = new Map();
    this.loads = new Map();
    this.stopped = false;
    this.fatal = null;
    for (const r of store.all("SELECT * FROM controls")) {
      if (r.provider === "opencode") {
        // A historical shared limit cannot be attributed to any single model.
        store.run("DELETE FROM controls WHERE provider=?", r.provider);
        continue;
      }
      this.controls.set(r.provider, new ConcurrencyWindow(
        this.probeMax, probeInterval, clock(), this.startControl(r.provider, JSON.parse(r.body)),
      ));
      this.save(r.provider);
    }
  }
  startControl(scope, saved) {
    const cap = this.startCaps[scope];
    if (cap === undefined) return saved;
    saved = saved || {};
    const now = this.clock();
    return {
      ...saved, cap,
      interval: saved.cooldown > now ? Math.max(saved.interval || 0, this.probeInterval) : this.probeInterval,
      next: Math.max(now, saved.cooldown || 0),
    };
  }
  control(provider) {
    if (!this.controls.has(provider))
      this.controls.set(provider, new ConcurrencyWindow(this.probeMax, this.probeInterval, this.clock(), this.startControl(provider)));
    return this.controls.get(provider);
  }
  save(provider) {
    this.s.run(
      "INSERT INTO controls VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET body=excluded.body",
      provider,
      JSON.stringify(this.control(provider)),
    );
  }
  inFlight(provider) {
    return this.loads.get(provider) ?? 0;
  }
  start() {
    if (this.timer || this.stopped) return;
    const poll = () => {
      try {
        const busy = this.tick();
        if (!this.stopped) this.timer = setTimeout(poll, busy ? 10 : 250);
      } catch (e) {
        this.storageFault(e);
      }
    };
    poll();
  }
  storageFault(e) {
    this.fatal = e.message;
    this.stopped = true;
    console.error("服务停止派发，持久化/调度异常:", e.message);
  }
  // Rotate on actual admission, not on timer ticks. Otherwise two models
  // sharing a channel paced at twice the polling interval can starve one another.
  #readyJobs() {
    const jobs = this.s.all(
      `SELECT j.id,j.state,m.task,r.config approvedConfig,json_extract(r.body,'$.itemId') approvedItem,
       EXISTS(SELECT 1 FROM online_retries o WHERE o.job=j.id) retryOnly
       FROM jobs j LEFT JOIN task_jobs m ON j.id=m.job
       LEFT JOIN budget_risks r ON r.job=j.id AND r.approved=1
       WHERE j.state IN ('preflight','running') ORDER BY j.created,j.rowid`,
    );
    for (const job of jobs) this.#turns.set(job.id, job);
    if (this.#turns.size > jobs.length) {
      const live = new Set(jobs.map(job => job.id));
      for (const id of this.#turns.keys()) if (!live.has(id)) this.#turns.delete(id);
    }
    return jobs.length > 1 ? [...this.#turns.values()] : jobs;
  }
  #nextItem(c, approvedItem, now) {
    // A manually selected sample may be neither the first batch nor
    // the first queued row. Never transfer its authorization to either.
    if (approvedItem)
      return this.s.get(
        "SELECT * FROM items WHERE id=? AND config=? AND state IN ('queued','waiting') AND next<=?",
        approvedItem, c.id, now,
      );
    if (c.checked)
      return this.s.get(
        "SELECT * FROM items WHERE config=? AND state IN ('queued','waiting') AND next<=? ORDER BY id LIMIT 1",
        c.id, now,
      );
    return this.s.get("SELECT * FROM items WHERE config=? AND state!='skipped' ORDER BY id LIMIT 1", c.id);
  }
  tick() {
    if (this.stopped) return false;
    this.batches.tick();
    if (this.active.size < this.globalMax) dispatchSingles(this);
    if (this.active.size >= this.globalMax) return true;
    const jobs = this.#readyJobs();
    let online = false;
    for (const job of jobs) {
      if (this.active.size >= this.globalMax) break;
      if (pauseForBudget(this.s, job.id)) continue;
      const configs = job.retryOnly ? this.s.all(
        `SELECT c.* FROM online_retries o JOIN configs c ON c.id=o.config
         WHERE o.job=? AND EXISTS(
           SELECT 1 FROM items WHERE config=c.id AND state IN ('queued','waiting','running')
         ) ORDER BY c.rowid`, job.id,
      ) : this.s.all(
        job.state === "preflight"
          ? "SELECT * FROM configs WHERE job=? AND checked=0 ORDER BY rowid LIMIT 1"
          : `SELECT * FROM configs c WHERE job=? AND (checked=0 OR EXISTS(
              SELECT 1 FROM items WHERE config=c.id AND state IN ('queued','waiting') AND next<=?
            )) ORDER BY rowid`,
        job.id, ...(job.state === "preflight" ? [] : [this.clock()]),
      );
      if (job.retryOnly && !configs.length) {
        // Never fall through to the rest of a previously paused queue.
        this.s.run(`UPDATE jobs SET state='paused' WHERE id=? AND state='running'
          AND EXISTS(SELECT 1 FROM items WHERE job=? AND state IN ('queued','waiting','running'))`,
          job.id, job.id);
      }
      if (job.state === "preflight") {
        if (!configs.length) {
          online = true;
          this.s.run(
            "UPDATE jobs SET state='running',error=NULL WHERE id=? AND state='preflight'",
            job.id,
          );
          continue;
        }
        if ([...this.active.values()].some((x) => x.job === job.id)) continue;
      }
      let dispatched = false;
      for (const c of configs) {
        if (this.active.size >= this.globalMax) break;
        if (job.approvedConfig && c.id !== job.approvedConfig) continue;
        c.task = job.task;
        const config = JSON.parse(c.body);
        if (config.execution === "batch") {
          if (this.batches.dispatch(c, config)) dispatched = true;
          continue;
        }
        const scope = controlKey(config),
          control = this.control(scope);
        const now = this.clock();
        if (control.cooldown > now) continue;
        online = true;
        if (
          control.next > now ||
          this.inFlight(scope) >= control.cap
        )
          continue;
        const row = this.#nextItem(c, job.approvedItem, now);
        if (
          row &&
          (!["queued", "waiting"].includes(row.state) || row.next > now)
        ) {
          if (row.state === "held" && !c.checked) {
            this.s.run(
              "UPDATE jobs SET state='preflight_blocked',error=? WHERE id=? AND state IN ('preflight','running')",
              row.error,
              job.id,
            );
            break;
          }
          continue;
        }
        if (!row) {
          // The unchecked query above includes every non-skipped state.
          if (!job.approvedItem && !c.checked) this.s.run("UPDATE configs SET checked=1 WHERE id=?", c.id);
          continue;
        }
        if (!c.checked && [...this.active.values()].some(a => a.config === c.id)) continue;
        if (!this.dispatch(row, c, config, job.approvedItem ? "once" : "full")) continue;
        dispatched = true;
        control.next = now + control.interval;
      }
      if (dispatched && jobs.length > 1) {
        this.#turns.delete(job.id);
        this.#turns.set(job.id, job);
      }
      if (
        job.state === "running" &&
        !this.s.get(
          "SELECT 1 FROM items WHERE job=? AND state IN ('queued','waiting','running') LIMIT 1",
          job.id,
        )
      ) {
        const held = this.s.get(
          "SELECT 1 FROM items WHERE job=? AND state='held' LIMIT 1",
          job.id,
        );
        this.s.run(
          "UPDATE jobs SET state=? WHERE id=? AND state='running'",
          held ? "needs_attention" : "completed",
          job.id,
        );
      }
    }
    return online || this.active.size > 0;
  }
  runOne(job, itemId) {
    if (this.stopped || this.fatal) throw Error("调度已停止");
    if (!Number.isSafeInteger(itemId) || itemId <= 0) throw Error("请选择一条排队请求");
    assertBudget(this.s, job);
    scheduleSingle(this.s, job, itemId);
  }
  dispatch(item, c, config, mode) {
    // An earlier sibling in this tick may have exhausted a shared cap. Only
    // a still-pending single grant can dispatch while its job is paused.
    if (mode !== "single" && !this.s.get("SELECT 1 FROM jobs WHERE id=? AND state IN ('running','preflight')", item.job))
      return false;
    if (!canDispatch(this.s, item.job, c, [item], this.flights, "online")) return false;
    const single = mode === "single" || mode === "once";
    const id = randomUUID(),
      started = this.clock();
    this.s.tx(() => {
      if (mode === "once")
        this.s.run("INSERT OR REPLACE INTO single_runs(job,item,state) VALUES(?,?,'running')", item.job, item.id);
      else if (single) this.s.run("UPDATE single_runs SET state='running' WHERE job=?", item.job);
      this.s.run(
        "UPDATE items SET state='running',attempts=attempts+1 WHERE id=?",
        item.id,
      );
      this.s.run(
        "INSERT INTO attempts(id,item,started,state) VALUES(?,?,?,?)",
        id,
        item.id,
        started,
        "running",
      );
    }, { attemptJob: item.job });
    const abort = new AbortController();
    const scope = controlKey(config);
    const control = this.control(scope);
    const load = this.inFlight(scope) + 1;
    this.flights.add(c);
    this.loads.set(scope, load);
    this.active.set(id, {
      provider: config.provider, scope, load, cap: control.cap, epoch: control.epoch,
      started, single,
      job: item.job,
      config: c.id,
      abort,
    });
    this.concurrency.observe(started, this.active.size);
    Promise.resolve()
      .then(() =>
        this.call(config, JSON.parse(item.input), { signal: abort.signal }),
      )
      .then(
        (r) => this.finish(id, item, c, r, null),
        (e) => this.finish(id, item, c, null, e),
      )
      .catch((e) => this.storageFault(e))
      .finally(() => {
        this.active.delete(id);
        this.concurrency.observe(this.clock(), this.active.size);
        this.loads.set(scope, this.inFlight(scope) - 1);
      });
    return true;
  }
  finish(id, item, c, result, error) {
    const now = this.clock();
    const attempt = this.active.get(id);
    const scope = attempt.scope;
    const ctl = this.control(scope);
    const checking = !c.checked;
    const capture = result || error?.capture || {};
    const classification = error ? classify(error, attempt.provider) : null;
    const rec = error ? { ...errorRecord(error), kind: classification.kind } : null;
    let decision = { state: "succeeded", next: 0 };
    if (classification?.kind === "content") {
      result = contentFilteredResult(capture, rec);
      error = null; // A moderation block is a completed outcome, not an operator task.
    }
    // Running items cannot be edited before this attempt settles.
    let attempts = item.attempts + 1,
      interruptions = item.interruptions,
      freeFailures = item.free_failures;
    if (error) {
      if (!classification.count) {
        attempts--;
        freeFailures++;
      }
      if (classification.kind === "interrupted") interruptions++;
      decision = decide(
        classification.kind,
        attempts,
        interruptions,
        now,
        capture.retryAfter || 0,
      );
      if (freeFailures >= 20) {
        decision = { state: "held", next: 0 };
        rec.message += "；连续免费重试达到 20 次，需人工处理";
      }
      if (classification.kind === "rate") {
        ctl.limited(attempt, this.inFlight(scope), checking, capture.retryAfter || 0, now);
      } else {
        ctl.unavailable(attempt, classification.kind, capture.retryAfter || 0, now);
      }
    } else {
      freeFailures = 0;
      ctl.succeeded(attempt, now);
    }
    this.s.tx(() => {
      this.s.run(
        "UPDATE attempts SET ended=?,state=?,counted=?,error=?,usage=?,cost=?,currency=?,request_id=?,partial=? WHERE id=?",
        now,
        error ? "failed" : "succeeded",
        classification && !classification.count ? 0 : 1,
        rec ? JSON.stringify(rec) : null,
        capture.usage ? JSON.stringify(capture.usage) : null,
        capture.cost ?? null,
        capture.currency ?? null,
        capture.requestId ?? null,
        error
          ? JSON.stringify({
              text: capture.partial || "",
              reasoning: capture.reasoning || "",
              ...(capture.logprobs ? { logprobs: capture.logprobs } : {}),
            })
          : null,
        id,
      );
      this.s.run(
        "UPDATE items SET state=?,attempts=?,interruptions=?,free_failures=?,next=?,error=?,result=? WHERE id=?",
        decision.state,
        attempts,
        interruptions,
        freeFailures,
        decision.next,
        error && rec ? JSON.stringify(rec) : null,
        result ? JSON.stringify(result) : null,
        item.id,
      );
      if (checking && !error)
        this.s.run(
          "UPDATE configs SET checked=1 WHERE job=? AND fingerprint=?",
          item.job,
          c.fingerprint,
        );
      if (checking && decision.state === "held")
        this.s.run(
          "UPDATE jobs SET state='preflight_blocked',error=? WHERE id=? AND state IN ('preflight', 'running')",
          JSON.stringify(rec),
          item.job,
        );
      chargeAttempt(this.s, item.job, c.body, capture, !error || classification.kind === "interrupted");
      if (attempt.single) finishSingle(this, item, error ? null : result);
      this.save(scope);
    }, { attemptJob: item.job });
    this.flights.remove(item.job, c.id);
  }
  jobAction(id, action) {
    this.s.requireDetails(id);
    const job = this.s.get("SELECT * FROM jobs WHERE id=?", id);
    if (!job) throw Error("Job 不存在");
    if (action === "pause") {
      this.s.run("UPDATE budget_risks SET approved=0 WHERE job=?", id);
      this.s.run("DELETE FROM single_runs WHERE job=? AND state='pending'", id);
      this.s.run("DELETE FROM auto_runs WHERE job=?", id);
      this.s.run(
        "UPDATE jobs SET state='paused' WHERE id=? AND state IN ('preflight','running','preflight_blocked','needs_attention')",
        id,
      );
    } else if (action === "complete") {
      // Finishing a drained, paused job must never authorize newly appended rows.
      const result = this.s.run(`UPDATE jobs SET state='completed',error=NULL WHERE id=? AND state='paused'
        AND NOT EXISTS(SELECT 1 FROM items WHERE job=? AND state NOT IN ('succeeded','skipped'))`, id, id);
      if (!result.changes) throw Error("仍有未完成的请求");
    } else if (action === "resume" || action === "continue") {
      if (job.state === "importing") throw Error("正在导入");
      if (this.s.get("SELECT 1 FROM online_retries WHERE job=?", id))
        throw Error("正在实时重试，请先暂停或等待重试结束");
      // A manual pause can outlive all of the final in-flight results.
      // Allow closing such a job without increasing its spending limit.
      if (this.s.get("SELECT 1 FROM items WHERE job=? AND state IN ('queued','waiting','held') LIMIT 1", id))
        assertBudget(this.s, id);
      if (this.s.get("SELECT 1 FROM single_runs WHERE job=? AND state!='done'", id))
        throw Error("请等待单条运行结束");
      if (this.s.get("SELECT 1 FROM native_batches WHERE job=? AND phase='uncertain'", id))
        throw Error("请先核对 Batch 提交状态并关联远端 ID，或确认放弃关联");
      for (const { provider } of this.s.all(`SELECT DISTINCT provider FROM native_batches WHERE
          job=? AND phase='pending' AND json_extract(error,'$.kind')='auth'`, id))
        if (!this.reloadCredentials(provider)) throw Error(keyVariable(provider) + " 未配置");
      const authItems = this.s.all(
        `SELECT i.id,c.body FROM items i JOIN configs c ON c.id=i.config
         WHERE i.job=? AND i.state='held' AND json_extract(i.error,'$.kind')='auth'`,
        id,
      );
      for (const provider of new Set(authItems.map(i => JSON.parse(i.body).provider))) {
        if (!this.reloadCredentials(provider))
          throw Error(`${keyVariable(provider)} 未配置，请在设置中添加密钥后恢复`);
      }
      this.s.tx(() => {
        this.s.run("DELETE FROM single_runs WHERE job=?", id);
        // Ordinary approval must not reset the provider window shared with
        // other jobs. Only the explicit release-waits action overrides it.
        this.s.run(`UPDATE native_batches SET next=0 WHERE job=? AND phase='pending'
          AND error IS NOT NULL AND (? OR json_extract(error,'$.kind')='auth')`, id, Number(action === "resume"));
        if (action === "resume") {
          const now = this.clock();
          const providers = this.s.all(
            `SELECT DISTINCT c.body FROM items i JOIN configs c ON c.id=i.config
             WHERE i.job=? AND i.state NOT IN ('succeeded','skipped')`, id,
          );
          for (const scope of new Set(providers.map(r => controlKey(JSON.parse(r.body))))) {
            const ctl = this.control(scope);
            ctl.resume(now);
            this.save(scope);
          }
          this.s.run(
            "UPDATE items SET next=0 WHERE job=? AND state IN ('queued','waiting') AND next<>0", id,
          );
        }
        for (const item of authItems) {
          this.s.run(
            "UPDATE items SET state='queued',attempts=0,interruptions=0,free_failures=0,next=0,error=NULL WHERE id=?",
            item.id,
          );
          this.s.run(
            "INSERT INTO actions(item,job,time,action,detail) VALUES(?,?,?,?,?)",
            item.id, id, this.clock(), "retry", JSON.stringify({ reason: "credentials_reloaded" }),
          );
        }
        const unchecked = this.s.get(
          "SELECT 1 FROM configs WHERE job=? AND checked=0 LIMIT 1", id,
        );
        this.s.run(
          "UPDATE jobs SET state=?,error=NULL WHERE id=?",
          unchecked ? "preflight" : "running", id,
        );
      });
    } else throw Error("未知操作");
    this.s.run(
      "INSERT INTO actions(job,time,action) VALUES(?,?,?)",
      id,
      this.clock(),
      action,
    );
  }
  // A confirmation only authorizes the reviewed scope. Check the current
  // selection before reloading credentials or mutating any requests.
  checkScope(job, count, { expectedCount, expectedJobState, expectedActionId }) {
    if (this.s.get("SELECT 1 FROM online_retries WHERE job=?", job.id))
      throw Error("正在实时重试，请先暂停或等待重试结束");
    if ((expectedCount !== undefined && count !== expectedCount) ||
        (expectedJobState !== undefined && job.state !== expectedJobState) ||
        (expectedActionId !== undefined && expectedActionId !==
          (this.s.get("SELECT id FROM actions WHERE job=? ORDER BY time DESC,id DESC LIMIT 1", job.id)?.id ?? null)))
      throw Error("任务或操作范围已变化，请刷新后重新确认");
  }
  itemAction(id, action, patch = {}, expected = {}) {
    const i = this.s.get("SELECT * FROM items WHERE id=?", id);
    if (!i) throw Error("条目不存在");
    if ((expected.jobId !== undefined && expected.jobId !== i.job) ||
        (expected.expectedState !== undefined && expected.expectedState !== i.state))
      throw Error("请求已变化，请刷新后重新确认");
    if (i.state === "running") throw Error("在途请求不可修改，请等待完成");
    if (!["held", "waiting", "skipped"].includes(i.state))
      throw Error("只能处置挂起、等待或跳过的条目");
    if (!["retry", "skip"].includes(action)) throw Error("未知操作");
    const job = this.s.get("SELECT * FROM jobs WHERE id=?", i.job);
    this.checkScope(job, 1, expected);
    const replacement = patch.config && validateConfig(patch.config);
    if (replacement) checkModelEdit(this.s, i.job, new Set([i.config]), 1, replacement);
    if (action === "retry" && JSON.parse(i.error || "null")?.kind === "auth") {
      const config = replacement || JSON.parse(
        this.s.get("SELECT body FROM configs WHERE id=?", i.config).body,
      );
      if (!this.reloadCredentials(config.provider))
        throw Error(`${keyVariable(config.provider)} 未配置，请配置密钥后重试`);
    }
    this.s.tx(() => {
      let cid = i.config,
        input = i.input;
      if (replacement) {
        const conf = canonical(replacement);
        preserveCharges(this.s, [i]);
        cid = randomUUID();
        this.s.run(
          "INSERT INTO configs(id,job,batch,fingerprint,body) VALUES(?,?,?,?,?)",
          cid,
          i.job,
          `manual-${cid}`,
          createHash("sha256").update(conf).digest("hex"),
          conf,
        );
      }
      if (patch.prompt !== undefined) {
        const q = JSON.parse(input);
        delete q.messages;
        q.prompt = patch.prompt;
        input = JSON.stringify(validateQuery(q));
      }
      this.s.run(
        "UPDATE items SET state=?,attempts=0,interruptions=0,free_failures=0,next=0,error=NULL,config=?,input=? WHERE id=?",
        action === "skip" ? "skipped" : "queued",
        cid,
        input,
        id,
      );
      this.s.run(
        "DELETE FROM configs WHERE id=? AND NOT EXISTS(SELECT 1 FROM items WHERE config=?)",
        i.config,
        i.config,
      );
      this.s.run(
        "INSERT INTO actions(item,job,time,action,detail) VALUES(?,?,?,?,?)",
        id,
        i.job,
        this.clock(),
        action,
        JSON.stringify(patch),
      );
      if (
        action === "retry" &&
        ["preflight_blocked", "needs_attention", "completed"].includes(
          job.state,
        )
      )
        this.s.run(
          "UPDATE jobs SET state=?,error=NULL WHERE id=?",
          job.state === "preflight_blocked" ? "preflight" : "running",
          i.job,
        );
      if (action === "skip") this.finishResolvedJob(i.job);
    });
  }
  finishResolvedJob(jobId) {
    if (!this.s.get(
      "SELECT 1 FROM items WHERE job=? AND state NOT IN ('succeeded','skipped') LIMIT 1", jobId,
    ))
      this.s.run(
        "UPDATE jobs SET state='completed',error=NULL WHERE id=? AND state NOT IN ('paused','importing')", jobId,
      );
  }
  bulkAction(jobId, body = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some(key => !["action", "ids", "state", "batch", "runOne",
          "expectedCount", "expectedJobState", "expectedActionId"].includes(key)))
      throw Error("批量处置仅接受 action 和 ids / state 范围，不支持修改配置");
    const { action, ids, state, batch, runOne = false } = body;
    if (typeof runOne !== "boolean" ||
        (runOne && (action !== "retry" || !Array.isArray(ids) || ids.length !== 1)))
      throw Error("请指定单条运行失败的请求");
    if (batch !== undefined && (typeof batch !== "string" || !batch || ids !== undefined))
      throw Error("批次筛选需要指定状态");
    if (!["retry", "skip"].includes(action)) throw Error("批量操作仅支持 retry / skip");
    if ((ids !== undefined) === (state !== undefined))
      throw Error("请选择 ids 或 state 其中一种批量范围");
    const eligible = ["held", "waiting", "skipped"];
    if (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.length > 1000 ||
        !ids.every(id => Number.isSafeInteger(id) && id > 0) || new Set(ids).size !== ids.length))
      throw Error("ids 必须是 1–1000 个不重复的正整数");
    if (state !== undefined && !eligible.includes(state))
      throw Error("批量筛选仅支持 held / waiting / skipped");
    return this.s.tx(() => {
      const job = this.s.get("SELECT * FROM jobs WHERE id=?", jobId);
      if (!job) throw Error("Job 不存在");
      const rows = this.s.all(
        `SELECT i.id,i.state,i.error,c.body FROM items i JOIN configs c ON c.id=i.config
         WHERE i.job=? AND ${ids !== undefined ? `i.id IN (${ids.map(() => "?").join(",")})` : "i.state=?"}${batch ? " AND c.batch=?" : ""}`,
        jobId, ...(ids !== undefined ? ids : [state]), ...(batch ? [batch] : []),
      );
      if (ids !== undefined && rows.length !== ids.length)
        throw Error("所选条目不存在或不属于当前 Job；未执行批量操作");
      this.checkScope(job, rows.length, body);
      if (runOne && (job.state !== "paused" || rows[0].state !== "held" ||
          !this.s.get("SELECT 1 FROM single_runs WHERE job=? AND item=? AND state='done'", jobId, ids[0]) ||
          this.s.get("SELECT 1 FROM items WHERE job=? AND state='held' AND id!=? LIMIT 1", jobId, ids[0])))
        throw Error("单条重试要求任务已暂停，且仅该请求挂起");
      if (rows.some(row => !eligible.includes(row.state)))
        throw Error("所选条目包含执行中、已成功或排队项；请刷新后重新选择，未执行批量操作");
      if (action === "retry") {
        const providers = new Set(rows.filter(row => JSON.parse(row.error || "null")?.kind === "auth")
          .map(row => JSON.parse(row.body).provider));
        for (const provider of providers)
          if (!this.reloadCredentials(provider))
            throw Error(`${keyVariable(provider)} 未配置；批量重试未执行`);
      }
      for (const row of rows) {
        this.s.run(
          "UPDATE items SET state=?,attempts=0,interruptions=0,free_failures=0,next=0,error=NULL WHERE id=?",
          action === "retry" ? "queued" : "skipped", row.id,
        );
        this.s.run(
          "INSERT INTO actions(item,job,time,action,detail) VALUES(?,?,?,?,?)",
          row.id, jobId, this.clock(), action, JSON.stringify({ bulk: true }),
        );
      }
      if (rows.length && action === "retry" &&
          ["preflight_blocked", "needs_attention", "completed"].includes(job.state))
        this.s.run("UPDATE jobs SET state=?,error=NULL WHERE id=?",
          job.state === "preflight_blocked" ? "preflight" : "running", jobId);
      if (rows.length && action === "skip") this.finishResolvedJob(jobId);
      if (runOne) this.runOne(jobId, ids[0]);
      return { count: rows.length };
    });
  }
  deleteJob(jobId) {
    assertDeletable(this, jobId);
    this.s.tx(() => {
      retainTaskCharges(this.s, jobId);
      this.s.run("DELETE FROM actions WHERE job=?", jobId);
      this.s.run("DELETE FROM items WHERE job=?", jobId);
      this.s.run("DELETE FROM configs WHERE job=?", jobId);
      this.s.run("DELETE FROM jobs WHERE id=?", jobId);
    });
  }
  batchOperate(jobId, body = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw Error("无效请求体");
    const { action, ids, state, batch } = body;
    if (action !== "patch_config")
      throw Error("不支持的批量操作");
    if (
      ids !== undefined &&
      (!Array.isArray(ids) ||
        !ids.length ||
        ids.length > 1000 ||
        !ids.every((id) => Number.isSafeInteger(id) && id > 0) ||
        new Set(ids).size !== ids.length)
    )
      throw Error("ids 必须是 1–1000 个不重复的正整数");
    if (batch !== undefined && (typeof batch !== "string" || !batch))
      throw Error("batch 无效");

    const shouldRetry = body.retry === undefined ? true : body.retry;
    if (typeof shouldRetry !== "boolean") throw Error("retry 必须是 boolean");
    if (ids !== undefined && (state !== undefined || batch !== undefined))
      throw Error("传了 ids 时不能同时指定 state 或 batch");
    const editableStates = ["queued", "held", "waiting", "skipped"];
    if (state !== undefined && !editableStates.includes(state))
      throw Error("state 仅支持 queued / held / waiting / skipped");
    const validated = validateConfig(body.config);
    const confBody = canonical(validated);
    const fingerprint = createHash("sha256").update(confBody).digest("hex");

    return this.s.tx(() => {
      const job = this.s.get("SELECT * FROM jobs WHERE id=?", jobId);
      if (!job) throw Error("Job 不存在");
      if (job.state === "importing") throw Error("正在导入");
      let rows;
      if (ids !== undefined) {
        rows = this.s.all(
          `SELECT i.id,i.state,i.error,i.config,c.batch AS batch_name
           FROM items i JOIN configs c ON c.id=i.config
           WHERE i.job=? AND i.id IN (${ids.map(() => "?").join(",")})`,
          jobId,
          ...ids,
        );
        if (rows.length !== ids.length)
          throw Error("所选条目不存在或不属于当前 Job；未执行批量修改");
        if (rows.some((r) => !editableStates.includes(r.state)))
          throw Error("所选条目包含执行中或已成功项；请刷新后重新选择，未执行批量修改");
      } else {
        const targetStates = state !== undefined ? [state] : ["queued", "held", "waiting"];
        const conds = ["i.job=?", `i.state IN (${targetStates.map(() => "?").join(",")})`];
        const params = [jobId, ...targetStates];
        if (batch !== undefined) {
          conds.push("c.batch=?");
          params.push(batch);
        }
        rows = this.s.all(
          `SELECT i.id,i.state,i.error,i.config,c.batch AS batch_name
           FROM items i JOIN configs c ON c.id=i.config
           WHERE ${conds.join(" AND ")}`,
          ...params,
        );
      }
      this.checkScope(job, rows.length, body);
      if (!rows.length) return { count: 0 };

      const pending = this.s.get("SELECT item FROM single_runs WHERE job=? AND state='pending'", jobId);
      if (pending && rows.some(row=>row.id === pending.item))
        throw Error("单条请求正在排队，请先暂停再修改配置");
      const byOldConfig = new Map();
      for (const r of rows) {
        let group = byOldConfig.get(r.config);
        if (!group) {
          group = { batchName: r.batch_name, items: [] };
          byOldConfig.set(r.config, group);
        }
        group.items.push(r);
      }
      checkModelEdit(this.s, jobId, byOldConfig, rows.length, validated);
      if (
        shouldRetry &&
        rows.some((r) => JSON.parse(r.error || "null")?.kind === "auth") &&
        !this.reloadCredentials(validated.provider)
      )
        throw Error(`${keyVariable(validated.provider)} 未配置；批量修改未执行`);
      preserveCharges(this.s, rows);

      const targetConfigId = new Map();
      for (const [oldCid, group] of byOldConfig) {
        const totalInOld = this.s.get("SELECT count(*) AS n FROM items WHERE config=?", oldCid).n;
        if (totalInOld === group.items.length) {
          this.s.run(
            "UPDATE configs SET fingerprint=?,body=?,checked=0 WHERE id=?",
            fingerprint,
            confBody,
            oldCid,
          );
          targetConfigId.set(oldCid, oldCid);
        } else {
          const newCid = randomUUID();
          const baseBatch = group.batchName.replace(/#[0-9a-f]{6}$/, "");
          const newBatch = `${baseBatch}#${newCid.slice(0, 6)}`;
          this.s.run(
            "INSERT INTO configs(id,job,batch,fingerprint,body,checked) VALUES(?,?,?,?,?,0)",
            newCid,
            jobId,
            newBatch,
            fingerprint,
            confBody,
          );
          targetConfigId.set(oldCid, newCid);
        }
      }

      const reviveSkipped = ids !== undefined || state === "skipped";
      let hasQueued = false;
      for (const row of rows) {
        const newCid = targetConfigId.get(row.config);
        const resetToQueue =
          shouldRetry &&
          (row.state === "held" ||
            row.state === "waiting" ||
            (reviveSkipped && row.state === "skipped"));
        if (resetToQueue) {
          this.s.run(
            "UPDATE items SET state='queued',attempts=0,interruptions=0,free_failures=0,next=0,error=NULL,config=? WHERE id=?",
            newCid,
            row.id,
          );
          hasQueued = true;
        } else {
          if (row.state === "queued") hasQueued = true;
          this.s.run("UPDATE items SET config=? WHERE id=?", newCid, row.id);
        }
        this.s.run(
          "INSERT INTO actions(item,job,time,action,detail) VALUES(?,?,?,?,?)",
          row.id,
          jobId,
          this.clock(),
          shouldRetry ? "bulk_patch_retry" : "bulk_patch_config",
          JSON.stringify({ batch: row.batch_name, config: validated }),
        );
      }

      for (const oldCid of byOldConfig.keys())
        this.s.run(
          "DELETE FROM configs WHERE id=? AND NOT EXISTS(SELECT 1 FROM items WHERE config=?)",
          oldCid,
          oldCid,
        );

      if (
        hasQueued &&
        ["preflight_blocked", "needs_attention", "completed"].includes(job.state)
      ) {
        const unchecked = this.s.get(
          "SELECT 1 FROM configs WHERE job=? AND checked=0 LIMIT 1",
          jobId,
        );
        this.s.run(
          "UPDATE jobs SET state=?,error=NULL WHERE id=?",
          unchecked ? "preflight" : "running",
          jobId,
        );
      }
      return { count: rows.length };
    });
  }
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const a of this.active.values())
      a.abort.abort(
        Object.assign(Error("服务关闭，结果不确定"), { name: "TimeoutError" }),
      );
    await this.batches.stop();
    while (this.active.size) await new Promise((r) => setTimeout(r, 20));
  }
}
