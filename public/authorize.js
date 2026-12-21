import { $, h, icon, button, confirmAction, money, fmtN, api, path, post, refresh, toast } from "./ui.js";
import { family, providerName } from "./families.js";
import { editBudget } from "./billing.js";
import { editTaskBudget } from "./shared-budget.js";

const cost = (b, n) => money({ [b.currency]: n }, 6);
const taskName = (job) => job.taskName || job.name || job.id;
const modelKey = ({ provider, model, execution = "online" }) => JSON.stringify([provider, model, execution]);
const total = (rows) => rows.reduce((sum, r) => sum + r.count, 0);
const notice = (text, symbol = "cost") =>
  text && h("div", { class: "auth-note" }, icon(symbol), h("span", {}, text));
const stat = (title, value, unit) =>
  h("div", {}, h("small", {}, title), h("strong", {}, value, unit && h("em", {}, unit)));
const tag = (text) => h("span", { class: "auth-tag" }, text);

function modelLine(row, multiple = false, scale = 0) {
  const over = row.limit != null && row.projected > row.limit * (1 + 1e-11);
  const subtitle = [
    providerName(row.provider),
    row.mode,
    row.resume && "继续",
    row.limit != null && "上限 " + cost(row, row.limit),
  ]
    .filter(Boolean)
    .join(" · ");
  return h(
    "div",
    { class: "auth-model" },
    family(row.model, row.provider) || icon("model"),
    h(
      "div",
      {},
      h("b", {}, row.model),
      h("small", { class: over ? "cool" : "" }, subtitle, over && " · 预计超限"),
    ),
    multiple && h("span", {}, fmtN(row.count) + " 条"),
    multiple &&
      h(
        "span",
        { class: "auth-cost" },
        row.added == null ? "费用未知" : cost(row, row.added),
        scale > 0 &&
          row.added != null &&
          h(
            "span",
            { class: "auth-share", "aria-hidden": "true" },
            h("i", { style: "width:" + 100 * (row.added / scale) + "%" }),
          ),
      ),
  );
}

function allowance(title, b, added) {
  if (b?.limit == null) return null;
  const available = Math.max(0, b.limit - b.spent);
  const over = added != null && b.spent + added > b.limit * (1 + 1e-11);
  const size = (n) => Math.min(100, (100 * n) / b.limit) + "%";
  const used = size(b.spent);
  return h(
    "section",
    { class: "auth-cap" + (over ? " over" : "") },
    h(
      "div",
      {},
      h("b", {}, title + " " + cost(b, b.limit)),
      h("span", {}, over ? "预计超出 " + cost(b, added - available) : "当前剩余 " + cost(b, available)),
    ),
    h(
      "div",
      {
        class: "auth-meter",
        title: "已核算 " + cost(b, b.spent) + (added == null ? "" : " · 预计新增 " + cost(b, added)),
      },
      h("i", { style: "width:" + used }),
      added != null && h("i", { style: "width:" + size(Math.min(available, added)) }),
    ),
  );
}

// Each price card and progress meter covers only the rows being authorized.
// Costs are never converted or extrapolated between providers or Batch modes.
function confirmRun({ name, rows, title, action, scope, budget, shared, item, cooldown, release, native }) {
  const prices = Object.create(null);
  let unknown = 0;
  for (const row of rows) {
    if (row.added == null) unknown++;
    else prices[row.currency] = (prices[row.currency] || 0) + row.added;
  }
  const currencies = Object.keys(prices);
  const known = currencies.length > 0;
  const limited = budget?.limit != null || shared != null || rows.some((r) => r.limit != null);
  const extra = (b) => (unknown ? null : prices[b?.currency]);
  const warning = limited
    ? "预计超支时暂停新请求，在途请求" + (native ? "和已提交的 Batch" : "") + "仍可能计费。"
    : item
      ? "本次请求可能计费，完成后暂停。"
      : native
        ? "请求可能计费，暂停不影响已提交的 Batch。"
        : "新请求可能产生费用。";
  const many = rows.length > 1;
  const price = known ? money(prices, 6) : "费用未知";
  const scale = currencies.length === 1 ? prices[currencies[0]] : 0;
  const stats = h(
    "div",
    { class: "auth-stats", title: "按同平台、模型和执行方式的历史均价估算" },
    stat("请求量", fmtN(total(rows)), "条"),
    stat(unknown && known ? "已知新增" : "预计新增", price),
  );
  const content = h(
    "div",
    { class: "authorization" },
    h("div", { class: "auth-path" }, h("b", { title: name }, name), scope && tag(scope)),
    stats,
    h(
      "section",
      { class: "auth-lines" },
      rows.map((r) => modelLine(r, many, scale)),
    ),
    item &&
      h(
        "div",
        { class: "auth-item" },
        h("small", {}, "样本 ID", h("code", {}, item.query_id)),
        item.inputPreview && h("p", { class: "clamp" }, item.inputPreview),
      ),
    allowance(shared ? "模型上限" : "预算上限", budget, extra(budget)),
    allowance("共享上限", shared, extra(shared)),
    h(
      "div",
      { class: "auth-notes" },
      unknown > 0 && known && notice(fmtN(unknown) + " 项费用未知", "attention"),
      budget?.unknown > 0 && notice("部分历史费用未核算", "attention"),
      release
        ? notice("解除共享通道冷却和当前任务的重试等待。", "clock")
        : cooldown && notice("冷却和重试等待结束后继续。", "clock"),
      notice(warning),
    ),
  );
  return confirmAction(title, content, action, { symbol: item ? "single" : release ? "clock" : "play" });
}

export function confirmTask(name, selected, shared) {
  const rows = selected.map((r) => ({
    ...r,
    count: r.remaining,
    mode: r.batch ? "含原生 Batch" : "实时",
    added: r.projected == null ? null : Math.max(0, r.projected - r.spent),
  }));
  const resume = rows.every((r) => r.resume);
  return confirmRun({
    name,
    rows,
    shared,
    native: rows.some((r) => r.batch),
    title: resume ? "继续运行" : "运行所选模型",
    action: resume ? "继续运行" : "全量运行",
    scope: fmtN(rows.length) + " 个模型",
  });
}

function projectedRow(config, count, budget, rates) {
  const group = rates.get(modelKey(config));
  const added = !count
    ? 0
    : group?.samples && !group.unknown
      ? ((group.reported + group.estimated) / group.samples) * count
      : null;
  return {
    provider: config.provider,
    model: config.model,
    mode: config.execution === "batch" ? "原生 Batch" : "实时",
    currency: budget.currency,
    count,
    added,
  };
}

const observations = (b) => new Map(b.breakdown.map((r) => [modelKey(r), r]));

export function confirmSingle(job, item, batch) {
  const budget = job.budget;
  const config = item.configBody || { provider: item.provider, model: item.model };
  return confirmRun({
    title: "单条运行",
    action: "单条运行",
    name: taskName(job),
    scope: batch?.batch || item.batch,
    item,
    budget,
    shared: job.taskBudget,
    rows: [projectedRow(config, 1, budget, observations(budget))],
  });
}

export function confirmJob(job, { release, cooldown }) {
  const budget = job.budget;
  const rates = observations(budget);
  const auth = new Map(
    job.errorGroups
      .filter((g) => g.state === "held" && g.error.kind === "auth")
      .map((g) => [g.config_id, g.count]),
  );
  const groups = new Map();
  for (const { config, counts, id } of job.batches) {
    const key = modelKey(config);
    const count = (counts.queued || 0) + (counts.waiting || 0) + (auth.get(id) || 0);
    if (!groups.has(key)) groups.set(key, { config, count: 0 });
    groups.get(key).count += count;
  }
  const waiting = [...groups.values()].filter((g) => g.count);
  const rows = (waiting.length ? waiting : [...groups.values()]).map(({ config, count }) =>
    projectedRow(config, count, budget, rates),
  );
  const action = release ? "解除等待" : "全量运行";
  return confirmRun({
    name: taskName(job),
    title: action,
    action,
    rows,
    budget,
    shared: job.taskBudget,
    scope: fmtN(job.batches.length) + " 个批次",
    native: job.batches.some((b) => b.config.execution === "batch"),
    release,
    cooldown: cooldown || job.counts.waiting > 0,
  });
}

function retryRates({ batch, online }) {
  if (!batch && !online) return null;
  const cell = (rate, field) => h("td", {}, rate?.[field] == null ? "—" : cost(rate, rate[field]));
  const fields = [["input", "输入"], ["output", "输出"], ["cacheRead", "缓存命中"], ["cacheWrite", "缓存写入"]];
  return h(
    "table",
    { class: "retry-rates" },
    h("thead", {}, h("tr", {}, ["每百万 Token", "Batch", "实时 API"].map((label) => h("th", {}, label)))),
    h("tbody", {}, fields
      .filter(([key]) => batch?.[key] != null || online?.[key] != null)
      .map(([key, label]) => h("tr", {}, h("th", { scope: "row" }, label), cell(batch, key), cell(online, key)))),
  );
}

function retryWarning({ batch, online }) {
  if (!online) return "实时单价未知，可能高于 Batch。重试另计费。";
  if (!batch) return "Batch 单价未知。本次按实时单价另行计费。";
  if (batch.currency === online.currency && batch.input > 0 && batch.output > 0) {
    const ratio = online.input / batch.input;
    if (ratio > 1 && ratio === online.output / batch.output && Number.isFinite(ratio)) {
      const multiple = ratio.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
      if (multiple !== "1") return "输入和输出单价约为 Batch 的 " + multiple + " 倍。重试另计费。";
    }
  }
  return "本次按实时单价另行计费，原 Batch 费用保留。";
}

export async function retryOnline(job, scope, count, { active, onApplied, patch, mixed, sample } = {}) {
  const url = path(job.id) + "/retry-online";
  const body = {
    ...scope, ...patch, expectedJobState: job.state, expectedActionId: job.actionId, expectedCount: count,
  };
  const plan = await post(url, body);
  if (active && !active()) return;
  const changes = [
    patch?.prompt !== undefined && "输入已修改",
    patch?.config && "配置已修改",
    patch?.maxOutputTokens && "输出上限 " + fmtN(patch.maxOutputTokens) + " Token",
  ].filter(Boolean);
  const context = h(
    "div",
    { class: "authorization" },
    h("div", { class: "auth-path" }, h("b", {}, taskName(job)), tag(fmtN(count) + " 条 Batch 异常")),
    modelLine({ ...plan, mode: sample || changes.join(" · ") }),
    sample && changes.length > 0 && h("small", {}, changes.join(" · ")),
    retryRates(plan),
    h("div", { class: "auth-notes" },
      notice(retryWarning(plan), "attention"),
      plan.limited && !plan.online && notice("先发送一条，费用无法核算时暂停。"),
      !!plan.uncertain && notice(fmtN(plan.uncertain) + " 条远端结果未核实，可能重复计费。", "attention"),
      mixed && notice("其余异常请求保持原状。", "review"),
      plan.paused && notice("其他排队请求保持暂停。", "pause"),
    ),
  );
  if (!(await confirmAction("实时 API 重试", context, "确认重试", { symbol: "cost" }))) return;
  if (active && !active()) return;
  const result = await post(url, { ...body, confirmation: plan.confirmation });
  onApplied?.();
  toast(fmtN(result.count) + " 条请求已加入实时队列");
  refresh();
}

export function confirmChange({ title, job, config, scope, note, action, fromBatch }) {
  const switching = fromBatch && config?.execution !== "batch";
  return confirmAction(
    title,
    h(
      "div",
      { class: "authorization" },
      h("div", { class: "auth-path" }, h("b", {}, taskName(job))),
      h("div", { class: "auth-change" }, config && modelLine(config), h("div", {}, scope)),
      switching && notice("将改用实时 API，单价可能高于 Batch。"),
      notice(note, "attention"),
    ),
    action,
  );
}

// An estimate is a warning, not a paid request. Only the server can grant a
// one-off exception for this exact request or shard. A hard stop has no grant.
const nextLabel = (r) => (r.execution === "batch" ? "下一片" : "下一条");
const scopeLabel = (r) => (r.scope === "task" ? "共享上限" : "模型上限");
const expected = (r) => (r.next == null ? null : r.spent + (r.inFlight || 0) + r.next);
const excess = (r) => cost(r, Math.max(0, expected(r) - r.limit));

export function riskCaption(r) {
  return nextLabel(r) + (r.next == null ? "费用未知" : "预计超支 " + excess(r));
}

function adjust(job, scope) {
  return scope === "task" ? editTaskBudget(job.taskId) : editBudget(job, job.budgetRisk);
}

export function budgetRiskBanner(job) {
  const r = job.budgetRisk;
  const missing = r.next == null;
  return h(
    "div",
    { class: "notice risk-banner" },
    icon("cost"),
    h(
      "span",
      {},
      h("b", {}, riskCaption(r)),
      h("small", {}, scopeLabel(r) + " " + cost(r, r.limit) + " · 当前剩余 " + cost(r, r.limit - r.spent)),
    ),
    h(
      "div",
      { class: "row" },
      button(
        missing && !r.missing ? "设置单价" : "调整上限",
        () => adjust(job, missing && !r.missing ? "job" : r.scope),
        "btn sm",
      ),
      button("核对" + nextLabel(r), () => reviewBudgetRisk(job.id), "btn sm"),
    ),
  );
}

function riskMeter(r, change) {
  const projected = expected(r);
  const scale = Math.max(r.limit, projected ?? 0);
  const percent = (n) => Math.min(100, (n / scale) * 100) + "%";
  return h(
    "section",
    { class: "auth-cap" },
    h(
      "div",
      {},
      h("b", {}, scopeLabel(r) + " " + cost(r, r.limit)),
      projected != null && button("调整" + scopeLabel(r), () => change(r.scope), "link", "settings"),
    ),
    h("div", {
      class: "auth-risk-meter",
      style: "--used:" + percent(r.spent) + ";--cap:" + percent(r.limit),
      "aria-hidden": "true",
      dataset: { known: projected != null },
    }),
    h(
      "div",
      { class: "risk-totals" },
      h("small", {}, "已核算 " + cost(r, r.spent)),
      projected == null
        ? h("small", {}, "当前剩余 " + cost(r, r.limit - r.spent))
        : h("small", { class: "cool" }, "预计合计 " + cost(r, projected)),
    ),
  );
}

export async function reviewBudgetRisk(id) {
  const route = location.hash;
  const job = await api(path(id));
  if (location.hash !== route || document.querySelector("dialog[open]")) return;
  const r = job.budgetRisk;
  if (!r) {
    refresh();
    if (job.taskBudget?.blocked || job.budget.blocked)
      return adjust(job, job.taskBudget?.blocked ? "task" : "job");
    return toast("预算状态已更新");
  }
  const batch = r.execution === "batch";
  const missing = r.next == null;
  const task = job.taskId && "#task/" + encodeURIComponent(job.taskId);
  let edit;
  function change(scope) {
    edit = scope;
    $("confirm").close();
  }
  const content = h(
    "div",
    { class: "authorization auth-risk" },
    h(
      "div",
      { class: "auth-path" },
      h("b", {}, taskName(job)),
      task && route !== task && h("a", { href: task, class: "link" }, "查看任务", icon("right")),
    ),
    modelLine({
      provider: r.provider,
      model: r.model,
      mode: [batch ? "原生 Batch" : "实时", r.batchId, batch && fmtN(r.count) + " 条"]
        .filter(Boolean)
        .join(" · "),
    }),
    h(
      "div",
      { class: "auth-stats" },
      stat(nextLabel(r) + "预计", missing ? "费用未知" : cost(r, r.next)),
      missing
        ? h(
            "div",
            {},
            h("small", {}, "分片计价"),
            r.missing
              ? h("b", {}, r.missing === "output" ? "未设输出上限" : "含非文本输入")
              : button("设置单价", () => change("job"), "link", "settings"),
          )
        : stat("预计超出", excess(r)),
    ),
    riskMeter(r, change),
    r.another && riskMeter({ ...r, ...r.another }, change),
    notice(
      batch
        ? "本片可能超支，提交后无法随本地任务暂停。其余请求保持暂停。"
        : "仅本次允许超支。原上限保留，其余请求保持暂停。",
      "attention",
    ),
  );
  const confirmed = await confirmAction(
    missing ? "核对分片费用" : "预计超支",
    content,
    batch ? "仅提交这一片" : "仅运行这一条",
    { symbol: "cost" },
  );
  if (location.hash !== route) return;
  if (edit) return adjust(job, edit);
  if (!confirmed) return;
  try {
    await post(path(id) + "/budget/allow-once", { token: r.token });
    toast("已授权" + nextLabel(r) + "，原上限保留");
  } finally {
    refresh();
  }
}
