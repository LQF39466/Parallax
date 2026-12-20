import { monitor } from "./monitor.js";
import { $, h, sheet, fmtCompact, fmtDuration, fmtN, money, icon } from "./ui.js";
import { family, providerName } from "./families.js";
import { aggregate } from "./tasks.js";
import { arrange } from "./motion.js";
import { curve, plot, svg } from "./analytics.js";
import { inspectUsage } from "./billing.js";
import { byModel, spending } from "./spending.js";

const price = (code, value) => money({ [code]: value }, 4);
const text = (el, value) => {
  if (el.textContent !== String(value)) el.textContent = value;
};
function activity(data) {
  const bins = Array.from({ length: 12 }, () => ({ success: 0, failed: 0 }));
  for (const list of Object.values(data.activity)) list.forEach((n, i) => (bins[i].success += n));
  for (const list of Object.values(data.activityFailed || {})) list.forEach((n, i) => (bins[i].failed += n));
  return bins;
}

function throughput(target, bins) {
  const key = JSON.stringify(bins);
  if (target.signature === key) return;
  target.signature = key;
  target.replaceChildren(
    h("header", {}, h("h2", {}, "请求结果"), h("small", {}, "近 1 分钟")),
    plot("activity", bins, 5000, "requests"),
  );
}

// All rows share the model, meter and numeric tracks. Keep each meter
// mounted across live updates, including when a channel changes rank.
function channelRows(list, entries, status, mode) {
  const idle = mode === "idle";
  const detail = mode === "detail";
  const signature = JSON.stringify([
    status.probeMax,
    entries.map(([key, c]) => [
      key,
      c.cap,
      c.inFlight,
      ...(detail ? [c.mode, c.interval, c.cooldown > Date.now() && c.cooldown] : []),
    ]),
  ]);
  if (list.signature === signature) return;
  list.signature = signature;
  const slots = Math.max(2, fmtN(status.probeMax).length);
  list.style.setProperty("--digits", slots + "ch");
  const now = Date.now();
  arrange(
    list,
    entries.map(([id, control]) => ({ id, control })),
    ({ id, control: c }, row) => {
      if (!row) {
        const [provider, ...segments] = id.split(":");
        const model = segments.join(":");
        row = h(
          "span",
          { class: "channel-row", title: id + (idle ? " · 自动并发窗口" : " · 在途 / 自动并发窗口") },
          family(model, provider) || icon("model"),
          h(
            "span",
            { class: "channel-label" },
            h("span", { class: "ellipsis" }, model || providerName(provider)),
            detail && h("small"),
          ),
          h("span", { class: "channel-meter", "aria-hidden": "true" }, h("i")),
          idle ? h("small", {}, "窗口") : h("b"),
          !idle && h("span", { class: "channel-separator" }, "/"),
          h(idle ? "b" : "small"),
        );
      }
      if (detail) {
        const note = row.children[1].lastChild;
        const cooling = c.cooldown > now;
        note.className = cooling ? "cool" : "";
        text(
          note,
          cooling
            ? "冷却至 " + new Date(c.cooldown).toLocaleTimeString()
            : [c.mode === "probe" ? "自动探测" : "自适应", c.interval && "间隔 " + fmtDuration(c.interval)]
                .filter(Boolean)
                .join(" · "),
        );
      }
      const fraction = idle ? c.cap / status.probeMax : c.inFlight / c.cap;
      row.children[2].firstChild.style.width = Math.min(100, 100 * fraction) + "%";
      if (!idle) text(row.children[3], fmtN(c.inFlight));
      text(row.lastChild, fmtN(c.cap));
      return row;
    },
  );
}

function liveDetails(status, bins) {
  const target = $("load-details");
  if (!target || !$("sheet").open) return;
  const rows = Object.entries(status.controls);
  const section = target.firstChild;
  text(section.querySelector("data"), fmtN(status.active));
  section.lastChild.hidden = rows.length > 0;
  channelRows(section.querySelector(".channel-details"), rows, status, "detail");
  throughput(target.lastChild, bins);
}

function loadPanel() {
  let current, bins, trace, peak, lastTrace;
  const active = h("strong"),
    caption = h("span"),
    peakValue = h("b"),
    interval = h("small", {}, "近 60 秒"),
    tag = h("small");
  const speed = h("b"),
    success = h("b"),
    failed = h("b");
  const graph = svg("svg", { viewBox: "0 0 520 100", preserveAspectRatio: "none", "aria-hidden": "true" });
  const marker = h("i", { class: "trace-point" });
  const cursor = h("i", { class: "trace-cursor", hidden: true });
  const sample = h("div", { class: "load-graph" }, graph, marker, cursor);
  const windows = h("div", { class: "learned" });
  const idle = h("div", { hidden: true }, windows, h("small", {}, "暂无实时请求"));
  const channels = h("div", { class: "instant-channels" });
  const details = () => {
    sheet(
      "自动并发",
      h(
        "div",
        { id: "load-details" },
        h(
          "section",
          {},
          h(
            "div",
            { class: "channel-caption" },
            h("h3", {}, "在途 ", h("data")),
            h("small", {}, "全局安全上限 " + fmtN(current.globalMax)),
          ),
          h(
            "div",
            { class: "channel-caption" },
            h("small", {}, "实时通道"),
            h("small", {}, "在途 / 自动窗口"),
          ),
          h("div", { class: "channel-details" }),
          h("small", {}, "暂无实时通道"),
        ),
        h("section", { class: "chart-panel" }),
      ),
      h("small", {}, "实时请求按通道自动调节。稳定满载时逐步提高，并发受限后回退。原生 Batch 不计入在途数。"),
    );
    liveDetails(current, bins);
  };
  const card = h(
    "button",
    { class: "load-button", onclick: details, "aria-label": "查看自动并发与限流" },
    h("span", { class: "instrument-head" }, h("b", {}, "实时并发", icon("right")), tag),
    h(
      "span",
      { class: "load-number" },
      active,
      h("span", { class: "peak-value" }, caption, peakValue),
      interval,
    ),
    sample,
    idle,
    channels,
    h(
      "span",
      { class: "load-footer", title: "最近 60 秒已结束的请求，含重试" },
      h("span", {}, "请求 / 秒", speed),
      h("span", {}, "成功", success),
      h("span", {}, "失败", failed),
    ),
  );
  $("load").replaceChildren(card);
  function updateCursor(index) {
    cursor.hidden = index == null || trace[index] == null;
    peakValue.hidden = !peak;
    text(peakValue, fmtN(cursor.hidden ? peak : trace[index]));
    text(caption, peak ? "峰值" : "在途");
    if (cursor.hidden) {
      text(interval, "近 60 秒");
      return;
    }
    const x = index / (trace.length - 1);
    cursor.style.left = x * 100 + "%";
    cursor.style.setProperty("--top", 100 - (92 * trace[index]) / peak + "%");
    text(interval, index === trace.length - 1 ? "当前秒" : trace.length - 1 - index + " 秒前");
  }
  let hover;
  sample.onpointermove = (e) => {
    const r = sample.getBoundingClientRect();
    hover = Math.round(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * (trace.length - 1));
    updateCursor(hover);
  };
  sample.onpointerleave = () => {
    hover = null;
    updateCursor(null);
  };
  return (status, recent) => {
    current = status;
    bins = recent;
    trace = current.concurrency;
    peak = Math.max(...trace);
    const controls = Object.entries(current.controls);
    const cooling = controls.filter(([, c]) => c.cooldown > Date.now()).length;
    text(tag, cooling ? cooling + " 个通道冷却" : "自动调节");
    tag.className = cooling ? "limited" : "";
    text(active, fmtN(current.active));
    const ok = bins.reduce((s, b) => s + b.success, 0);
    const errors = bins.reduce((s, b) => s + b.failed, 0);
    text(speed, ((ok + errors) / 60).toLocaleString("zh-CN", { maximumFractionDigits: 2 }));
    text(success, fmtN(ok));
    text(failed, fmtN(errors));
    failed.className = errors ? "bad" : "";
    idle.hidden = !!peak;
    sample.hidden = !peak;
    channels.hidden = !peak || !controls.length;
    // Keep active channels above idle ones without reshuffling every time
    // an individual request finishes. Equal windows keep their service order.
    const ordered = controls.sort(
      ([, a], [, b]) => Number(b.inFlight > 0) - Number(a.inFlight > 0) || b.cap - a.cap,
    );
    if (peak) channelRows(channels, ordered.slice(0, 3), status, "live");
    updateCursor(peak ? hover : null);
    if (!peak) {
      idle.lastChild.hidden = ordered.length > 0;
      channelRows(windows, ordered.slice(0, 6), status, "idle");
    } else if (lastTrace !== trace.join()) {
      lastTrace = trace.join();
      const y = (v) => 100 - (92 * v) / peak;
      const x = (i) => (520 * i) / (trace.length - 1);
      graph.replaceChildren(
        svg(
          "defs",
          {},
          svg(
            "linearGradient",
            { id: "load-fill", x1: 0, y1: 0, x2: 0, y2: 1 },
            ...[0.34, 0.14, 0.015].map((op, i) =>
              svg("stop", { offset: i / 2, "stop-color": "var(--run)", "stop-opacity": op }),
            ),
          ),
          svg(
            "linearGradient",
            { id: "load-line", gradientUnits: "userSpaceOnUse", x1: 0, y1: 0, x2: 520, y2: 0 },
            ...["var(--data-soft)", "var(--run)", "var(--accent)"].map((c, i) =>
              svg("stop", { offset: i / 2, "stop-color": c }),
            ),
          ),
        ),
        ...curve(trace, x, y, "url(#load-line)", "url(#load-fill)"),
      );
      marker.style.top = y(trace.at(-1)) + "%";
    }
    liveDetails(status, bins);
  };
}

let authorized = false;
function moneyPanel() {
  let jobs, change;
  const value = h("strong"),
    prediction = h("b"),
    incomplete = h("small"),
    count = h("b"),
    perThousand = h("b");
  const numbers = h("div", { class: "bill-numbers" });
  const selector = h("select", { "aria-label": "统计币种" });
  const scope = h(
    "div",
    { class: "segmented", role: "group", "aria-label": "预测范围" },
    ["全量预测", "当前授权"].map((name, i) =>
      h(
        "button",
        {
          "aria-label": name,
          title: i ? "仅预测已获授权的队列和在途请求" : "包含暂停和待确认任务",
          onclick: () => {
            if (authorized === !!i) return;
            authorized = !!i;
            change();
          },
        },
        name,
      ),
    ),
  );
  const header = h(
    "header",
    { class: "instrument-head" },
    h("button", { onclick: details }, "费用", icon("right")),
    scope,
  );
  const entries = ["平台回执", "本地估价", "预计新增"];
  const legend = entries.map((name, i) =>
    h("span", { class: "bill-key bill-" + i }, h("i"), name, h("small"), h("b")),
  );
  const bars = entries.map((name, i) => h("i", { class: "bill-" + i }));
  function details() {
    inspectUsage(aggregate(jobs), jobs, { authorized });
  }
  numbers.append(
    h(
      "div",
      {},
      h("span", {}, "已核算", selector),
      h("button", { onclick: details, "aria-label": "查看已核算费用" }, value),
    ),
    h("span", {}, h("span", {}, "预计总额"), prediction),
  );
  $("outlay").replaceChildren(
    header,
    h(
      "div",
      { class: "money-details" },
      numbers,
      h(
        "button",
        { class: "bill-details", onclick: details, "aria-label": "查看费用预测明细" },
        h("span", { class: "bill-meter", "aria-hidden": "true" }, bars),
        h("span", { class: "bill-keys" }, legend),
      ),
      incomplete,
      h(
        "div",
        { class: "bill-foot" },
        h("span", { title: "当前预测范围内排队、等待重试和在途的请求" }, "剩余请求", count),
        h("span", { title: "按同币种已核算费用和计费次数折算" }, "每千次均价", perThousand),
      ),
    ),
  );
  return (data, buckets, code, select) => {
    jobs = data.jobs;
    change = () => select(code);
    selector.hidden = buckets.size < 2;
    if (selector.signature !== [...buckets.keys()].join()) {
      selector.signature = [...buckets.keys()].join();
      selector.replaceChildren(...[...buckets.keys()].map((c) => h("option", { value: c }, c)));
    }
    selector.value = code;
    selector.onchange = () => select(selector.value);
    scope.firstChild.setAttribute("aria-pressed", String(!authorized));
    scope.lastChild.setAttribute("aria-pressed", String(authorized));
    const b = buckets.get(code);
    const values = [b?.receipts || 0, b?.estimates || 0, b?.future || 0];
    const spent = values[0] + values[1];
    const total = spent + values[2];
    const showForecast = b && !b.missing;
    text(value, b?.known ? price(code, spent) : "—");
    value.title = b?.known ? money({ [code]: spent }, 8) : "暂无可核算费用";
    text(prediction, showForecast ? price(code, total) : "—");
    // Scale both amounts together when sub-cent precision needs extra digits.
    numbers.style.setProperty(
      "--amount-length",
      Math.max(value.textContent.length, prediction.textContent.length),
    );
    prediction.title = showForecast ? money({ [code]: total }, 8) : "缺少可用于预测的样本或单价";
    incomplete.hidden = !b?.missing;
    text(incomplete, b?.missing ? b.missing + " 个 Job 缺少单价或用量" : "");
    text(count, fmtN(b?.remaining) + " 条");
    text(perThousand, b?.billed && !b.missing ? price(code, (1000 * spent) / b.billed) : "—");
    const scale = showForecast ? total : spent;
    // Round the boundaries of the stack so its displayed shares add to 100%.
    let boundary = 0;
    values.forEach((v, i) => {
      const known = i === 2 ? showForecast : b?.known;
      const fraction = v && known ? (100 * v) / scale : 0;
      bars[i].style.width = fraction + "%";
      bars[i].title = entries[i] + " · " + price(code, v);
      const share = Math.round(boundary + fraction) - Math.round(boundary);
      boundary += fraction;
      text(legend[i].children[1], showForecast && scale ? share + "%" : "");
      text(legend[i].lastChild, known ? price(code, v) : "—");
    });
  };
}

function ranking(el, expanded = false, costMode = false) {
  let jobs,
    code,
    capacity = 4;
  const dashboard = el.id === "leaders";
  function expand() {
    const box = h("section", { class: "full-leaders" });
    sheet("模型排行", box);
    ranking(box, true, costMode)({ jobs }, code);
  }
  const list = h("div", { class: "leader-list" });
  const qty = h("small");
  const more = expanded
    ? h("span", { class: "group-count" }, qty, " 个模型")
    : h("button", { onclick: expand }, "模型排行", qty, icon("right"));
  const tabs = h(
    "div",
    { class: "segmented", role: "group", "aria-label": "排行指标" },
    ["Token", "费用"].map((label, i) =>
      h(
        "button",
        {
          onclick: () => {
            costMode = !!i;
            paint();
            list.scrollTop = 0;
          },
        },
        label,
      ),
    ),
  );
  const empty = h("small", { class: "rank-empty" }, "等待用量回执");
  const total = h("strong"),
    share = h("small");
  const aggregateRow = h("div", { class: "rank-summary" }, total, share);
  el.replaceChildren(
    h("header", { class: "instrument-head" }, more, tabs),
    ...(dashboard ? [aggregateRow] : []),
    list,
    empty,
  );
  if (dashboard)
    new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (!width || !height || !jobs) return;
      const columns = getComputedStyle(list).gridTemplateColumns.split(" ").length;
      const limit = Math.max(1, Math.min(14, Math.floor(height / 38))) * columns;
      if (capacity !== limit) {
        capacity = limit;
        paint();
      }
    }).observe(list);
  function paint() {
    const rows = byModel(jobs, code, costMode);
    text(qty, fmtN(rows.length));
    if (!expanded) more.title = "查看完整排行";
    tabs.firstChild.setAttribute("aria-pressed", String(!costMode));
    tabs.lastChild.setAttribute("aria-pressed", String(costMode));
    text(
      tabs.lastChild,
      costMode && code !== "unknown" && new Set(jobs.map((j) => j.budgetCurrency)).size > 1 ? code : "费用",
    );
    const key = costMode ? "cost" : "tokens";
    el.dataset.mode = key;
    empty.hidden = !!rows.length;
    list.hidden = !rows.length;
    const max = rows[0]?.[key] || 1;
    if (dashboard) {
      const sum = rows.reduce((n, r) => n + (r[key] || 0), 0);
      const partial = costMode && rows.some((r) => r.partial || r.cost == null);
      text(total, costMode ? (partial ? "≥ " : "") + price(code, sum) : fmtCompact(sum) + " Token");
      text(
        share,
        sum && !partial ? "首位占比 " + Math.round((100 * max) / sum) + "%" : partial ? "部分费用未知" : "",
      );
      aggregateRow.hidden = !rows.length;
      list.style.setProperty("--displayed", Math.max(1, Math.min(capacity, rows.length)));
    }
    const duplicateNames = new Set(),
      names = new Set();
    for (const row of rows) {
      if (names.has(row.model)) duplicateNames.add(row.model);
      names.add(row.model);
    }
    arrange(list, expanded ? rows : rows.slice(0, capacity), (row, node) => {
      if (!node) {
        node = h(
          "button",
          { class: "leader" },
          h("span", { class: "leader-no" }),
          family(row.model, row.provider) || icon("model"),
          h("span", { class: "leader-model ellipsis" }, row.model),
          h("b"),
          h("span", { class: "leader-track" }, h("i")),
        );
      }
      const v = row[key];
      const label = [providerName(row.provider), row.model].filter(Boolean).join(" · ");
      text(node.children[2], expanded || duplicateNames.has(row.model) ? label : row.model);
      node.onclick = () => inspectUsage(aggregate(row.jobs), row.jobs, { title: label });
      node.title =
        `${label} · ${row.jobs.length} 个 Job · ${fmtN(row.tokens)} Token` +
        (row.cost != null ? " · " + price(code, row.cost) : "") +
        (row.partial ? " · 部分费用未知" : "");
      const prefix = row.partial ? "≥ " : row.estimated ? "≈ " : "";
      const amount = v == null ? "—" : costMode ? prefix + price(code, v) : fmtCompact(v);
      if (expanded) {
        const rate =
          row.cost != null && row.tokens && !row.partial ? price(code, (1e6 * row.cost) / row.tokens) : null;
        const secondary = costMode
          ? fmtN(row.tokens) + " Token"
          : row.cost != null
            ? prefix + price(code, row.cost)
            : "费用未知";
        node.children[3].replaceChildren(amount, h("small", {}, secondary));
        if (rate) node.title += " · 每百万 Token 综合费用 " + rate;
      } else text(node.children[3], amount);
      node.setAttribute("aria-label", label + " " + amount + (costMode ? "" : " Token"));
      node.lastChild.firstChild.style.width = (100 * (v || 0)) / max + "%";
      return node;
    });
  }
  return (data, currency) => {
    jobs = data.jobs;
    code = currency;
    paint();
  };
}

let selected;
const renderLoad = loadPanel(),
  renderMoney = moneyPanel();
const renderLeaders = ranking($("leaders")),
  taskLeaders = ranking($("task-leaders"));
export function dashboard(data, show, allDays, find) {
  const task = data.taskId;
  $("dashboard").hidden = !show || !!task;
  $("live").hidden = !show || !task;
  if (!show) return;
  const bins = activity(data);
  const buckets = spending(data.jobs, !task && authorized);
  const currencies = [...buckets.keys()].sort();
  const code = buckets.has(selected) ? selected : currencies[0] || "USD";
  if (task) {
    const recent = bins.some((b) => b.success || b.failed);
    $("activity").hidden = !recent;
    if (recent) throughput($("activity"), bins);
    taskLeaders(data, code);
    $("task-leaders").hidden = !data.jobs.some((j) => j.concludedAttempts);
    $("live").hidden = !recent && $("task-leaders").hidden;
    return;
  }
  monitor(data, allDays, find);
  renderLoad(data.status, bins);
  renderMoney(data, buckets, code, (value) => {
    selected = value;
    dashboard(data, true, allDays, find);
  });
  renderLeaders(data, code);
}
