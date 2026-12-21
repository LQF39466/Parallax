import {
  $,
  h,
  icon,
  button,
  label,
  fmtN,
  kindLabel,
  errMsg,
  api,
  post,
  path,
  guard,
  fail,
  toast,
  refresh,
} from "./ui.js";
import { confirmChange, retryOnline } from "./authorize.js";
import { expectedScope, openConfigModal, openItem, retryNotice } from "./inspector.js";
import { changeJob } from "./storage.js";
import { editProvider } from "./settings.js";

// Explicit IDs belong to one page. A state filter can span the entire job.
export async function operate(action, { job, scope, rows = [], onApplied, active, maxOutputTokens, runOne }) {
  const selected = scope.ids && new Set(scope.ids);
  const picked = selected && rows.filter((r) => selected.has(r.id));
  const names = picked && new Set(picked.map((r) => r.batch));
  const batches = job.batches.filter((b) =>
    names ? names.has(b.batch) : (!scope.batch || scope.batch === b.batch) && b.counts[scope.state],
  );
  const count = selected ? selected.size : batches.reduce((n, b) => n + b.counts[scope.state], 0);
  if (!count || !batches.length || (picked && picked.length !== count)) {
    throw Error("操作范围已变化，请刷新后重新选择");
  }
  const range = selected
    ? count === 1
      ? picked[0].query_id
      : `已选 ${fmtN(count)} 条`
    : `全部${scope.state === "skipped" ? "已跳过" : label(scope.state)} · ${fmtN(count)} 条`;
  const batch = batches.length === 1 ? batches[0].batch : `${fmtN(batches.length)} 个批次`;
  const adjusted = maxOutputTokens && batches.length === 1;
  const config = adjusted ? { ...batches[0].config, maxOutputTokens } : batches[0].config;
  if (action === "online") {
    const native = batches.filter((b) => b.config.execution === "batch");
    const eligible = selected ? count : native.reduce((n, b) => n + (b.counts.held || 0), 0);
    return retryOnline(job, scope, eligible, {
      active, onApplied, mixed: eligible !== count,
      sample: picked?.length === 1 && picked[0].query_id,
      patch: adjusted ? { maxOutputTokens } : undefined,
    });
  }
  if (action === "patch") {
    return openConfigModal({
      title: "修改配置",
      scopeText: `${range} · ${batch}` + (batches.length > 1 ? "将使用相同配置" : ""),
      job,
      scope,
      count,
      batches,
      onApplied,
      config,
    });
  }

  const retry = action === "retry";
  const single = runOne && retry && !adjusted;
  const verb = !retry
    ? "跳过"
    : single
      ? "重试单条"
      : (adjusted ? "调整并" : "") + (job.state === "paused" ? "排队" : "重试");
  const notice = single
    ? "仅重试当前样本，可能计费。完成后等待确认。"
    : retry
      ? (adjusted ? "输出上限调整为 " + fmtN(maxOutputTokens) + " Token。\n" : "") + retryNotice(job)
      : "导出时保留请求记录，状态为已跳过。";
  if (
    !(await confirmChange({
      title: single ? "重试单条" : `${verb} ${fmtN(count)} 条请求`,
      job,
      config: batches.every((b) => b.config.provider === config.provider && b.config.model === config.model)
        ? config
        : null,
      scope: `${range} · ${batch}`,
      note: notice,
      action: verb,
    }))
  )
    return;
  if (active && !active()) return;
  const patch = adjusted && retry;
  const result = await post(path(job.id) + (patch ? "/batch-ops" : "/items/bulk"), {
    ...(patch ? { action: "patch_config", config, retry: true } : { action }),
    ...(single ? { ids: [job.single.item], runOne: true } : scope),
    ...expectedScope(job, count),
  });
  onApplied?.();
  toast(`${retry ? "已重新排队" : "已跳过"} ${fmtN(result.count)} 条请求`);
  refresh();
}

const dialog = $("intervention");
let version = 0;
dialog.addEventListener("close", async () => {
  if (dialog.open) return;
  const ticket = ++version;
  await Promise.allSettled(dialog.getAnimations().map((a) => a.finished));
  if (!dialog.open && version === ticket) dialog.replaceChildren();
});

function sample(row, source) {
  const error = errMsg(row.error) || "未返回错误信息";
  const model = row.batch + " · " + row.model;
  return h(
    "button",
    {
      class: "review-sample",
      "aria-label": "查看请求 " + row.query_id,
      onclick: guard(() => openItem(row.id, 0, source)),
    },
    h(
      "span",
      { class: "review-meta" },
      h("b", { class: "ellipsis", title: row.query_id }, row.query_id),
      h("small", { class: "ellipsis", title: model }, model),
    ),
    h(
      "span",
      { class: "review-excerpt" },
      h("span", { class: "ellipsis", title: row.inputPreview }, row.inputPreview || "—"),
      h("small", { class: "bad clamp", title: error }, error),
    ),
    icon("right"),
  );
}

export function invalidSetup(j) {
  return (
    j.canDelete &&
    !j.counts.succeeded &&
    (j.state === "preflight_blocked" || (j.state === "paused" && j.single?.state === "done")) &&
    j.errorGroups.some((g) => ["parameter", "auth", "configuration"].includes(g.error?.kind))
  );
}
function summarize(job, batch) {
  const counts = new Map(),
    keys = new Set();
  const providers = new Map(job.batches.map((b) => [b.batch, b.config.provider]));
  for (const group of job.errorGroups) {
    if (group.state !== "held" || (batch && batch !== group.batch)) continue;
    const kind = group.error?.kind;
    counts.set(kind, (counts.get(kind) || 0) + group.count);
    if (kind === "auth") keys.add(providers.get(group.batch));
  }
  return h(
    "div",
    { class: "review-reasons" },
    [...counts]
      .sort((a, b) => b[1] - a[1])
      .map(([kind, n]) => h("span", {}, kindLabel(kind), h("b", {}, fmtN(n)))),
    [...keys].map((provider) =>
      button(
        keys.size === 1 ? "配置密钥" : "配置 " + provider + " 密钥",
        () => editProvider(provider),
        "link",
        "settings",
      ),
    ),
  );
}

// Opening from the overview should not navigate away or change the active job.
export const intervene = guard(async (jobId, batch = "") => {
  const ticket = ++version,
    route = location.hash;
  const current = () => ticket === version && location.hash === route;
  const active = () => current() && dialog.open;
  const finish = () => {
    if (active()) dialog.close();
  };
  const scope = { state: "held", ...(batch && { batch }) };
  const params = new URLSearchParams({ ...scope, limit: 3 });
  const wasOpen = dialog.open;
  const focusId = wasOpen ? document.activeElement?.id : null;
  if (wasOpen) {
    dialog.setAttribute("aria-busy", "true");
    for (const btn of dialog.querySelectorAll(".modal-foot button, .review-sample")) btn.disabled = true;
  }
  let job, rows;
  try {
    [job, rows] = await Promise.all([api(path(jobId)), api(path(jobId) + "/items?" + params)]);
  } catch (error) {
    if (!current()) return;
    finish();
    fail(error);
    return;
  }
  if (!current() || (wasOpen && !dialog.open)) return;
  dialog.removeAttribute("aria-busy");
  const batches = job.batches.filter((b) => b.counts.held);
  const count = (batch ? batches.find((b) => b.batch === batch)?.counts.held : job.counts.held) || 0;
  const runOne =
    job.state === "paused" &&
    job.single?.state === "done" &&
    job.counts.held === 1 &&
    rows[0]?.id === job.single.item &&
    !job.budget?.blocked;
  const source = { job, rows, scope, active, onApplied: finish, runOne };
  const selector = h(
    "select",
    {
      id: "intervention-batch",
      class: "input",
      "aria-label": "处理范围",
      onchange: (event) => intervene(jobId, event.currentTarget.value),
    },
    h("option", { value: "" }, `全部批次 · ${fmtN(job.counts.held)} 条`),
    batch && !count && h("option", { value: batch }, batch + " · 0 条"),
    batches.map((b) =>
      h("option", { value: b.batch }, `${b.batch} · ${b.config.model} · ${fmtN(b.counts.held)} 条`),
    ),
  );
  selector.value = batch;
  const reload = button("", () => intervene(jobId, batch), "icon", "refresh");
  reload.id = "intervention-refresh";
  reload.title = "刷新";
  reload.setAttribute("aria-label", "刷新");
  const close = button("", () => dialog.close(), "icon", "close");
  close.setAttribute("aria-label", "关闭");
  close.autofocus = true;
  let busy = false;
  const run = (action) => async () => {
    if (!active() || busy) return;
    busy = true;
    try {
      await operate(action, source);
    } finally {
      busy = false;
    }
  };
  const affected = batches.filter((b) => !batch || b.batch === batch);
  const native = affected.filter((b) => b.config.execution === "batch");
  const batchOnly = native.length > 0 && native.length === affected.length;
  const short = job.errorGroups
    .filter(
      (g) =>
        g.state === "held" &&
        (!batch || g.batch === batch) &&
        g.error?.kind === "output" &&
        g.error.message === "输出达到长度上限",
    )
    .reduce((n, g) => n + g.count, 0);
  const currentLimit = affected[0]?.config.maxOutputTokens;
  const reasons = summarize(job, batch);
  const primary = button(
    runOne ? "重试单条" : job.state === "paused" ? "重新排队" : batchOnly ? "Batch 重试" : "重试",
    run("retry"),
    "btn primary",
    "refresh",
  );
  if (short === count && count > 0 && affected.length === 1 && currentLimit && currentLimit < 65536) {
    const raise = h(
      "select",
      {
        class: "input",
        onchange: (e) => {
          source.maxOutputTokens = Number(e.target.value) || undefined;
          const changed = !!source.maxOutputTokens;
          primary.replaceChildren(
            icon("refresh"),
            job.state === "paused"
              ? changed
                ? "调整并排队"
                : runOne
                  ? "重试单条"
                  : "重新排队"
              : changed
                ? "调整并重试"
                : batchOnly ? "Batch 重试" : "重试",
          );
        },
      },
      h("option", { value: "" }, fmtN(currentLimit) + " · 当前"),
      [32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536]
        .filter((n) => n > currentLimit)
        .map((n) => h("option", { value: String(n) }, fmtN(n))),
    );
    reasons.append(h("label", { class: "review-limit" }, "输出上限", raise));
  }
  dialog.replaceChildren(
    h(
      "header",
      { class: "modal-head" },
      h(
        "div",
        {},
        h("h2", { id: "intervention-title" }, "异常处理"),
        h("small", { class: "ellipsis", title: job.name }, job.name || job.id),
      ),
      reload,
      close,
    ),
    h(
      "div",
      { class: "modal-body" },
      h(
        "div",
        { class: "review-scope" },
        h(
          "div",
          { "aria-live": "polite" },
          h("b", {}, `${fmtN(count)} 条待处理`),
          count > rows.length &&
            rows.length > 0 &&
            h(
              "a",
              {
                class: "link",
                href: "#job/" + jobId + "?" + new URLSearchParams(scope),
                onclick: () => dialog.close(),
              },
              "查看全部明细",
              icon("right"),
            ),
        ),
        job.batches.length > 1 && selector,
      ),
      count > 0 && reasons,
      count && rows.length
        ? h(
            "div",
            { class: "review-list", role: "group", "aria-label": "请求样本" },
            rows.map((row) => sample(row, source)),
          )
        : h("p", { class: "empty" }, count ? "请求已变化，请刷新" : "暂无待处理请求"),
      invalidSetup(job) &&
        h(
          "div",
          { class: "record-note" },
          "无需保留这次预检？",
          button(
            "删除任务",
            async () => {
              if (await changeJob(job)) {
                finish();
                if (location.hash.startsWith("#job/" + jobId)) location.hash = "overview";
              }
            },
            "link bad",
            "trash",
          ),
        ),
    ),
    h(
      "footer",
      { class: "modal-foot" },
      button("跳过", run("skip")),
      button("修改配置", run("patch"), "btn", "settings"),
      native.length > 0 && button("实时 API 重试", run("online")),
      primary,
    ),
  );
  if (!count || !rows.length)
    for (const btn of dialog.querySelectorAll(".modal-foot button")) btn.disabled = true;
  if (!wasOpen) dialog.showModal();
  else ($(focusId) || close).focus({ preventScroll: true });
});
