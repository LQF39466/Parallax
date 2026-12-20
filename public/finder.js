import { $, h, icon, button, api, post, path, fmtN, fmtTime, ago, sum, sheet, toast, fail } from "./ui.js";
import { family, providerName } from "./families.js";
import { grouped, taskLink } from "./tasks.js";
import { arrange } from "./motion.js";
import { noticeKind } from "./notifications.js";

const labels = {
  all: "全部",
  issues: "待处理",
  review: "待确认",
  running: "运行中",
  paused: "已暂停",
  completed: "已完成",
};
const priority = { issues: 0, running: 1, review: 2, paused: 3, completed: 4 };
const pageSize = 20;

// A Task occupies a single place in the dashboard even when its models are
// in different states. A paused job can still have billable requests in flight.
export function taskStatus(j) {
  if (j.children) {
    let best = "completed";
    for (const child of j.children) {
      const status = taskStatus(child);
      if (priority[status] < priority[best]) best = status;
      if (best === "issues") break;
    }
    return best;
  }
  const kind = noticeKind(j);
  if (kind === "complete") return "completed";
  if (kind === "review") return "review";
  if (kind) return "issues";
  if (j.state !== "paused" || ["pending", "running"].includes(j.single?.state)) return "running";
  return "paused";
}

const canPause = (j) =>
  j.state === "running" ||
  j.state === "preflight" ||
  j.single?.state === "pending" ||
  (j.single?.state === "running" && j.single.autoContinue);

function index(jobs) {
  return grouped(jobs, true).map((entry) => {
    const members = entry.children || [entry];
    const status = taskStatus(entry);
    const search = members.flatMap((j) => [
      j.id,
      j.name,
      j.taskKey,
      j.submission_key,
      ...j.models,
      ...(j.providers || []),
      ...(j.providers || []).map(providerName),
    ]);
    return {
      id: entry.id,
      entry,
      members,
      status,
      terms: [entry.id, entry.name, ...search].join("\n").toLowerCase(),
    };
  });
}

let view;
const dialog = $("finder");
const query = h("input", {
  type: "search",
  autofocus: true,
  autocomplete: "off",
  spellcheck: false,
  maxLength: 256,
  placeholder: "搜索任务、模型、平台或 ID",
  "aria-label": "搜索任务、模型、平台或 ID",
});
const filters = h(
  "div",
  { class: "segmented", role: "group", "aria-label": "任务状态" },
  Object.entries(labels).map(([key, label]) =>
    h(
      "button",
      {
        dataset: { key },
        onclick: () => {
          view.filter = key;
          render(true);
        },
      },
      label,
    ),
  ),
);
const list = h("div", { class: "finder-list" });
const empty = h("small", { class: "finder-empty" });
const summary = h("small", { role: "status" });
const history = h("button", {
  class: "link",
  onclick: () => {
    view.all = true;
    loadHistory(view);
  },
});
function action(symbol, title, handler) {
  return h("button", { class: "icon", title, "aria-label": title, onclick: handler }, icon(symbol));
}
const previous = action("left", "上一页", () => turn(-1));
const next = action("right", "下一页", () => turn(1));
const hints = h("small", { class: "finder-keys" }, h("kbd", {}, "↑↓"), "选择", h("kbd", {}, "↵"), "打开");
dialog.append(
  h(
    "div",
    { class: "finder-input" },
    icon("search"),
    query,
    action("close", "关闭", () => dialog.close()),
  ),
  filters,
  h("div", { class: "finder-scroll" }, list, empty),
  h("footer", {}, summary, history, hints, previous, next),
);

async function exportJob(job, current, option) {
  const j = await api(path(job.id));
  if (!dialog.open || current !== view) return;
  if (option) {
    if (!option.closest("dialog[open]")) return;
    $("sheet").close();
  }
  if (j.summaryOnly || j.state !== "completed") throw Error("任务状态已变化，请打开任务查看");
  current.showExport(j);
}

function chooseExport(record) {
  const jobs = record.members.filter((j) => !j.summaryOnly);
  if (record.members.length === 1) return exportJob(jobs[0], view);
  const current = view;
  sheet(
    "选择导出模型",
    ...jobs.map((j) => {
      const option = button("", () => exportJob(j, current, option), "option");
      option.replaceChildren(
        family(j.models[0], j.providers?.[0]) || icon("model"),
        h("span", {}, j.name, h("small", {}, (j.providers || []).map(providerName).join(" / "))),
      );
      return option;
    }),
  );
}

async function pause(record) {
  const { id, entry } = record;
  const route = entry.children ? "/api/tasks/" + encodeURIComponent(id) : path(id);
  await post(route + "/pause");
  toast("已暂停新请求，在途请求仍会返回");
}

function row(record, old) {
  const { entry: j, members, status } = record;
  const count = j.counts;
  const total = sum(count);
  const done = (count.succeeded || 0) + (count.skipped || 0);
  const progress = total ? (done / total) * 100 : 0;
  const models = [...new Set(members.flatMap((item) => item.models))].join(" / ");
  const provider = j.children
    ? fmtN(members.length) + " 个模型"
    : (j.providers || []).map(providerName).join(" / ");
  const subtitle = [provider, models].filter(Boolean).join(" · ");
  const name = j.name;
  const url = j.children ? taskLink(j.id) : "#job/" + encodeURIComponent(j.id);
  const node =
    old ||
    h(
      "div",
      { class: "finder-row" },
      h(
        "a",
        { href: url },
        h("span", { class: "finder-mark" }),
        h("span", { class: "finder-name" }, h("b", { class: "ellipsis" }), h("small", { class: "ellipsis" })),
        h("span", { class: "finder-progress" }, h("small"), h("i", {}, h("i"), h("i"))),
        h("span", { class: "finder-state" }, h("b"), h("small")),
      ),
      h("span", { class: "finder-action" }),
    );
  const [link, slot] = node.children;
  const [mark, title, meter, state] = link.children;
  if (title.title !== subtitle || title.firstChild.textContent !== name) {
    title.title = subtitle;
    title.firstChild.textContent = title.firstChild.title = name;
    title.lastChild.textContent = subtitle;
    mark.replaceChildren(
      j.children ? icon("layers") : family(j.models[0], j.providers?.[0]) || icon("model"),
    );
  }
  node.dataset.status = status;
  meter.title = meter.firstChild.textContent = fmtN(done) + " / " + fmtN(total);
  meter.setAttribute("aria-label", "已完成 " + meter.title + " 条");
  meter.lastChild.firstChild.style.width = progress + "%";
  meter.lastChild.lastChild.style.width = count.held ? `max(2px, ${(100 * count.held) / total}%)` : "0";
  const last = members.reduce((time, item) => Math.max(time, item.lastActivity), 0);
  const archived = members.every((item) => item.summaryOnly);
  state.firstChild.textContent = count.held ? fmtN(count.held) + " 条异常" : labels[status];
  state.lastChild.textContent = archived ? "仅摘要" : ago(last);
  state.lastChild.title = fmtTime(last);
  const symbol = members.some(canPause)
    ? "pause"
    : view.showExport && status === "completed" && !archived
      ? "download"
      : "right";
  node.record = record;
  if (slot.dataset.symbol !== symbol) {
    slot.dataset.symbol = symbol;
    if (symbol === "right") {
      slot.replaceChildren(icon("right"));
    } else {
      const label = symbol === "download" ? "导出" : j.children ? "全部暂停" : "暂停";
      const btn = action(symbol, label + " " + name, async () => {
        btn.disabled = true;
        try {
          if (symbol === "download") await chooseExport(node.record);
          else await pause(node.record);
        } catch (e) {
          fail(e);
        } finally {
          btn.disabled = false;
        }
      });
      slot.replaceChildren(btn);
    }
  }
  return node;
}

function render(reset = false) {
  if (reset) view.page = 0;
  const words = query.value.toLowerCase().trim().split(/\s+/);
  const results = view.records.filter(
    (r) =>
      (view.filter === "all" || r.status === view.filter) && words.every((word) => r.terms.includes(word)),
  );
  for (const tab of filters.children)
    tab.setAttribute("aria-pressed", String(tab.dataset.key === view.filter));
  const pages = Math.ceil(results.length / pageSize);
  view.page = Math.min(view.page, Math.max(0, pages - 1));
  const start = view.page * pageSize;
  const end = Math.min(start + pageSize, results.length);
  const focus = document.activeElement;
  arrange(list, results.slice(start, end), row);
  if (focus !== document.activeElement && list.contains(focus)) focus.focus({ preventScroll: true });
  if (reset) list.parentElement.scrollTop = 0;
  empty.hidden = !!results.length;
  empty.textContent = view.loading ? "正在载入…" : query.value ? "没有匹配的任务" : "暂无任务";
  const caption =
    pages > 1 ? `${fmtN(start + 1)}–${fmtN(end)} / ${fmtN(results.length)}` : `共 ${fmtN(results.length)} 项`;
  if (summary.textContent !== caption) summary.textContent = caption;
  history.hidden = !view.scoped || (view.all && !view.loading && !view.failed);
  history.disabled = view.loading;
  history.textContent = view.loading ? "正在载入历史…" : view.failed ? "重试载入历史" : "包含历史任务";
  previous.hidden = next.hidden = pages <= 1;
  previous.disabled = !view.page;
  next.disabled = view.page >= pages - 1;
  hints.hidden = pages > 1;
}

function turn(delta) {
  view.page += delta;
  render();
  list.parentElement.scrollTop = 0;
}

query.oninput = () => render(true);
dialog.onkeydown = (event) => {
  if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
  if (event.key === "Enter" && event.target === query) {
    event.preventDefault();
    list.querySelector("a")?.click();
    return;
  }
  if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
  const current = event.target.closest(".finder-row");
  const down = event.key === "ArrowDown";
  event.preventDefault();
  if (!current) return down && list.querySelector("a")?.focus();
  const neighbor = down ? current.nextElementSibling : current.previousElementSibling;
  if (neighbor) return neighbor.firstChild.focus();
  if (!down && previous.disabled) return query.focus();
  if (down && next.disabled) return;
  turn(down ? 1 : -1);
  (down ? list.firstChild : list.lastChild).firstChild.focus();
};
list.onclick = (event) => {
  if (event.target.closest("a")) dialog.close();
  else if (!event.target.closest("button")) event.target.closest(".finder-row")?.firstChild.click();
};

function refreshIndex(current) {
  current.records = current.recent
    .concat([...current.archive.values()])
    .sort((a, b) => priority[a.status] - priority[b.status] || b.entry.created - a.entry.created);
  render();
}

async function loadHistory(current) {
  current.loading = true;
  render();
  current.request = new AbortController();
  try {
    const full = await api("/api/overview?all=1", { signal: current.request.signal });
    if (view !== current) return;
    const known = new Set(current.recent.map((r) => r.id));
    for (const record of index(full.jobs)) if (!known.has(record.id)) current.archive.set(record.id, record);
    current.failed = false;
  } catch {
    current.failed = true;
  } finally {
    current.loading = false;
    if (view === current) refreshIndex(current);
  }
}

export function syncFinder(data) {
  if (!view || !dialog.open || !data) return;
  view.recent = index(data.jobs);
  view.scoped = data.hiddenCount > 0;
  if (!view.scoped) view.archive.clear();
  for (const r of view.recent) view.archive.delete(r.id);
  refreshIndex(view);
  if (view.all && view.scoped && !view.request) loadHistory(view);
}

export function openFinder(data, filter = "all", showExport) {
  view?.request?.abort();
  view = { all: filter === "all", filter, showExport, page: 0, recent: [], archive: new Map(), records: [] };
  query.value = "";
  list.replaceChildren();
  if (!dialog.open) dialog.showModal();
  if (data) syncFinder(data);
  else render();
  // Keep the field stationary while filtering, including during live updates.
  const size = view.records.length + (view.all ? data?.hiddenCount || 0 : 0);
  dialog.style.setProperty("--finder-rows", Math.min(7, Math.max(3, size)));
  query.focus();
}

dialog.onclose = () => {
  if (dialog.open) return;
  view?.request?.abort();
  view = null;
};
