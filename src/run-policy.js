// Preferences apply at import only. Automatic continuation is a one-use grant
// attached to the pending sample, never inferred from current settings.
export function initRunPolicy(s) {
  s.db.exec(`
    CREATE TABLE IF NOT EXISTS run_policy(
      id INTEGER PRIMARY KEY CHECK(id=1),
      online TEXT NOT NULL CHECK(online IN ('review','auto','paused')),
      batch TEXT NOT NULL CHECK(batch IN ('manual','auto'))
    );
    CREATE TABLE IF NOT EXISTS auto_runs(
      job TEXT PRIMARY KEY REFERENCES single_runs(job) ON DELETE CASCADE
    );
  `);
}

function policy(s) {
  return s.get("SELECT online,batch FROM run_policy WHERE id=1") ?? { online: "review", batch: "manual" };
}

function validate(value) {
  if (
    !value ||
    !["review", "auto", "paused"].includes(value.online) ||
    !["manual", "auto"].includes(value.batch) ||
    Object.keys(value).length !== 2
  )
    throw Error("运行偏好需要同时指定 online 和 batch");
  return value;
}

export function registerRunPolicy(route, scheduler) {
  const { s } = scheduler;
  route("GET", "/run", () => policy(s));
  route("POST", "/run", (_, body) => {
    const { online, batch } = validate(body);
    s.run("INSERT OR REPLACE INTO run_policy(id,online,batch) VALUES(1,?,?)", online, batch);
    return { online, batch };
  });
}

export function importMode(s, spec, definitions) {
  if (spec.prepare === undefined && spec.runPolicy === undefined)
    return { runOne: spec.runOne === true, startPaused: spec.startPaused === true };
  // Clients may send startPaused:true for fail-closed fallback on older servers.
  if (spec.prepare !== true || spec.runOne !== undefined || spec.startPaused === false)
    throw Error("请使用 prepare: true，勿同时指定 runOne 或 startPaused: false");
  const pref = spec.runPolicy === undefined ? policy(s) : validate(spec.runPolicy);
  // Include deferred configs. An append must not escalate the execution mode.
  const hasOnline = definitions.some((b) => b.config.execution !== "batch");
  const hasBatch = definitions.some((b) => b.config.execution === "batch");
  return {
    startPaused: hasOnline || pref.batch !== "auto",
    runOne: hasOnline && pref.online !== "paused",
    autoContinue: hasOnline && pref.online === "auto" && (!hasBatch || pref.batch === "auto"),
  };
}
