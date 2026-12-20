import { $, h, api, fmtN, icon, button, kindLabel } from "./ui.js";
import { noticeKind, openNotice, sharedRiskTasks } from "./notifications.js";
import { riskCaption } from "./authorize.js";
import { grouped } from "./tasks.js";
import { taskStatus } from "./finder.js";
import { plot } from "./analytics.js";

const kinds = {
  risk: ["cost", "核对预算"],
  held: ["attention", "处理异常"],
  blocked: ["attention", "查看原因"],
  shared: ["cost", "调整预算"],
  budget: ["cost", "调整预算"],
  review: ["review", "核对结果"],
};

// One action per decision. A shared cap or a comparison requires only one
// visit, while independent groups of failed samples have separate remedies.
function collectActions(jobs) {
  const items = new Map();
  const risks = sharedRiskTasks(jobs);
  for (const j of jobs) {
    const kind = noticeKind(j, risks);
    if (!kinds[kind]) continue;
    const combined = (kind === "review" || kind === "shared") && j.taskId;
    const id = kind + ":" + (combined || j.id);
    if (!items.has(id))
      items.set(id, {
        id,
        kind,
        taskId: j.taskId,
        jobId: j.id,
        name: combined ? j.taskName : [j.taskName, j.name].filter(Boolean).join(" · "),
        count: 0,
        samples: 0,
        error: j.topError?.kind,
        forecast: j.budgetRisk && riskCaption(j.budgetRisk),
        tested: !!j.single,
      });
    const a = items.get(id);
    a.count++;
    a.samples += j.counts.held || 0;
  }
  const rank = (a) => (a.kind === "risk" ? -1 : a.kind === "review" ? 1 : 0);
  return [...items.values()].sort((a, b) => rank(a) - rank(b));
}

function actionRow(a) {
  const [symbol, verb] = kinds[a.kind];
  const review = a.kind === "review";
  const caption = {
    risk: a.forecast,
    shared: "共享预算暂停 · " + fmtN(a.count) + " 个模型",
    budget: "模型预算暂停",
    blocked: "任务中断",
    held: (kindLabel(a.error) || "请求异常") + " · " + fmtN(a.samples) + " 条",
    review: a.taskId ? fmtN(a.count) + " 个模型待确认" : a.tested ? "单条运行完成" : "等待确认",
  }[a.kind];
  const label = review && !a.tested ? "核对配置" : verb;
  const node = button("", () => openNotice(a), "todo");
  node.dataset.kind = a.kind === "risk" ? "budget" : a.kind;
  node.setAttribute("aria-label", a.name + " · " + caption + " · " + label);
  node.append(
    h("i", {}, icon(symbol)),
    h(
      "span",
      {},
      h("b", { class: "ellipsis", title: a.name }, a.name),
      h("small", { class: "ellipsis" }, caption),
    ),
    h("span", {}, label),
    icon("right"),
  );
  return node;
}
let page = 0,
  pageSize = 3,
  lastActions,
  currentActions;
// Use the available card height on desktop. A stacked layout keeps a
// predictable height, independent of how many alerts arrive at once.
new ResizeObserver(([entry]) => {
  if (!currentActions || !entry.contentRect.width) return;
  const wide = $("dashboard").clientWidth >= 706;
  const size = wide ? Math.max(2, Math.floor((entry.contentRect.height - 114) / 56)) : 3;
  if (size !== pageSize) {
    page = Math.floor((page * pageSize) / size);
    pageSize = size;
    actions(...currentActions);
  }
}).observe($("actions"));
function actions(jobs, find) {
  currentActions = [jobs, find];
  const items = collectActions(jobs);
  const tasks = grouped(jobs, true);
  const counts = {};
  for (const task of tasks) {
    const key = taskStatus(task);
    counts[key] = (counts[key] || 0) + 1;
  }
  const pages = Math.ceil(items.length / pageSize);
  page = Math.min(page, Math.max(0, pages - 1));
  const signature = JSON.stringify([items, pageSize, page, counts]);
  if (lastActions === signature) return;
  lastActions = signature;
  const step = (n) => {
    page += n;
    actions(...currentActions);
  };
  const change = (n, name, dir) => {
    const b = button("", () => step(n), "icon", dir);
    b.setAttribute("aria-label", name);
    b.disabled = n < 0 ? !page : page + 1 >= pages;
    return b;
  };
  const nav = h(
    "div",
    { class: "row" },
    change(-1, "上一组待办", "left"),
    h("small", {}, page + 1 + " / " + pages),
    change(1, "下一组待办", "right"),
  );
  const header = h(
    "header",
    { class: "instrument-head" },
    h("h2", {}, "待办", h("small", {}, fmtN(items.length))),
    pages > 1 && nav,
  );
  const shortcuts = h(
    "div",
    { class: "run-shortcuts" },
    [
      ["running", "运行中"],
      ["paused", "已暂停"],
      ["completed", "已完成"],
    ].map(([key, label]) =>
      h(
        "button",
        { onclick: () => find(key), disabled: !counts[key] },
        h("strong", {}, fmtN(counts[key])),
        label,
      ),
    ),
  );
  const body = h(
    "div",
    { class: "todo-body" },
    items.length
      ? items.slice(page * pageSize, (page + 1) * pageSize).map(actionRow)
      : h("div", { class: "no-action" }, icon("check"), "暂无待办"),
  );
  $("actions").replaceChildren(header, body, shortcuts);
}

let all,
  range = "auto",
  mode = "requests";
let series,
  controller,
  timer,
  revision,
  next,
  lastFetch = 0;
const tabs = h(
  "div",
  { class: "segmented", role: "group", "aria-label": "看板趋势指标" },
  Object.entries({ requests: "请求", tokens: "Token", duration: "耗时" }).map(([key, title]) =>
    h(
      "button",
      {
        onclick: () => {
          mode = key;
          draw();
        },
        dataset: { key },
      },
      title,
    ),
  ),
);
const span = h(
  "select",
  {
    "aria-label": "趋势时间范围",
    onchange: () => {
      range = span.value;
      refreshHistory();
    },
  },
  Object.entries({ auto: "自动", "1h": "1 小时", "24h": "24 小时", "7d": "7 天" }).map(([value, title]) =>
    h("option", { value }, title),
  ),
);
const chart = h("div", { class: "history-plot" });
$("history").append(h("header", { class: "instrument-head" }, h("h2", {}, "运行趋势"), tabs, span), chart);

function draw() {
  for (const b of tabs.children) b.setAttribute("aria-pressed", String(b.dataset.key === mode));
  if (!series) return;
  const { bins, step } = series;
  if (!bins.length) {
    chart.replaceChildren(h("small", { class: "history-empty" }, "暂无请求记录"));
    return;
  }
  chart.replaceChildren(plot("overview-history", bins, step, mode, series));
}

function refreshHistory() {
  clearTimeout(timer);
  timer = null;
  controller?.abort();
  if (document.hidden || $("dashboard").hidden || $("overview").hidden) return;
  lastFetch = Date.now();
  controller = new AbortController();
  const { signal } = controller;
  const target = next;
  api("/api/overview/trend?range=" + range + (all ? "&all=1" : ""), { signal })
    .then((result) => {
      if (signal.aborted) return;
      revision = target;
      series = result;
      draw();
    })
    .catch(() => {
      if (signal.aborted) return;
      series = null;
      chart.replaceChildren(
        h("div", { class: "history-empty" }, "趋势加载失败", button("重试", refreshHistory, "link")),
      );
    });
}
export function monitor(data, allDays, find) {
  actions(data.jobs, find);
  next = [
    allDays,
    data.jobs.length,
    data.jobs.filter((j) => j.summaryOnly).length,
    data.totals.concludedAttempts,
    data.totals.inputTokens,
    range === "auto" ? 0 : Math.floor(Date.now() / 60000),
  ].join("/");
  if (document.hidden) return;
  const force = allDays !== all;
  all = allDays;
  if (!force && revision === next) return;
  if (force || (!data.status.active && !data.totals.counts.running)) return refreshHistory();
  if (!timer) timer = setTimeout(refreshHistory, Math.max(0, lastFetch + 10000 - Date.now()));
}
