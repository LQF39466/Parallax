import { confirmTask, reviewBudgetRisk, riskCaption } from "./authorize.js";
import { $, h, icon, fmtN, button, api, post, money, sum, toast, fail } from "./ui.js";
import { family, providerName } from "./families.js";
import { showTaskMenu } from "./task-menu.js";
import { amount } from "./billing.js";
import { editTaskBudget } from "./shared-budget.js";
export { editTaskBudget, taskBill } from "./shared-budget.js";

export const taskLink = (id) => "#task/" + encodeURIComponent(id);
export function aggregate(jobs) {
  const result = {
    counts: {},
    cost: {},
    inputTokens: 0,
    outputTokens: 0,
    concludedAttempts: 0,
    billedAttempts: 0,
  };
  for (const j of jobs) {
    for (const k of ["counts", "cost"])
      for (const [name, n] of Object.entries(j[k])) result[k][name] = (result[k][name] || 0) + n;
    for (const k of [
      "inputTokens",
      "outputTokens",
      "concludedAttempts",
      "billedAttempts",
      "cacheReadTokens",
      "cacheWriteTokens",
    ])
      if (j[k] != null) result[k] = (result[k] ?? 0) + j[k];
  }
  return result;
}

// The first member in the sorted stream determines a group's priority.
// Keep direct access to each exception even in the grouped overview.
export function grouped(jobs, sidebar = false, active = null) {
  const groups = new Map(),
    ordered = [];
  for (const j of jobs) {
    if (!j.taskId) {
      ordered.push(j);
      continue;
    }
    if (!groups.has(j.taskId)) {
      const group = {
        id: j.taskId,
        name: j.taskName,
        children: [],
        state: j.state,
        created: j.created,
        single: j.single,
        budgetBlocked: j.budgetBlocked,
      };
      groups.set(j.taskId, group);
      ordered.push(group);
    }
    groups.get(j.taskId).children.push(j);
  }
  for (const group of groups.values()) group.counts = aggregate(group.children).counts;
  return ordered.flatMap((j) => (j.children && (!sidebar || j.id === active) ? [j, ...j.children] : [j]));
}
export function taskScope(data, id) {
  const jobs = data.jobs.filter((j) => j.taskId === id);
  const ids = new Set(jobs.map((j) => j.id));
  const subset = (list) => Object.fromEntries(Object.entries(list || {}).filter(([key]) => ids.has(key)));
  return {
    taskId: id,
    jobs,
    totals: aggregate(jobs),
    status: { ...data.status, controls: {} },
    activity: subset(data.activity),
    activityFailed: subset(data.activityFailed),
  };
}

// Estimate only the next dispatch. The shared balance already includes the
// samples and completed work of every model, including deselected models.
const incremental = (c) => Math.max(0, c.projected - c.spent);
const incrementalLabel = (c) => (c.projected == null ? "费用未知" : "预计新增 " + amount(c, incremental(c)));
const overCap = (c) => c.limit != null && c.projected > c.limit * (1 + 1e-11);

function selectionCost(rows, budget) {
  const costs = Object.create(null);
  let unknown = 0;
  for (const c of rows) {
    if (c.projected == null) unknown++;
    else costs[c.currency] = (costs[c.currency] || 0) + incremental(c);
  }
  const remaining = budget && Math.max(0, budget.limit - budget.spent);
  const over = budget && costs[budget.currency] + budget.spent > budget.limit * (1 + 1e-11);
  const text = [
    Object.keys(costs).length > 0 && (unknown ? "已知新增 " : "预计新增 ") + money(costs),
    unknown > 0 && fmtN(unknown) + " 个模型费用未知",
    rows.length > 0 &&
      budget &&
      (over
        ? "预计超出 " + amount(budget, costs[budget.currency] - remaining)
        : "共享余额 " + amount(budget, remaining)),
  ]
    .filter(Boolean)
    .join(" · ");
  return { text, warning: !!(over || unknown || rows.some(overCap)) };
}

let key, request, updateBalance;
const selections = new Map();
const choiceKey = (c) => [c.id, c.actionId, c.sample?.id, !!c.resume].join("/");
export function clearTask() {
  selections.clear();
  request?.abort();
  key = updateBalance = null;
  $("task-tools").hidden = $("task-review").hidden = true;
  $("task-tools").replaceChildren();
  $("task-review").replaceChildren();
}
export function showTask(id, jobs) {
  const title = jobs[0]?.taskName || "评测任务";
  $("title").textContent = $("title").title = title;
  document.title = title + " · Parallax";
  const active = jobs.some(
    (j) => ["running", "preflight"].includes(j.state) || ["pending", "running"].includes(j.single?.state),
  );
  const url = "/api/tasks/" + encodeURIComponent(id);
  const tools = $("task-tools");
  const warning = jobs.find((j) => j.budgetRisk);
  tools.hidden = !jobs.length;
  if (!tools.childElementCount)
    tools.append(
      button(
        "全部暂停",
        async () => {
          const result = await post(url + "/pause");
          toast(`已暂停 ${result.count} 个模型，在途请求仍会返回`);
        },
        "btn glass",
        "pause",
      ),
      button("核对预算", () => reviewBudgetRisk(tools.dataset.risk), "btn glass risk-action", "cost"),
      h("button", { class: "icon glass", "aria-label": "更多操作", "aria-haspopup": "dialog" }, icon("more")),
    );
  const [pause, risk, more] = tools.children;
  pause.hidden = !active;
  risk.hidden = active || !warning;
  more.onclick = () => showTaskMenu({ id, name: title, children: jobs }, more);
  if (warning) {
    tools.dataset.risk = warning.id;
    risk.title = warning.name + " · " + riskCaption(warning.budgetRisk);
  }
  const review = $("task-review");
  let budget = jobs[0]?.taskBudget;
  const pending = jobs.filter(
    (j) => j.state === "paused" && j.counts.queued && !j.budgetBlocked && !j.counts.held && !j.counts.running,
  );
  const signature = JSON.stringify([
    id,
    warning?.id,
    budget?.currency,
    budget?.limit,
    pending.map((j) => [
      j.id,
      j.lastActivity,
      j.counts,
      j.single,
      j.estimated,
      j.budgetLimit,
      j.budgetCurrency,
      j.spent,
      j.projected,
      j.unknown,
    ]),
  ]);
  if (key === signature) return updateBalance?.(budget);
  updateBalance = null;
  key = signature;
  request?.abort();
  review.hidden = !pending.length || !review.childElementCount;
  if (!pending.length) {
    review.replaceChildren();
    return;
  }
  review.inert = true;
  request = new AbortController();
  const { signal } = request;
  api(url + "/review", { signal })
    .then((choices) => {
      if (signal.aborted) return;
      if (!choices.length) {
        review.hidden = true;
        review.replaceChildren();
        return;
      }
      // Respect explicit exclusions across SSE updates. A late result must
      // never join a user's existing selection without a click.
      const selected = new Set(
        choices
          .filter(
            (c) =>
              selections.get(choiceKey(c)) ??
              (!warning && !selections.size && c.sample && !c.batch && !c.resume),
          )
          .map((c) => c.id),
      );
      const estimate = h("small", { class: "review-estimate", "aria-live": "polite" });
      const paused = choices.every((c) => c.resume);
      const checks = new Map();
      const toggle =
        paused &&
        choices.length > 1 &&
        button(
          "全选",
          () => {
            const all = selected.size !== choices.length;
            for (const [id, check] of checks) {
              check.checked = all;
              if (all) selected.add(id);
              else selected.delete(id);
            }
            sync(true);
          },
          "link",
        );
      const sameInput =
        choices.length > 1 &&
        choices.every(
          (c) => c.sample?.input && !c.sample.clipped && c.sample.input === choices[0].sample.input,
        );
      const run = button(
        "",
        async () => {
          const rows = choices.filter((c) => selected.has(c.id));
          if (!rows.length) return;
          const resume = rows.every((c) => c.resume);
          if (!(await confirmTask(title, rows, budget))) return;
          if (signal.aborted) return toast("模型或预算已变化，请重新核对");
          run.disabled = true;
          try {
            await post(url + "/run", {
              choices: rows.map(
                ({ id, sample, remaining, actionId, currency, limit, taskLimit, projected, resume }) => ({
                  id,
                  item: sample?.id ?? null,
                  remaining,
                  actionId,
                  currency,
                  limit,
                  taskLimit,
                  resume: !!resume,
                  projected,
                }),
              ),
            });
            if (!signal.aborted) review.hidden = true;
            toast(resume ? "已恢复运行" : "已开始全量运行");
          } catch (e) {
            if (!signal.aborted) {
              key = null;
              showTask(id, jobs);
            }
            throw e;
          }
        },
        "btn sm primary",
        "play",
      );
      function syncCost() {
        const { text, warning } = selectionCost(
          choices.filter((c) => selected.has(c.id)),
          budget,
        );
        if (estimate.textContent !== text) estimate.textContent = text;
        estimate.classList.toggle("cool", warning);
      }
      function sync(edited = false) {
        if (edited) for (const item of choices) selections.set(choiceKey(item), selected.has(item.id));
        if (toggle) toggle.textContent = selected.size === choices.length ? "取消全选" : "全选";
        const action = paused ? "继续已选" : "运行已选";
        run.replaceChildren(icon("play"), selected.size ? action + " · " + selected.size : action);
        run.disabled = !selected.size;
        syncCost();
      }
      updateBalance = (latest) => {
        if (budget?.spent === latest?.spent) return;
        budget = latest;
        syncCost();
      };
      sync();
      review.replaceChildren(
        h(
          "section",
          { class: "surface review-models" },
          h("header", {}, h("h2", {}, paused ? "已暂停模型" : "核对模型"), toggle, estimate, run),
          sameInput && h("p", { class: "common-prompt" }, choices[0].sample.input),
          h(
            "div",
            { class: "review-grid" },
            choices.map((c) => {
              const check = h("input", {
                type: "checkbox",
                "aria-label": "选择 " + providerName(c.provider) + " " + c.model,
                checked: selected.has(c.id),
                onchange: () => {
                  if (check.checked) selected.add(c.id);
                  else selected.delete(c.id);
                  sync(true);
                },
              });
              if (toggle) checks.set(c.id, check);
              return h(
                "label",
                { class: "model-preview" },
                h(
                  "span",
                  { class: "row" },
                  family(c.model, c.provider) || icon("model"),
                  h("b", { class: "ellipsis", title: c.model }, c.model),
                  check,
                ),
                h(
                  "small",
                  { class: "ellipsis" },
                  providerName(c.provider) +
                    " · 剩余 " +
                    fmtN(c.remaining) +
                    " 条" +
                    (c.batch ? " · 含原生 Batch" : ""),
                ),
                !sameInput && c.sample && h("span", { class: "clamp" }, c.sample.input || "多模态输入"),
                h(
                  "div",
                  { class: "preview-output" },
                  c.sample?.output ||
                    (c.resume && c.spent > 0
                      ? "已核算 " + amount(c, c.spent)
                      : c.resume
                        ? "已暂停"
                        : c.batch
                          ? "提交前确认"
                          : "尚未单条运行"),
                ),
                h(
                  "small",
                  { class: overCap(c) ? "cool" : "" },
                  incrementalLabel(c),
                  overCap(c) && " · 预计超出模型上限",
                ),
              );
            }),
          ),
        ),
      );
      review.hidden = review.inert = false;
    })
    .catch((e) => {
      if (!signal.aborted) {
        review.hidden = true;
        key = null;
        fail(e);
      }
    });
}

export function thinkingLabel(t) {
  if (t == null) return "默认";
  if (t === "off" || t.enabled === false) return "关闭";
  if (typeof t === "string") return t;
  return [t.effort, t.budget && fmtN(t.budget) + " Token"].filter(Boolean).join(" · ") || "开启";
}
export function configStrip(job, show) {
  const configs = job.batches.map((b) => b.config);
  const distinct = (fn) => [...new Set(configs.map(fn))];
  const models = distinct((c) => c.model),
    providers = distinct((c) => c.provider),
    efforts = distinct((c) => thinkingLabel(c.thinking));
  const limits = distinct((c) => c.maxOutputTokens),
    modes = distinct((c) => (c.execution === "batch" ? "原生 Batch" : "实时"));
  const name = models.length > 1 ? models.length + " 个模型" : models[0];
  const chip = (text, cls = "", symbol) =>
    h("span", { class: "config-chip " + cls }, symbol && icon(symbol), text);
  const provider = providers.map(providerName).join(" / ");
  const header = h(
    "button",
    { class: "identity", title: provider + " · " + models.join(" / ") + " · 查看配置", onclick: show },
    family(models[0], providers[0]) || icon("model"),
    h("b", { class: "ellipsis" }, job.taskId ? provider : name),
    !job.taskId && h("span", { class: "provider-label ellipsis" }, provider),
    icon("right"),
  );
  const parent =
    job.taskId &&
    h(
      "a",
      { href: taskLink(job.taskId), class: "task-back ellipsis", title: job.taskName },
      icon("layers"),
      h("span", { class: "ellipsis" }, job.taskName),
    );
  return [
    parent,
    header,
    chip(modes.join(" / ")),
    chip("思考 " + (efforts.length > 1 ? "多档" : efforts[0]), "effort", "thought"),
    job.taskBudget &&
      button(
        "共享上限 " + amount(job.taskBudget, job.taskBudget.limit),
        () => editTaskBudget(job.taskId),
        "config-chip switch-config",
        "cost",
      ),
    limits.length === 1 && limits[0] != null && chip("输出上限 " + fmtN(limits[0]), "limit"),
    configs.length > 1 && button(configs.length + " 组配置", show, "config-chip switch-config", "settings"),
  ].filter(Boolean);
}
