import {
  $,
  h,
  icon,
  state,
  label,
  badge,
  sum,
  money,
  fmtN,
  cacheLabel,
  fmtTime,
  fmtDuration,
  errMsg,
  api,
  path,
  guard,
  fail,
  refresh,
  ACTIONABLE,
  PAGE_SIZE,
} from "./ui.js";
import { openItem } from "./inspector.js";
import { operate } from "./intervention.js";

const filters = ["", "held", "waiting", "running", "queued", "succeeded", "filtered", "skipped"];
let cursors = [0],
  version = 0,
  lastSummary = "",
  batchesKey = "",
  searchTimer;
const selected = () => state.summary.batches.find((b) => b.batch === state.batchFilter);
const counts = () => (selected() || state.summary).counts;
const filtered = () => $("bulk-scope").value === "filtered";
const tabs = filters.map((f) =>
  h(
    "button",
    {
      class: "tab",
      onclick: () => filterItems(f, state.batchFilter),
    },
    f ? label(f) : "全部",
    h("em"),
  ),
);
$("filters").replaceChildren(...tabs);

function renderFilters() {
  const c = counts();
  const values = { ...c, "": sum(c), filtered: state.summary.contentFiltered };
  tabs.forEach((tab, i) => {
    const filter = filters[i];
    tab.hidden = !!filter && !values[filter] && filter !== state.filter;
    tab.setAttribute("aria-pressed", String(filter === state.filter));
    const counter = tab.lastElementChild;
    counter.hidden = filter === "filtered" && !!state.batchFilter;
    const text = fmtN(values[filter]);
    if (counter.textContent !== text) counter.textContent = text;
  });
  updateBulk();
}

export function requests(j, force = false) {
  const key = JSON.stringify([j.id, ...j.batches.map((b) => [b.batch, b.config.model])]);
  if (batchesKey !== key) {
    batchesKey = key;
    if (state.batchFilter && !selected()) {
      state.batchFilter = "";
      resetPage();
    }
    $("batch-filter").replaceChildren(
      h("option", { value: "" }, "全部批次"),
      ...j.batches.map((b) => h("option", { value: b.batch }, b.batch + " · " + b.config.model)),
    );
    $("batch-filter").hidden = j.batches.length <= 1;
  }
  $("batch-filter").value = state.batchFilter;
  renderFilters();
  const sig = JSON.stringify([j.id, j.counts, j.actionId, j.lastActivity, j.state, key]);
  if (
    force ||
    !lastSummary ||
    (lastSummary !== sig && (!state.itemSearch || !["running", "preflight"].includes(j.state)))
  )
    loadItems().catch(fail);
  lastSummary = sig;
}
function resetPage() {
  cursors = [0];
  ++version;
  state.chosen.clear();
  state.rows = [];
  $("bulk-scope").value = "selected";
  $("items").replaceChildren();
  $("first").disabled = $("prev").disabled = $("next").disabled = true;
  $("rows-pane").scrollTop = 0;
  if (state.summary) updateBulk();
}
export function filterItems(filter, batch, scroll = true) {
  clearTimeout(searchTimer);
  state.filter = filters.includes(filter) ? filter : "";
  state.batchFilter = batch;
  $("batch-filter").value = batch;
  state.itemSearch = $("item-search").value = "";
  resetPage();
  lastSummary = "";
  if (state.summary) {
    renderFilters();
    loadItems().catch(fail);
    if (scroll) $("requests").scrollIntoView({ block: "nearest" });
  }
}
$("batch-filter").onchange = () => filterItems(state.filter, $("batch-filter").value, false);
$("item-search").oninput = () => {
  clearTimeout(searchTimer);
  $("bulk-scope").value = "selected";
  updateBulk();
  searchTimer = setTimeout(() => {
    state.itemSearch = $("item-search").value.trim();
    resetPage();
    loadItems().catch(fail);
  }, 300);
};
$("refresh").onclick = refresh;
$("first").onclick = () => {
  resetPage();
  loadItems().catch(fail);
};
for (const direction of ["prev", "next"])
  $(direction).onclick = () => {
    if (direction === "next") cursors.push(state.rows.at(-1).id);
    else if (cursors.length > 1) cursors.pop();
    $("next").disabled = $("prev").disabled = true;
    $("bulk-scope").value = "selected";
    clearSelection();
    updateBulk();
    $("rows-pane").scrollTop = 0;
    loadItems().catch(fail);
  };
export async function loadItems() {
  if (!state.summary) return;
  const seq = ++version,
    jobId = state.jobId;
  const qs = new URLSearchParams({ after: cursors.at(-1) });
  if (state.filter) qs.set("state", state.filter);
  if (state.batchFilter) qs.set("batch", state.batchFilter);
  if (state.itemSearch) qs.set("q", state.itemSearch);
  const page = await api(path() + "/items?" + qs);
  if (seq !== version || state.jobId !== jobId) return;
  state.rows = page;
  $("first").disabled = $("prev").disabled = cursors.length <= 1;
  const n = state.filter ? counts()[state.filter] : sum(counts());
  $("next").disabled = page.length < PAGE_SIZE || (n != null && n <= cursors.length * PAGE_SIZE);
  $("page-info").textContent = `第 ${cursors.length} 页`;
  const eligible = new Set(page.filter((r) => ACTIONABLE.has(r.state)).map((r) => r.id));
  for (const id of state.chosen) if (!eligible.has(id)) state.chosen.delete(id);
  $("items-empty").hidden = !!page.length;
  const body = $("items");
  const previous = new Map([...body.children].map((tr) => [tr.dataset.id, tr]));
  page.forEach((row, i) => {
    let tr = previous.get(String(row.id));
    const key = JSON.stringify(row);
    if (tr?.rowKey !== key) {
      const focused = tr?.contains(document.activeElement) && document.activeElement;
      const node = itemRow(row);
      node.dataset.id = row.id;
      node.rowKey = key;
      if (tr) tr.replaceWith(node);
      if (focused)
        node
          .querySelector(focused.tagName === "INPUT" ? "input:not(:disabled), button" : "button")
          .focus({ preventScroll: true });
      tr = node;
    }
    if (body.children[i] !== tr) body.insertBefore(tr, body.children[i] || null);
    const box = tr.querySelector("input");
    box.checked = state.chosen.has(row.id);
  });
  while (body.children.length > page.length) body.lastChild.remove();
  updateBulk();
}
function itemRow(r) {
  const box = h("input", {
    type: "checkbox",
    disabled: !ACTIONABLE.has(r.state),
    checked: state.chosen.has(r.id),
    "aria-label": "选择 " + r.query_id,
    dataset: { id: r.id },
    onchange: () => {
      box.checked ? state.chosen.add(r.id) : state.chosen.delete(r.id);
      $("bulk-scope").value = "selected";
      updateBulk();
    },
  });
  const status = r.contentFiltered ? "filtered" : r.state;
  const tokens =
    r.inputTokens != null || r.outputTokens != null
      ? fmtN((r.inputTokens || 0) + (r.outputTokens || 0))
      : "—";
  const cost = r.cost != null && money({ [r.currency || "unknown"]: r.cost });
  const preview = r.error ? errMsg(r.error) : r.preview;
  return h(
    "tr",
    {
      onclick: guard((e) => {
        if (!e.target.closest(".chk") && !getSelection()?.toString()) return openItem(r.id);
      }),
    },
    h("td", { class: "chk" }, box),
    h(
      "td",
      { title: r.query_id },
      h(
        "button",
        { class: "id", "aria-label": r.query_id },
        h("span", { class: "ellipsis" }, r.query_id.slice(0, -5)),
        h("span", {}, r.query_id.slice(-5)),
      ),
      state.summary.batches.length > 1 && h("small", { class: "ellipsis" }, r.batch),
    ),
    h("td", {}, badge(status)),
    h("td", {}, h("div", { class: "clamp", title: r.inputPreview }, r.inputPreview || "—")),
    h(
      "td",
      {},
      h("span", { class: "narrow-input clamp", hidden: !!preview }, r.inputPreview),
      h("div", { class: "clamp" + (r.error ? " bad" : ""), title: preview }, preview || "—"),
      r.state === "waiting" && state.summary.state !== "paused" && h("small", {}, fmtTime(r.next)),
    ),
    h(
      "td",
      {
        class: "num",
        title: [
          r.inputTokens != null && "输入 " + fmtN(r.inputTokens),
          r.outputTokens != null && "输出 " + fmtN(r.outputTokens),
          cacheLabel(r),
        ]
          .filter(Boolean)
          .join(" · "),
      },
      tokens,
      cost && h("small", {}, cost),
    ),
    h("td", { class: "num", title: `尝试 ${r.attempts} 次` }, fmtDuration(r.durationMs)),
    h("td", {}, icon("right")),
  );
}
function clearSelection() {
  state.chosen.clear();
  for (const box of $("items").querySelectorAll("input:checked")) box.checked = false;
}

const targetState = () => state.filter || "held";
function updateBulk() {
  if (!state.summary) return;
  const eligible = state.rows.filter((r) => ACTIONABLE.has(r.state));
  const all = $("select-page");
  const n = state.chosen.size;
  all.disabled = !eligible.length;
  all.checked = !!eligible.length && eligible.every((r) => state.chosen.has(r.id));
  all.indeterminate = !!n && !all.checked;

  const target = targetState();
  const c = counts();
  const available =
    ACTIONABLE.has(state.filter) ||
    (!state.filter && (eligible.length > 0 || [...ACTIONABLE].some((s) => c[s])));
  $("rows-pane").classList.toggle("has-actions", available);
  $("bulk").hidden = !available;
  if (!available) return;
  const pending = $("item-search").value.trim() !== state.itemSearch;
  const canFilter = !!c[target] && !state.itemSearch && !pending;
  const selector = $("bulk-scope");
  const chosen = $("selected-count"),
    matches = $("bulk-filtered-option");
  chosen.textContent = n ? `已选 ${fmtN(n)} 条` : "请选择请求";
  chosen.disabled = !n;
  matches.textContent = `全部${target === "skipped" ? "已跳过" : label(target)} · ${fmtN(c[target])} 条`;
  matches.disabled = !canFilter;
  if (!n || !canFilter) selector.value = canFilter ? "filtered" : "selected";
  selector.disabled = !n || !canFilter;
  selector.title = selector.selectedOptions[0]?.textContent || "";
  $("bulk").dataset.selected = String(!filtered() && !!n);
  const disabled = pending || !(filtered() ? canFilter : n);
  $("bulk-retry").disabled = $("bulk-patch").disabled = disabled;
  const native = new Set(state.summary.batches
    .filter((b) => b.config.execution === "batch" && b.counts.held)
    .map((b) => b.batch));
  $("bulk-online").hidden = filtered()
    ? target !== "held" || !(state.batchFilter ? native.has(state.batchFilter) : native.size)
    : !n || !state.rows.every((r) => !state.chosen.has(r.id) || (r.state === "held" && native.has(r.batch)));
  $("bulk-online").disabled = disabled;
  $("bulk-skip").disabled =
    disabled ||
    (filtered()
      ? target === "skipped"
      : !eligible.some((r) => state.chosen.has(r.id) && r.state !== "skipped"));
}

$("select-page").onchange = () => {
  state.chosen.clear();
  for (const box of $("items").querySelectorAll("input:not(:disabled)")) {
    box.checked = $("select-page").checked;
    if (box.checked) state.chosen.add(Number(box.dataset.id));
  }
  $("bulk-scope").value = "selected";
  updateBulk();
};
$("bulk-scope").onchange = updateBulk;

for (const action of ["retry", "online", "skip", "patch"]) {
  $("bulk-" + action).onclick = guard(async () => {
    if (state.bulkBusy || $("bulk-" + action).disabled) return;
    const job = state.summary,
      rows = state.rows;
    const scope = filtered()
      ? { state: targetState(), ...(state.batchFilter && { batch: state.batchFilter }) }
      : {
          ids: rows
            .filter((r) => state.chosen.has(r.id) && (action !== "skip" || r.state !== "skipped"))
            .map((r) => r.id),
        };
    const active = () => state.jobId === job.id;
    state.bulkBusy = true;
    try {
      await operate(action, {
        job,
        scope,
        rows,
        active,
        onApplied() {
          if (!active()) return;
          clearSelection();
          updateBulk();
        },
      });
    } finally {
      state.bulkBusy = false;
      updateBulk();
    }
  });
}
