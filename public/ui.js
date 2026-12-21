// ───────── 常量 ─────────
const LABELS = {
  filtered: "已过滤",
  review: "待确认",
  sampling: "单条运行中",
  preflight: "预检中",
  preflight_blocked: "预检未通过",
  running: "运行中",
  paused: "已暂停",
  completed: "已完成",
  needs_attention: "待处理",
  queued: "排队",
  waiting: "等待重试",
  held: "待处理",
  succeeded: "成功",
  skipped: "跳过",
  importing: "导入中",
  failed: "失败",
  uncertain: "提交状态未知",
  creating: "正在提交",
  pending: "已提交",
  done: "已回收",
};
const ERR_KINDS = {
  auth: "密钥无效",
  parameter: "参数错误",
  quota: "余额不足",
  rate: "触发限流",
  content: "内容审核",
  output: "输出异常",
  interrupted: "连接中断",
  transient: "上游临时故障",
  unsent: "网络未发送",
  configuration: "证书/配置",
  unknown: "未知错误",
};
const ACTION_LABELS = {
  retry: "手动重试",
  retry_online: "实时 API 重试",
  mark_complete: "标记为完成",
  skip: "手动跳过",
  bulk_patch_retry: "批量改配并重试",
  bulk_patch_config: "批量改配",
  pause: "暂停任务",
  resume: "恢复任务",
  continue: "全量运行",
  budget_allow_once: "单次预算授权",
};
export const COLORS = {
  succeeded: "var(--ok)",
  skipped: "var(--idle)",
  running: "var(--run)",
  queued: "var(--border)",
  waiting: "var(--wait)",
  held: "var(--bad)",
};
const ACTIONABLE = new Set(["held", "waiting", "skipped"]);
const PAGE_SIZE = 100;
const SYSTEMONE_MODELS = new Set(["gemini-decision-1", "jev-1.13"]);

// ───────── 工具 ─────────
const $ = (id) => document.getElementById(id);
const label = (s) => LABELS[s] || s;
const kindLabel = (k) => ERR_KINDS[k] || k || "异常";
const fmtN = (n) => (n || 0).toLocaleString();
export function cacheLabel(usage, compact = false) {
  const format = compact ? fmtCompact : fmtN;
  const parts = [];
  if (usage?.cacheReadTokens != null)
    parts.push((compact ? "命中 " : "缓存命中 ") + format(usage.cacheReadTokens));
  if (usage?.cacheWriteTokens != null)
    parts.push((compact ? "写入 " : "缓存写入 ") + format(usage.cacheWriteTokens));
  return parts.join(" · ");
}
const fmtTime = (t) => (t ? new Date(t).toLocaleString() : "");
const fmtCompact = (n) => {
  const v = Number(n || 0);
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}K`;
  return v.toLocaleString();
};
const fmtDuration = (ms) => {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  const m = Math.floor(seconds / 60);
  if (m >= 60) return `${Math.floor(m / 60)} 小时${m % 60 ? " " + (m % 60) + " 分" : ""}`;
  return `${m} 分${seconds % 60 ? " " + (seconds % 60) + " 秒" : ""}`;
};
const tryJSON = (raw) => {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};
const errObj = (raw) => {
  if (!raw) return null;
  const parsed = tryJSON(raw);
  return parsed && typeof parsed === "object" ? parsed : { message: String(raw) };
};
const errMsg = (raw) => {
  const obj = errObj(raw);
  return obj ? (obj.message ?? JSON.stringify(obj)) : "";
};
const sum = (o) => Object.values(o || {}).reduce((a, b) => a + b, 0);
const money = (cost, digits = 4) =>
  Object.entries(cost || {})
    .filter(([, n]) => Number.isFinite(n))
    .map(
      ([c, n]) =>
        `${{ USD: "$", CNY: "¥", EUR: "€", unknown: "币种未知 " }[c] || c + " "}${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: Math.abs(n) < 0.01 ? 8 : digits })}`,
    )
    .join(" / ") || "—";

const ago = (t) => {
  if (!t) return "—";
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  if (m < 1440) return `${Math.round(m / 60)} 小时前`;
  return `${Math.round(m / 1440)} 天前`;
};

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

const badge = (s, extraCls = "") =>
  h("span", { class: `badge ${extraCls}`.trim(), dataset: { s } }, label(s));

const states = Object.keys(COLORS);
export function updateStack(bar, c) {
  const total = sum(c);
  states.forEach((k, index) => {
    const part = bar.children[index];
    part.style.width = (total ? ((c[k] || 0) / total) * 100 : 0) + "%";
    part.title = `${label(k)} ${fmtN(c[k] || 0)}`;
  });
}
const stackBar = (counts, cls = "") => {
  const bar = h(
    "div",
    { class: "stack " + cls },
    states.map((k) => h("span", { style: "background-color:" + COLORS[k] })),
  );
  updateStack(bar, counts);
  return bar;
};

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json();
  if (!res.ok) throw Error(data.error || res.statusText);
  return data;
}
const post = (path, body = {}) =>
  api(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

function toast(msg, kind = "info") {
  const el = h("div", { class: `toast ${kind}` }, msg?.message || String(msg));
  const active =
    document.activeElement?.closest("dialog[open]") || [...document.querySelectorAll("dialog[open]")].at(-1);
  (active || $("toasts")).append(el);
  setTimeout(() => el.remove(), kind === "error" ? 7000 : 3500);
}
const fail = (e) => toast(e, "error");
const guard =
  (fn) =>
  (...a) =>
    Promise.resolve()
      .then(() => fn(...a))
      .catch(fail);

async function copyText(str, msg = "已复制到剪贴板") {
  try {
    await navigator.clipboard.writeText(str);
    toast(msg);
  } catch {
    toast("复制失败，请手动选中复制", "error");
  }
}

const paths = {
  thought:
    "M12 5a4 4 0 0 0-8 1.5 4.5 4.5 0 0 0 0 8.5A4.5 4.5 0 0 0 12 19V5Zm0 0a4 4 0 0 1 8 1.5 4.5 4.5 0 0 1 0 8.5A4.5 4.5 0 0 1 12 19M5 15c3 0 3-3 3-3m8-3c1 2 2 2 4 2",
  bell: "M5 10a7 7 0 0 1 14 0c0 4 1.3 5.3 2 7H3c.7-1.7 2-3 2-7M10 20a2.5 2.5 0 0 0 4 0",
  disk: "M3 7q0-4 9-4t9 4v10q0 4-9 4t-9-4zM3 7c0 5 18 5 18 0M3 12c0 5 18 5 18 0",
  overview:
    "M4 3.5h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1zm11 0h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1zM3 14h7v7H3zM14 14h7v7h-7z",
  review: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0m-13 0 3 3 5-6",
  attention: "M10.3 4a2 2 0 0 1 3.4 0l8 14a1.7 1.7 0 0 1-1.6 2.5H3.9A1.7 1.7 0 0 1 2.3 18zM12 9v4m0 3.5v.1",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2",
  theme: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 3v18",
  waves: "M2 7q5-4 10 0t10 0M2 12q5-4 10 0t10 0M2 17q5-4 10 0t10 0",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5",
  moon: "M21 14.2A9.4 9.4 0 0 1 9.8 3 9.3 9.3 0 1 0 21 14.2Z",
  terminal: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm2 5 3 3-3 3m6 0h4",
  sidebar: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM9 4v16",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 5 6 6",
  close: "m6 6 12 12m0-12L6 18",
  refresh: "M20 9a8 8 0 1 0 0 6m0-11v5h-5",
  left: "m15 5-7 7 7 7",
  right: "m9 5 7 7-7 7",
  first: "m17 5-7 7 7 7M6 5v14",
  play: "M6 5q0-2 2-1l12 7q1.5 1 0 2L8 20q-2 1-2-1Z",
  pause: "M7 5h2v14H7zM15 5h2v14h-2z",
  single: "M4 5v14l11-7ZM19 5v14",
  download: "M12 3v12m-5-5 5 5 5-5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4",
  more: "M5 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2zm7 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2zm7 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2z",
  copy: "M9 9h11v12H9zM5 16H4V3h11v2",
  cost: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0m-6-4h-4a2 2 0 0 0 0 4h2a2 2 0 0 1 0 4H9m3-10v12",
  model: "m12 2 9 5v10l-9 5-9-5V7L12 2Zm0 20V12L3 7m9 5 9-5",
  activity: "M2 12h5l3-8 4 16 3-8h5",
  gear: "M10 2h4l.7 2.4 1.9.8 2.2-1.1 2.8 3-1.2 2.2.7 1.7 1.9.6v2.1l-2.4.8-.8 1.9 1.1 2.1-2.9 2.8-2.2-1.2-1.6.7L13.5 23h-3.2l-.7-2.5-2-.8-2.1 1.1-2.9-2.9 1.2-2.2-.6-1.7L1 13.3v-2.9l2.5-.7.7-1.8-1.1-2.2L6 3l2.1 1.2L9.5 4ZM16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  plus: "M12 5v14M5 12h14",
  lock: "M7 10V7a5 5 0 1 1 10 0v3M5 10h14v11H5ZM12 14v3",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  settings: "M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0m6 10a2 2 0 1 1-4 0 2 2 0 0 1 4 0",
  check: "m5 12 5 5 9-10",
  trash: "M4 6h16M9 6V3h6v3m3 0-1 15H7L6 6m4 5v5m4-5v5",
  layers: "m2 7 10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5",
};
function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", paths[name]);
  svg.append(path);
  return svg;
}
for (const node of document.querySelectorAll("[data-icon]")) node.replaceWith(icon(node.dataset.icon));
for (const button of document.querySelectorAll("[data-close]"))
  button.onclick = () => button.closest("dialog").close();
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.addEventListener("click", (e) => {
    const r = dialog.getBoundingClientRect();
    if (
      e.target === dialog &&
      (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
    )
      dialog.close();
  });
}
function sheet(title, ...contents) {
  $("sheet-title").textContent = title;
  $("sheet-body").replaceChildren(...contents);
  $("sheet").showModal();
}
function confirmAction(title, context, accept, { danger = false, input = false, symbol } = {}) {
  const dialog = $("confirm");
  if (dialog.open) return Promise.resolve(false);
  const structured = typeof context !== "string";
  dialog.classList.toggle("structured", structured);
  dialog.classList.toggle("destructive", danger);
  $("question").replaceChildren(
    h("span", { class: "confirm-symbol" }, icon(symbol || (danger ? "attention" : "review"))),
    h("span", {}, title),
  );
  $("context").replaceChildren(
    ...(structured ? [context] : context.split("\n").map((line) => h("p", {}, line))),
  );
  $("context").scrollTop = 0;
  $("accept").textContent = accept;
  $("accept").className = danger ? "btn danger" : "btn primary";
  $("answer").hidden = !input;
  $("answer").value = "";
  dialog.returnValue = "";
  dialog.showModal();
  if (input) $("answer").focus();
  return new Promise((resolve) =>
    dialog.addEventListener(
      "close",
      () => resolve(dialog.returnValue === "ok" && (input ? $("answer").value.trim() : true)),
      { once: true },
    ),
  );
}
const state = {
  jobId: null,
  summary: null,
  rows: [],
  chosen: new Set(),
  filter: "",
  batchFilter: "",
  itemSearch: "",
};
const button = (text, fn, cls = "btn", symbol) =>
  h("button", { class: cls, type: "button", onclick: guard(fn) }, symbol && icon(symbol), text);
const path = (id = state.jobId) => "/api/jobs/" + encodeURIComponent(id);
const refresh = () => document.dispatchEvent(new Event("refresh-job"));
export {
  $,
  h,
  icon,
  sheet,
  confirmAction,
  button,
  label,
  badge,
  stackBar,
  money,
  ago,
  sum,
  kindLabel,
  fmtN,
  fmtCompact,
  fmtDuration,
  fmtTime,
  tryJSON,
  errMsg,
  errObj,
  api,
  post,
  path,
  toast,
  guard,
  fail,
  copyText,
  state,
  refresh,
  SYSTEMONE_MODELS,
  ACTIONABLE,
  ACTION_LABELS,
  PAGE_SIZE,
};
