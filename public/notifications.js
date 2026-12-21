import { $, h, icon, api, path, guard, fail, state, fmtN } from "./ui.js";

const preferencesKey = "llm-jobs-notifications";
const receiptsKey = "llm-jobs-notification-receipts";
function read(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}
function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private browsing can limit preferences to this tab.
  }
}
let preferences = read(preferencesKey) || {};
let failed = false;
function permission() {
  if (!window.isSecureContext || typeof window.Notification?.requestPermission !== "function")
    return "unsupported";
  return Notification.permission;
}
export function backgroundNotifications() {
  return !!preferences.desktop && !failed && permission() === "granted";
}

function hint(access, enabled) {
  if (access === "unsupported") return "当前浏览器不支持系统通知，仅提供站内提醒。";
  if (access === "denied") return "通知已被阻止。可在浏览器的网站设置中允许通知。";
  if (failed) return "系统通知不可用，已切换为站内提醒。";
  if (enabled) return "请保持页面打开。后台通知仅显示任务状态。";
  if (access === "default") return "当前仅提供站内提醒。允许通知后可在后台接收。";
  return "待确认、异常和预算暂停时仅在站内提醒。";
}

function settingsStatus() {
  const status = $("notify-status"),
    toggle = $("notify-toggle");
  if (!status || !toggle) return;
  const access = permission();
  const enabled = backgroundNotifications();
  status.textContent = hint(access, enabled);
  toggle.textContent = enabled ? "关闭" : "开启";
  toggle.hidden = access === "unsupported" || access === "denied";
  toggle.setAttribute("aria-pressed", String(enabled));
  $("notify-complete").checked = !!preferences.complete;
}

function save(key, value) {
  preferences = { ...preferences, [key]: value };
  write(preferencesKey, preferences);
  settingsStatus();
}

export function notificationSettings() {
  const toggle = h("button", {
    class: "btn sm",
    type: "button",
    id: "notify-toggle",
    "aria-label": "浏览器通知",
    onclick: async () => {
      if (backgroundNotifications()) return save("desktop", false);
      toggle.disabled = true;
      try {
        // This must run directly inside the user's click handler.
        const access = permission() === "default" ? await Notification.requestPermission() : permission();
        failed = false;
        save("desktop", access === "granted");
      } catch {
        failed = true;
      } finally {
        toggle.disabled = false;
        settingsStatus();
      }
    },
  });
  const complete = h("input", {
    type: "checkbox",
    id: "notify-complete",
    role: "switch",
    "aria-label": "任务完成提醒",
    onchange: () => save("complete", complete.checked),
  });
  const group = h(
    "section",
    { class: "surface pref-group", "aria-label": "通知" },
    h(
      "div",
      { class: "pref-row" },
      icon("bell"),
      h(
        "div",
        { class: "pref-name" },
        h("b", {}, "浏览器通知"),
        h("small", { id: "notify-status", role: "status" }),
      ),
      toggle,
    ),
    h(
      "label",
      { class: "pref-row", htmlFor: complete.id },
      icon("review"),
      h("span", { class: "pref-name" }, h("b", {}, "任务完成提醒")),
      complete,
    ),
  );
  queueMicrotask(settingsStatus);
  return group;
}
window.addEventListener("focus", settingsStatus);
window.addEventListener("storage", (e) => {
  if (e.key && e.key !== preferencesKey) return;
  preferences = read(preferencesKey) || {};
  settingsStatus();
});

const notices = {
  risk: ["预算预警 · 已暂停", "核对预算", "cost"],
  budget: ["预算暂停", "调整预算", "cost"],
  shared: ["共享预算暂停", "调整预算", "cost"],
  held: ["请求异常", "处理异常", "attention"],
  blocked: ["任务待处理", "查看任务", "attention"],
  review: ["任务待确认", "查看任务", "review"],
  complete: ["任务已完成", "查看结果", "check"],
};
// Siblings paused by a shared forecast should not send a wave of separate
// review prompts. The triggering model owns the decision until it is settled.
export function sharedRiskTasks(jobs) {
  const tasks = new Set();
  for (const j of jobs) {
    const r = j.budgetRisk;
    if (r && j.taskId && (r.scope === "task" || r.another?.scope === "task")) tasks.add(j.taskId);
  }
  return tasks;
}
export function noticeKind(job, risks) {
  const c = job.counts;
  if (job.state === "completed") return "complete";
  if (job.budgetRisk) return "risk";
  if (job.state === "paused" && job.budgetBlocked && (c.held || c.queued || c.waiting || c.running))
    return job.taskBudget?.blocked && job.taskId ? "shared" : "budget";
  if (c.held) return "held";
  if (["preflight_blocked", "needs_attention", "failed"].includes(job.state)) return "blocked";
  if (
    job.state === "paused" &&
    !c.running &&
    (c.queued || c.waiting) &&
    (job.single ? job.single.state === "done" : !job.concludedAttempts)
  )
    return risks?.has(job.taskId) ? "" : "review";
  return "";
}

const pending = new Map();
let previous, observedAt;
function discard(record) {
  if (pending.get(record.id) !== record) return;
  pending.delete(record.id);
  clearTimeout(record.timer);
  record.card?.remove();
  record.notification?.close();
  if (record.card) queueMicrotask(resumePending);
}

async function open(record) {
  if (pending.get(record.id) !== record) return;
  if (document.querySelector("dialog[open]")) {
    record.deferred = true;
    record.notification?.close();
    return;
  }
  discard(record);
  return openNotice(record);
}

export async function openNotice(record) {
  const { jobId: id, kind } = record;
  const route = location.hash;
  if (kind === "risk") {
    const { reviewBudgetRisk } = await import("./authorize.js");
    if (location.hash === route) await reviewBudgetRisk(id);
  } else if (kind === "shared") {
    const { editTaskBudget } = await import("./shared-budget.js");
    if (location.hash === route) await editTaskBudget(record.taskId);
  } else if (record.taskId && (kind === "review" || record.count > 1)) {
    const target = "#task/" + encodeURIComponent(record.taskId);
    if (route === target) {
      if ($("task-review")?.hidden === false) $("task-review").scrollIntoView({ block: "start" });
      else window.scrollTo({ top: 0 });
    } else location.hash = target;
  } else if (kind === "held") {
    const { intervene } = await import("./intervention.js");
    if (location.hash === route) await intervene(id);
  } else if (kind === "budget") {
    const [{ editBudget }, job] = await Promise.all([import("./billing.js"), api(path(id))]);
    if (location.hash === route) editBudget(job);
  } else if (state.jobId === id) {
    const sample = kind === "review" && $("sample").childElementCount;
    $(sample ? "sample" : "job-stats").scrollIntoView({ block: "center" });
  } else {
    location.hash = "job/" + encodeURIComponent(id);
  }
}

function summary(record) {
  const parts = [record.taskName, record.name].filter(Boolean);
  record.summary.replaceChildren(
    h("b", {}, record.title),
    h(
      "small",
      { class: "notice-path", title: parts.join(" · ") },
      parts.map((part) => h("span", { class: "ellipsis" }, part)),
    ),
  );
}

function inPage(record) {
  if ($("toasts").querySelectorAll(".task-notice").length >= 3) {
    record.deferred = true;
    return;
  }
  const [, action, symbol] = notices[record.kind];
  const dismiss = () => discard(record);
  const pause = () => clearTimeout(record.timer);
  const resume = () => {
    pause();
    if (!record.card.matches(":hover, :focus-within")) record.timer = setTimeout(dismiss, 12000);
  };
  record.summary = h("span", { class: "notice-summary" });
  summary(record);
  record.card = h(
    "div",
    {
      class: "task-notice glass",
      dataset: { kind: record.kind },
      onpointerenter: pause,
      onpointerleave: resume,
      onfocusin: pause,
      onfocusout: resume,
    },
    h(
      "button",
      { class: "notice-action", onclick: guard(() => open(record)) },
      h("span", { class: "notice-symbol" }, icon(symbol)),
      record.summary,
      h("span", { class: "notice-target" }, action, icon("right")),
    ),
    h("button", { class: "icon", "aria-label": "关闭提醒", onclick: dismiss }, icon("close")),
  );
  $("toasts").append(record.card);
  resume();
}

function system(record) {
  // Keep all task names, error text, IDs and inputs off the lock screen.
  const notification = new Notification("Parallax", {
    body: notices[record.kind][0],
    tag: record.token,
    icon: "/mark.svg",
    lang: "zh-CN",
  });
  record.notification = notification;
  notification.onclick = (e) => {
    e.preventDefault();
    window.focus();
    open(record).catch(fail);
  };
  notification.onerror = () => fallback(record);
  notification.onclose = () => {
    if (!record.deferred) discard(record);
  };
}
function fallback(record) {
  if (pending.get(record.id) !== record) return;
  if (record.notification) record.notification.onclose = null;
  failed = true;
  settingsStatus();
  record.deferred = true;
  resumePending();
}

// The SSE streams in two tabs can be a full two-second tick apart. Give a
// visible tab priority, then claim each transition once across this origin.
function claim(record) {
  if (pending.get(record.id) !== record || record.card || record.notification || record.deferred) return;
  const now = Date.now();
  const receipts = read(receiptsKey);
  const recent = Array.isArray(receipts) ? receipts.filter((r) => now - r?.at < 86400000) : [];
  // A hidden tab can resume minutes later with the previous SSE snapshot.
  if (recent.some((r) => r.token === record.token && r.at >= record.since)) return discard(record);
  if (document.hidden ? !backgroundNotifications() : document.querySelector("dialog[open]")) return;
  write(receiptsKey, [...recent.slice(-63), { token: record.token, at: now }]);
  if (!document.hidden) return inPage(record);
  try {
    system(record);
  } catch {
    // Some mobile browsers expose Notification but require a service worker.
    fallback(record);
  }
}
function deliver(record) {
  if (navigator.locks?.request) {
    navigator.locks.request(receiptsKey, () => claim(record)).catch(() => claim(record));
  } else {
    claim(record);
  }
}
function resumePending() {
  if (document.hidden || document.querySelector("dialog[open]")) return;
  for (const record of pending.values()) {
    if (record.card) continue;
    if (record.deferred) {
      record.deferred = false;
      inPage(record);
    } else if (!record.notification) {
      clearTimeout(record.timer);
      deliver(record);
    }
  }
}
document.addEventListener("visibilitychange", resumePending);
document.addEventListener("close", resumePending, true);

function schedule(id, job, kind, key, count = 1) {
  const grouped = (kind === "review" || kind === "shared") && job.taskId;
  const details = {
    jobId: job.id,
    name: count > 1 || kind === "shared" ? "" : job.name,
    taskName: job.taskName,
    taskId: job.taskId,
    count,
    title:
      kind === "shared"
        ? notices.shared[0]
        : count > 1
          ? `${fmtN(count)} 个模型待确认`
          : kind === "review" && job.single
            ? "单条结果待确认"
            : notices[kind][0],
  };
  const existing = pending.get(id);
  if (existing) {
    if (existing.count !== count || existing.jobId !== job.id) {
      Object.assign(existing, details);
      if (existing.summary) summary(existing);
    }
    return;
  }
  const record = {
    ...details,
    id,
    kind,
    since: observedAt - (grouped ? 12000 : 2200),
    token: (grouped ? "task-" + job.taskId.slice(-12) : job.id.slice(-12)) + "-" + key,
  };
  pending.set(id, record);
  if (document.hidden) record.timer = setTimeout(() => deliver(record), 2250);
  else deliver(record);
}

export function updateNotifications(jobs) {
  const next = new Map();
  const groups = new Map();
  const risks = sharedRiskTasks(jobs);
  for (const job of jobs) {
    // Manual completion gets one acknowledgement in the initiating tab.
    // Still process the transition here so every tab retires old notices.
    const kind = job.manualCompletion ? "" : noticeKind(job, risks);
    const key =
      kind === "review"
        ? kind + (job.single?.item || "")
        : kind === "risk"
          ? kind + job.concludedAttempts
          : kind;
    next.set(job.id, key);
    if (!previous) continue;
    const changed = previous.get(job.id) !== key;
    // Changing from "recent" to "all" must not replay archived notifications.
    const archived = !previous.has(job.id) && (job.lastActivity ?? job.created) < observedAt - 3 * 86400000;
    const grouped = (kind === "review" || kind === "shared") && job.taskId;
    if (grouped) {
      const id = kind + ":" + job.taskId;
      if (!groups.has(id)) groups.set(id, { first: job, kind, count: 0, notify: false });
      const group = groups.get(id);
      group.count++;
      if (changed && !archived) group.notify = true;
    }
    if (!changed) continue;
    const old = pending.get(job.id);
    if (old) discard(old);
    if (archived || !kind || (kind === "complete" && !preferences.complete)) continue;
    if (!grouped) schedule(job.id, job, kind, key);
  }
  // Merge siblings before delivery. Subsequent ticks update the existing
  // card and destination in place as more models finish their samples.
  for (const [id, group] of groups) {
    if (group.notify || pending.has(id)) schedule(id, group.first, group.kind, group.kind, group.count);
  }
  for (const record of pending.values()) if (!next.has(record.id) && !groups.has(record.id)) discard(record);
  observedAt = Date.now();
  previous = next;
}
