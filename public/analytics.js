import { $, api, path, state, fmtN, fmtCompact, fmtDuration, h, sum, label, icon, COLORS } from "./ui.js";

const scales = {
  requests: [
    ["成功", "var(--run)"],
    ["失败", "var(--bad)"],
  ],
  tokens: [
    ["输入", "var(--run)"],
    ["输出", "var(--data-secondary)"],
  ],
  duration: [["分段均值", "var(--data-secondary)"]],
};
function dot(color) {
  return h("i", { class: "swatch", style: "--color:" + color, "aria-hidden": "true" });
}

function spanLabel(step) {
  if (step < 60_000) return step / 1000 + " 秒";
  if (step < 3600_000) return step % 60_000 ? step / 1000 + " 秒" : step / 60_000 + " 分钟";
  if (step < 86400_000) return step / 3600_000 + " 小时";
  return step / 86400_000 + " 天";
}
function timeLabel(t, step) {
  const d = new Date(t);
  const date = `${d.getMonth() + 1}/${d.getDate()}`;
  const clock = d.toTimeString().slice(0, step % 60_000 === 0 ? 5 : 8);
  return step >= 86400_000 ? date : step >= 3600_000 ? date + " " + clock : clock;
}

// Use a single scalable plot. Text, legends and the inspection target stay in
// HTML so axes stay sharp at every width. Missing measurements break the line.
export function svg(name, props, ...children) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [k, v] of Object.entries(props)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}

export function curve(series, x, y, color, fill) {
  const nodes = [];
  let line = "",
    start = 0;
  for (let i = 0; i <= series.length; i++) {
    if (series[i] == null) {
      if (!line) continue;
      if (start === i - 1) {
        nodes.push(svg("circle", { cx: x(start), cy: y(series[start]), r: 3, fill: color }));
      } else {
        if (fill) nodes.push(svg("path", { d: line + ` L${x(i - 1)} 100 H${x(start)} Z`, fill }));
        nodes.push(
          svg("path", {
            d: line,
            stroke: color,
            fill: "none",
            "stroke-width": 2.15,
            "stroke-linejoin": "round",
            "vector-effect": "non-scaling-stroke",
          }),
        );
      }
      line = "";
    } else if (!line) {
      start = i;
      line = `M${x(i)} ${y(series[i])}`;
    } else {
      const mid = (x(i - 1) + x(i)) / 2;
      line += ` C${mid} ${y(series[i - 1])} ${mid} ${y(series[i])} ${x(i)} ${y(series[i])}`;
    }
  }
  return nodes;
}
// A missing sample has no latency. Keep that interval blank, but give
// measured zeroes a visible baseline and isolated observations a full bar.
function latencyBars(bins, height, mean) {
  const bars = bins.map((bin) => {
    if (bin.avgMs == null) return h("span");
    return h("span", {}, h("i", { style: `height:${(94 * bin.avgMs) / height}%` }));
  });
  return h(
    "div",
    { class: "latency-bars", "aria-hidden": "true" },
    bars,
    h("b", { style: `bottom:${(94 * mean) / height}%` }),
  );
}

// The graph and its legend use the same disjoint series. Keep unreported
// cache counters separate from measured zeroes, including in the tooltip.
function metrics(bins, key) {
  if (key === "duration") {
    let count = 0,
      elapsed = 0,
      peak = 0;
    const rows = bins.map((b) => {
      if (b.avgMs == null) return [];
      const n = b.durationSamples ?? b.success + b.failed;
      count += n;
      elapsed += b.durationMs ?? b.avgMs * n;
      peak = Math.max(peak, b.avgMs);
      return [b.avgMs];
    });
    const mean = elapsed / count;
    return {
      rows,
      defs: scales.duration,
      mean,
      fields: [
        ["整体均值", mean, "mean"],
        ["最高分段均值", peak, scales.duration[0][1]],
        ["计时次数", count],
      ],
    };
  }
  const tokens = key === "tokens";
  const defs = [...scales[key]];
  const read = tokens && bins.some((b) => b.cacheRead != null);
  const write = tokens && bins.some((b) => b.cacheWrite != null);
  if (read || write) defs[0] = ["其他输入", "var(--run)"];
  if (read) defs.splice(-1, 0, ["命中", "var(--data-hit)"]);
  if (write) defs.splice(-1, 0, ["写入", "var(--data-write)"]);
  const rows = bins.map((b) => {
    if (!tokens) return [b.success, b.failed];
    if (!b.tokenSamples) return [];
    const row = [Math.max(0, b.input - (b.cacheRead || 0) - (b.cacheWrite || 0))];
    if (read) row.push(b.cacheRead);
    if (write) row.push(b.cacheWrite);
    return [...row, b.output];
  });
  const totals = defs.map((_, i) => rows.reduce((n, row) => n + (row[i] ?? 0), 0));
  const fields = [
    [tokens ? "总用量" : "尝试次数", sum(totals)],
    ...defs.map(([name, color], i) => [name, totals[i], color]),
  ];
  return { rows, defs, fields };
}

function plotLegend(id, key, fields, step, bounds) {
  const previous = $(id + "-legend");
  const readings = previous?.dataset.metric === key && previous.querySelectorAll("data");
  const entries = fields.map(([label, value, ink], index) => {
    const duration = key === "duration" && index < 2;
    const amount = duration ? fmtDuration(value) : fmtCompact(value);
    const last = readings[index];
    const changed = last?.dataset.name === label && last.textContent !== amount;
    const title = duration ? fmtN(Math.round(value)) + " ms" : fmtN(value);
    return h(
      "div",
      {},
      h("dt", { class: ink === "mean" ? "mean-key" : "" }, ink && ink !== "mean" && dot(ink), label),
      h(
        "dd",
        {},
        h("data", { value, dataset: { name: label }, class: changed ? "refreshed" : "", title }, amount),
      ),
    );
  });
  return h(
    "div",
    { id: id + "-legend", class: "plot-info", dataset: { metric: key } },
    h(
      "dl",
      { style: "--columns:" + entries.length, class: entries.length > 3 ? "split-input" : "" },
      entries,
    ),
    h(
      "small",
      {},
      "每 " + spanLabel(step),
      bounds.approximate && h("span", { title: "已清理的任务按保留的时间段近似归入统计" }, "含摘要"),
    ),
  );
}

function seriesGraph(id, defs, rows, height, stacked) {
  const n = rows.length;
  const w = 520 / n;
  const barWidth = Math.min(36, w * 0.68);
  const x = (i) => (i + 0.5) * w;
  const y = (v) => 100 - (94 * v) / height;
  const shade = id + "-shade";
  const graph = svg(
    "svg",
    { viewBox: "0 0 520 100", preserveAspectRatio: "none", "aria-hidden": true },
    svg(
      "defs",
      {},
      svg(
        "linearGradient",
        { id: shade, x1: 0, y1: 0, x2: 0, y2: 1 },
        ...[0.29, 0.025].map((v, i) =>
          svg("stop", { offset: i, "stop-color": defs[0][1], "stop-opacity": v }),
        ),
      ),
    ),
  );
  // Use the same edge light as the in-app meters. Keep the full colour
  // at the base so very short columns still match their legend.
  for (const [i, [, color]] of defs.entries()) {
    graph.firstChild.append(
      svg(
        "linearGradient",
        {
          id: shade + i,
          x1: 0,
          y1: 0,
          ...(stacked ? { x2: 0, y2: 1 } : { gradientUnits: "userSpaceOnUse", x2: 520, y2: 0 }),
        },
        svg("stop", { offset: 0, "stop-color": "color-mix(in srgb, " + color + " 78%, white)" }),
        svg("stop", { offset: 1, "stop-color": color }),
      ),
    );
  }
  if (stacked) {
    rows.forEach((row, i) => {
      let base = 0;
      row.forEach((a, j) => {
        if (a)
          graph.append(
            svg("rect", {
              x: x(i) - barWidth / 2,
              y: y(a + base),
              width: barWidth,
              height: 100 - y(a),
              rx: Math.min(3, w * 0.25),
              fill: `url(#${shade}${j})`,
            }),
          );
        base += a;
      });
    });
  } else {
    defs.forEach((_, j) => {
      const values = rows.map((a) => a[j]);
      if (j && !values.some(Boolean)) return;
      graph.append(...curve(values, x, y, `url(#${shade}${j})`, j ? null : `url(#${shade})`));
    });
  }
  return graph;
}

export function plot(id, bins, step, key, bounds = {}) {
  const live = id === "activity";
  const latency = key === "duration";
  if (latency && !bins.some((b) => b.avgMs != null))
    return h("div", { class: "history-empty" }, "暂无有效耗时");
  const stacked = key === "tokens";
  if (stacked && !bins.some((b) => b.tokenSamples))
    return h("div", { class: "history-empty" }, "暂无用量记录");
  const { defs, rows, fields, mean } = metrics(bins, key);
  const max = Math.max(1, ...rows.map((v) => (stacked ? sum(v) : Math.max(0, ...v))));
  const unit = 10 ** Math.floor(Math.log10(max));
  const height = Math.ceil((Math.ceil((max / unit) * 2) * unit) / 2);
  const n = rows.length;
  const pretty = key === "duration" ? fmtDuration : fmtCompact;
  const startAt = (i) => Math.max(bins[i].start, bounds.first ?? -Infinity);
  const tick = (i) =>
    live
      ? i === n - 1
        ? "现在"
        : (n - i - 1) * 5 + " 秒前"
      : timeLabel(i === n - 1 && n > 1 ? (bounds.last ?? startAt(i)) : startAt(i), step);
  const tip = h("div", { class: "chart-tip", hidden: true });
  const cursor = h("i", { class: "guide-line", hidden: true });
  const plot = h(
    "div",
    {
      class: "plot",
      role: "slider",
      tabIndex: 0,
      "aria-label": live ? "近一分钟请求记录" : "任务趋势",
      "aria-valuemin": 1,
      "aria-valuemax": n,
      "aria-valuenow": n,
    },
    latency ? latencyBars(bins, height, mean) : seriesGraph(id, defs, rows, height, stacked),
    cursor,
    tip,
  );
  let selected = -1;
  function inspect(i) {
    i = Math.min(n - 1, Math.max(0, i));
    if (i === selected && !tip.hidden) return;
    selected = i;
    const row = rows[i];
    const from = startAt(i);
    const end = Math.min(bins[i].start + step, bounds.last ?? Infinity);
    const title = live
      ? `${(n - i - 1) * 5} – ${(n - i) * 5} 秒前`
      : timeLabel(from, step) + (latency && end > from ? " – " + timeLabel(end, step) : "");
    const items = row.map((v, j) => [
      defs[j][1],
      defs[j][0],
      v == null ? "—" : latency ? fmtDuration(v) : fmtN(v),
    ]);
    if (key === "tokens" && row.length && bins[i].tokenSamples < bins[i].success + bins[i].failed)
      items.push([null, "已报", `${bins[i].tokenSamples}/${bins[i].success + bins[i].failed} 次`]);
    if (latency && row.length) {
      const b = bins[i];
      items.push([null, "已计时", fmtN(b.durationSamples ?? b.success + b.failed) + " 次"]);
    }
    if (!row.length)
      items.push([null, latency && bins[i].success + bins[i].failed ? "未记录耗时" : "暂无数据"]);
    tip.replaceChildren(
      h("b", {}, title),
      ...items.map(([color, label, amount]) =>
        h("div", {}, color && dot(color), label, amount && h("strong", {}, amount)),
      ),
    );
    plot.setAttribute("aria-valuenow", i + 1);
    plot.setAttribute("aria-valuetext", [title, ...items.map((r) => r.slice(1).join(" "))].join("，"));
    tip.hidden = cursor.hidden = false;
    const position = (i + 0.5) / n;
    cursor.style.left = 100 * position + "%";
    tip.style.left = `clamp(0px, ${100 * position}% ${position > 0.5 ? "- var(--tip-width) - 10px" : "+ 10px"}, 100% - var(--tip-width))`;
  }
  plot.onpointermove = plot.onpointerdown = (e) => {
    const rect = plot.getBoundingClientRect();
    inspect(Math.floor(((e.clientX - rect.left) / rect.width) * n));
  };
  plot.onblur = plot.onpointerleave = () => {
    tip.hidden = cursor.hidden = true;
  };
  plot.onfocus = () => inspect(selected < 0 ? n - 1 : selected);
  plot.onkeydown = (e) => {
    if (e.key === "Escape") return plot.onblur();
    const i = {
      ArrowLeft: selected - 1,
      ArrowRight: selected + 1,
      ArrowUp: selected + 1,
      ArrowDown: selected - 1,
      Home: 0,
      End: n - 1,
    }[e.key];
    if (i != null) {
      e.preventDefault();
      inspect(i);
    }
  };
  const ticks = [...new Set([0, Math.floor(n / 3), Math.floor((n * 2) / 3), n - 1])];
  return h(
    "div",
    { class: "plot-body" + (latency ? " latency" : "") },
    plotLegend(id, key, fields, step, bounds),
    h(
      "div",
      { class: "plot-grid" },
      h("div", { class: "y-axis" }, h("span", {}, pretty(height)), h("span", {}, "0")),
      plot,
      h(
        "div",
        { class: "x-axis" },
        ticks.map((i) => h("span", { style: `--tick:${(100 * (i + 0.5)) / n}%` }, tick(i))),
      ),
    ),
  );
}

let series,
  mode = "requests",
  timer,
  lastFetch = 0,
  revision,
  generation = 0;
function paintTrend() {
  if (!series) return;
  const { bins, step } = series;
  const tabs = $("trend-modes");
  for (const b of tabs.children) b.setAttribute("aria-pressed", String(b.dataset.key === mode));
  $("trend-chart").replaceChildren(plot("trend", bins, step, mode, series));
}
function setupTrend() {
  const tabs = h(
    "div",
    { id: "trend-modes", class: "segmented", role: "group", "aria-label": "趋势指标" },
    Object.entries({ requests: "请求", tokens: "Token", duration: "耗时" }).map(([key, title]) =>
      h(
        "button",
        {
          dataset: { key },
          onclick: () => {
            if (mode !== key) {
              mode = key;
              paintTrend();
              $("trend-chart").firstChild.classList.add("transition-in");
            }
          },
        },
        title,
      ),
    ),
  );
  $("trend").replaceChildren(h("header", {}, h("h2", {}, "运行趋势"), tabs), h("div", { id: "trend-chart" }));
}
export function resetAnalytics() {
  clearTimeout(timer);
  timer = series = revision = null;
  generation++;
  lastFetch = 0;
  mode = "requests";
  $("analytics").hidden = true;
  $("trend").replaceChildren();
  $("distribution").replaceChildren();
}

function distribution(counts, select) {
  const el = $("distribution");
  const keys = ["succeeded", "running", "queued", "held", "waiting", "skipped"].filter((k) => counts[k]);
  const total = sum(counts);
  const colors = { ...COLORS, queued: "var(--queued)" };
  if (el.dataset.keys !== keys.join() || !el.childElementCount) {
    el.dataset.keys = keys.join();
    el.replaceChildren(
      h("header", {}, h("h2", {}, "请求分布")),
      h(
        "div",
        { class: "donut-layout" },
        h(
          "button",
          { class: "donut", onclick: () => select(""), "aria-label": "查看全部请求" },
          h("b", {}),
          h("small", {}, "总请求"),
        ),
        h(
          "div",
          { class: "legend-list" },
          ...keys.map((k) =>
            h("button", { onclick: () => select(k) }, dot(colors[k]), label(k), h("b", {}), icon("right")),
          ),
        ),
      ),
    );
  }
  const ring = el.querySelector(".donut");
  ring.firstChild.textContent = fmtN(total);
  let angle = 0;
  const stops = keys.map((k) => {
    const start = angle;
    angle += (counts[k] / total) * 360;
    return `${colors[k]} ${start}deg ${angle}deg`;
  });
  ring.style.setProperty("--segments", `conic-gradient(${stops.join(",")})`);
  el.querySelectorAll(".legend-list b").forEach((node, i) => (node.textContent = fmtN(counts[keys[i]])));
}

// Fetch history only when additional attempts settle. Keep the last render
// through SSE bursts, flush the final count on pause or completion.
export function analytics(j, select) {
  if (j.concludedAttempts < 2) return;
  distribution(j.counts, select);
  for (const btn of $("distribution").querySelectorAll("button")) {
    btn.disabled = !select;
    if (!select) btn.setAttribute("aria-label", btn.textContent);
  }
  if (!series && revision == null) $("analytics").hidden = false;
  if (revision === j.concludedAttempts || document.hidden) return;
  const active = ["running", "preflight"].includes(j.state);
  if (timer && active) return;
  clearTimeout(timer);
  const seq = ++generation;
  timer = setTimeout(
    async () => {
      timer = null;
      if (document.hidden || state.jobId !== j.id) return;
      lastFetch = Date.now();
      const target = state.summary.concludedAttempts;
      try {
        const result = await api(path(j.id) + "/trend");
        if (seq !== generation || state.jobId !== j.id) return;
        revision = target;
        if (!result.bins.length) {
          $("analytics").hidden = true;
          return;
        }
        if (!series) setupTrend();
        series = result;
        $("analytics").hidden = false;
        paintTrend();
      } catch {
        if (seq === generation) $("analytics").hidden = true;
      }
    },
    active ? Math.max(0, 10000 + lastFetch - Date.now()) : 0,
  );
}
