import { tokenSum } from "./usage.js";

const MAX_BINS = 36;
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map(
  (seconds) => seconds * 1000,
);

// The job and item indexes keep both reads local to this job. A retry is
// another attempt. Running and uncertain attempts have no known outcome.
const FINISHED = `FROM items i JOIN attempts a ON a.item=i.id
  WHERE i.job=? AND a.ended IS NOT NULL AND a.state IN ('succeeded','failed')`;

const METRICS = `
  sum(a.state='succeeded') AS success, sum(a.state='failed') AS failed,
  coalesce(${tokenSum("inputTokens")},0) AS input,
  coalesce(${tokenSum("outputTokens")},0) AS output,
  ${tokenSum("cacheReadTokens")} AS cacheRead,
  ${tokenSum("cacheWriteTokens")} AS cacheWrite,
  count(coalesce(json_extract(a.usage,'$.inputTokens'), json_extract(a.usage,'$.outputTokens'))) AS tokenSamples,
  coalesce(sum(a.ended-a.started) FILTER (WHERE a.ended>=a.started),0) AS durationMs,
  count(*) FILTER (WHERE a.ended>=a.started) AS durationSamples`;

function blank(start) {
  return {
    start,
    success: 0,
    failed: 0,
    input: 0,
    output: 0,
    cacheRead: null,
    cacheWrite: null,
    tokenSamples: 0,
    durationMs: 0,
    durationSamples: 0,
    avgMs: null,
  };
}

function average(b) {
  b.avgMs = b.durationSamples ? Math.round(b.durationMs / b.durationSamples) : null;
  return b;
}

function history(store, id) {
  const { first, last } = store.get(`SELECT min(a.ended) AS first, max(a.ended) AS last ${FINISHED}`, id);
  if (first == null) return { step: STEPS[0], bins: [] };

  // Anchor at the first completion, including the last one if it falls
  // exactly on a bucket boundary. Never extend the graph to the present.
  const span = last - first;
  const day = STEPS.at(-1);
  const step = STEPS.find((ms) => span < ms * MAX_BINS) ?? (Math.floor(span / (day * MAX_BINS)) + 1) * day;
  const bins = Array.from({ length: Math.floor(span / step) + 1 }, (_, index) => blank(first + index * step));
  for (const { slot, ...counts } of store.all(
    `SELECT CAST((a.ended-?)/? AS INTEGER) AS slot, ${METRICS}
    ${FINISHED} GROUP BY slot`,
    first,
    step,
    id,
  )) {
    average(Object.assign(bins[slot], counts));
  }
  return { first, last, step, bins };
}

// Keep at most 24 compact series per server, outside the SSE payloads.
export function createTrendReader(store) {
  const cache = new Map();
  return (id) => {
    if (store.db.isTransaction) return history(store, id);
    const entry = cache.get(id);
    const revision = store.metricsRevision(id);
    if (entry?.revision === revision) return entry.value;
    const value = history(store, id);
    if (!entry && cache.size === 24) cache.delete(cache.keys().next().value);
    cache.set(id, { revision, value });
    return value;
  };
}

// The overview uses fixed wall-clock windows, or a fitted range anchored at
// the first observed completion. Share each series across all dashboard tabs.
const WINDOWS = new Map([
  ["1h", [3_600_000, 90_000]],
  ["24h", [86_400_000, 1_800_000]],
  ["7d", [7 * 86_400_000, 14_400_000]],
]);
const GRID = [...STEPS, 3000, 20_000, 90_000, 1_200_000, 14_400_000, 28_800_000].sort((a, b) => a - b);
const OUTCOMES = [
  ["succeeded", "recent_successes"],
  ["failed", "recent_failures"],
].map(
  ([state, index]) =>
    `FROM attempts a INDEXED BY ${index} JOIN items i ON i.id=a.item
  WHERE a.state='${state}' AND a.ended>=? AND i.job IN (SELECT value FROM json_each(?))`,
);

function bounds(store, ids, previous) {
  let first = previous?.first ?? Infinity,
    last = previous?.last ?? -Infinity;
  for (const source of OUTCOMES) {
    const latest = store.get(
      `SELECT a.ended ${source} ORDER BY a.ended DESC LIMIT 1`,
      Number.isFinite(last) ? last : 0,
      ids,
    );
    if (latest) last = latest.ended;
    if (!previous) {
      const earliest = store.get(`SELECT a.ended ${source} ORDER BY a.ended LIMIT 1`, 0, ids);
      if (earliest) first = Math.min(first, earliest.ended);
    }
  }
  return { first, last };
}

function grid(range, now, observed) {
  if (range === "auto") {
    const { first, last } = observed;
    const span = last - first;
    const day = GRID.at(-1);
    const step = GRID.find((ms) => span < ms * 44) ?? (Math.floor(span / (day * 44)) + 1) * day;
    return { first, last, step, origin: first };
  }
  const [length, step] = WINDOWS.get(range);
  const first = now - length;
  // Align to the clock but clip both edge bins to the exact selected range.
  return { first, last: now, step, origin: Math.floor(first / step) * step };
}

function merge(dest, src) {
  for (const k of ["success", "failed", "input", "output", "tokenSamples"]) dest[k] += src[k];
  for (const k of ["cacheRead", "cacheWrite"]) if (src[k] != null) dest[k] = (dest[k] ?? 0) + src[k];
  // Older archived series stored only the rounded mean.
  const n = src.durationSamples ?? (src.avgMs == null ? 0 : src.success + src.failed);
  dest.durationSamples += n;
  dest.durationMs += src.durationMs ?? n * (src.avgMs ?? 0);
}

// Keep the last millisecond separate. Simultaneous completions, including
// an entire native shard, may share that timestamp on consecutive reads.
function collect(store, ids, layout, previous) {
  const { first, last, step, origin } = layout;
  const core = new Map(),
    tail = blank(last);
  const reuse =
    previous &&
    previous.step === step &&
    previous.last >= first &&
    previous.last <= last &&
    origin >= previous.origin &&
    (origin - previous.origin) % step === 0;
  if (reuse) for (const [start, row] of previous.core) if (start >= origin) core.set(start, { ...row });
  function read(from, end) {
    if (from > end || ids === "[]") return 0;
    let added = 0;
    for (const source of OUTCOMES) {
      for (const row of store.all(
        `SELECT CAST((a.ended-?)/? AS INTEGER) AS slot, a.ended=? AS edge, ${METRICS}
        ${source} AND a.ended<=? GROUP BY slot,edge`,
        origin,
        step,
        last,
        from,
        ids,
        end,
      )) {
        added += row.success + row.failed;
        if (row.edge) merge(tail, row);
        else {
          const start = origin + row.slot * step;
          if (!core.has(start)) core.set(start, blank(start));
          merge(core.get(start), row);
        }
      }
    }
    return added;
  }
  const from = reuse ? previous.last : first;
  if (reuse && first !== previous.first && core.delete(origin))
    read(first, Math.min(from - 1, origin + step - 1));
  const added = read(from, last);
  return { core, tail, delta: reuse ? added - previous.tailSize : null };
}

function archivedRows(store, archived) {
  let first = Infinity,
    last = -Infinity;
  const rows = [];
  if (archived !== "[]") {
    for (const { trend } of store
      .statement(
        "SELECT trend FROM job_storage WHERE job IN (SELECT value FROM json_each(?)) AND summary_at IS NOT NULL",
      )
      .iterate(archived)) {
      const data = JSON.parse(trend);
      if (!data?.bins.length) continue;
      first = Math.min(first, data.first ?? data.bins[0].start);
      last = Math.max(last, data.last ?? data.bins.at(-1).start);
      for (const row of data.bins) if (row.success || row.failed) rows.push(row);
    }
  }
  return { archived, first, last, rows };
}

export function createOverviewTrendReader(store) {
  const cache = new Map(),
    summaries = new Map();
  return function read({ includeArchived = false, range = "auto", now = Date.now() } = {}) {
    if (range !== "auto" && !WINDOWS.has(range)) throw Error("趋势范围仅支持 auto、1h、24h 和 7d");
    const { jobs } = store.overview(undefined, now, { includeArchived });
    const raw = [],
      cleaned = [];
    let count = 0;
    for (const j of jobs) {
      if (!j.concludedAttempts) continue;
      if (j.summaryOnly) cleaned.push(j.id);
      else {
        raw.push(j.id);
        count += j.concludedAttempts;
      }
    }
    const ids = JSON.stringify(raw.sort()),
      archived = JSON.stringify(cleaned.sort());
    const key = range + Number(includeArchived);
    let prior = cache.get(key);
    if (prior && (prior.ids !== ids || count < prior.count || prior.archived !== archived)) prior = null;
    if (prior?.count === count && (range === "auto" || prior.last === now)) return prior.result;
    let history = summaries.get(includeArchived);
    if (history?.archived !== archived) {
      history = archivedRows(store, archived);
      summaries.set(includeArchived, history);
    }
    const previous = prior && { first: prior.first, last: prior.last };
    const observed = range === "auto" && raw.length ? bounds(store, ids, previous) : {};
    observed.first = Math.min(history.first, observed.first ?? Infinity);
    observed.last = Math.max(history.last, observed.last ?? -Infinity);
    const layout = grid(range, now, observed);
    const { first, last, step, origin } = layout;
    if (first > last) return { range, first: null, last: null, step, bins: [], approximate: false };
    const { core, tail, delta } = collect(store, ids, layout, prior);
    // A clock adjustment can settle an attempt behind our watermark.
    // Rebuild once in that case instead of dropping the late observation.
    if (delta !== null && delta < count - prior.count) {
      cache.delete(key);
      return read({ includeArchived, range, now });
    }
    const bins = Array.from({ length: Math.floor((last - origin) / step) + 1 }, (_, i) => ({
      ...(core.get(origin + i * step) ?? blank(origin + i * step)),
    }));
    merge(bins.at(-1), tail);
    let approximate = false;
    for (const row of history.rows) {
      if (row.start < first || row.start > last) continue;
      merge(bins[Math.floor((row.start - origin) / step)], row);
      approximate = true;
    }
    const result = {
      range,
      first,
      last,
      step,
      approximate,
      bins: bins.some((b) => b.success || b.failed) ? bins.map(average) : [],
    };
    cache.set(key, { ...layout, ids, archived, count, core, tailSize: tail.success + tail.failed, result });
    return result;
  };
}
