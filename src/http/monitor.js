import { diskFreeBytes } from "../storage.js";
import { createOverviewTrendReader } from "../trend.js";
import { sendJSON } from "./util.js";

// A slow reader can reconnect to the latest snapshot. Never accumulate an
// unbounded history of stale views in the HTTP write queue.
export function stream(res, build, revision) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  let last,
    previous,
    beat = 0;
  function tick() {
    if (res.writableLength > 256000) return res.destroy();
    try {
      const next = revision?.();
      const data = revision && next === previous ? last : build();
      previous = next;
      if (data !== last) {
        last = data;
        beat = 0;
        res.write(`data: ${data}\n\n`);
      } else if (++beat % 8 === 0) res.write(": keepalive\n\n");
    } catch {
      res.end();
    }
  }
  const timer = setInterval(tick, 2000);
  res.once("close", () => clearInterval(timer));
  tick();
}

export function monitorRoutes(add, store, scheduler, instance) {
  let free = null,
    nextSpaceCheck = 0;
  function remainingSpace() {
    const now = Date.now();
    if (now >= nextSpaceCheck) {
      nextSpaceCheck = now + 60_000;
      free = diskFreeBytes(store);
    }
    return free;
  }
  const status = () => ({
    service: "parallax",
    instance,
    diskFreeBytes: remainingSpace(),
    fatal: scheduler.fatal,
    active: scheduler.active.size,
    concurrency: scheduler.concurrency.snapshot(scheduler.clock()),
    probeMax: scheduler.probeMax,
    globalMax: scheduler.globalMax,
    controls: Object.fromEntries(
      [...scheduler.controls].map(([p, c]) => [p, { ...c, inFlight: scheduler.inFlight(p) }]),
    ),
  });
  // Only inspect the last minute of completions. Share the same 5 s bins
  // across all dashboard windows, including task detail views.
  let nextSample = 0;
  let recent;
  function activityBins(state, since, now) {
    const activity = {};
    for (const { job, slot, count } of store.all(
      `
      SELECT i.job, CAST((a.ended-?)/5000 AS INTEGER) AS slot, count(*) AS count
      FROM attempts a JOIN items i ON i.id=a.item
      WHERE a.state=? AND a.ended>=? AND a.ended<? GROUP BY i.job,slot`,
      since,
      state,
      since,
      now,
    ))
      (activity[job] ??= Array(12).fill(0))[slot] = count;
    return activity;
  }
  function recentActivity() {
    const now = Date.now();
    if (now < nextSample) return recent;
    nextSample = now + 5000;
    const since = now - 60_000;
    recent = {
      activity: activityBins("succeeded", since, now),
      activityFailed: activityBins("failed", since, now),
    };
    return recent;
  }

  const snapshot = (includeArchived) => store.overview(undefined, undefined, { includeArchived });
  const telemetry = () => ({ ...recentActivity(), status: status() });
  const overview = (includeArchived) => ({ ...snapshot(includeArchived), ...telemetry() });

  // The store reuses the same immutable rollup until writes or expiry.
  // Compare just the live channel data while the list of jobs is idle.
  const encoded = new WeakMap();
  function frame(includeArchived) {
    const jobs = snapshot(includeArchived);
    const live = telemetry();
    const signature = JSON.stringify(live);
    const previous = encoded.get(jobs);
    if (previous?.signature === signature) return previous.data;
    const data = JSON.stringify({ ...jobs, ...live });
    encoded.set(jobs, { signature, data });
    return data;
  }

  add("GET", "/api/status", ({ res }) => sendJSON(res, 200, status()));
  add("GET", "/api/overview", ({ res, url }) =>
    sendJSON(res, 200, overview(url.searchParams.get("all") === "1")),
  );
  const overviewTrend = createOverviewTrendReader(store);
  add("GET", "/api/overview/trend", ({ res, url }) => {
    sendJSON(
      res,
      200,
      overviewTrend({
        includeArchived: url.searchParams.get("all") === "1",
        range: url.searchParams.get("range") ?? "auto",
      }),
    );
  });
  add("GET", "/api/stream", ({ res, url }) => {
    const includeArchived = url.searchParams.get("all") === "1";
    stream(res, () => frame(includeArchived));
  });
}
