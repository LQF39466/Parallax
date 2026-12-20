import { api, button, confirmAction, fmtN, fmtTime, guard, h, icon, label, path, sum, toast } from "./ui.js";
import { group, request, row } from "./preferences.js";
import { family } from "./families.js";

export function bytes(n) {
  if (n == null) return "—";
  const i = Math.min(4, Math.floor(Math.log(Math.max(1, n)) / Math.log(1024)));
  return (
    (n / 1024 ** i).toLocaleString(undefined, { maximumFractionDigits: i ? 1 : 0 }) +
    " " +
    ["B", "KB", "MB", "GB", "TB"][i]
  );
}

function identity(job) {
  const title = job.taskName || job.name;
  const model = job.taskName ? job.name : job.models?.[0];
  const subtitle = model && model !== title ? model : null;
  return { title, subtitle, full: subtitle ? title + " / " + subtitle : title };
}

export async function changeJob(job, clear = false) {
  const verb = clear ? "清除明细" : "删除任务";
  const context = clear
    ? "将删除输入、输出和请求记录。保留统计和费用，明细无法再次导出。"
    : job.summaryOnly
      ? "将永久删除此摘要。"
      : "将永久删除此任务及全部请求记录。";
  if (
    !(await confirmAction(
      "确认" + verb + "？",
      `「${identity(job).full}」· ${fmtN(job.total ?? sum(job.counts))} 条\n${context}`,
      verb,
      { danger: true },
    ))
  )
    return;
  const result = await request("/storage/" + encodeURIComponent(job.id) + (clear ? "/clear" : "/delete"), {
    expectedState: job.state,
    expectedActionId: job.actionId,
    expectedTotal: job.total ?? sum(job.counts),
    expectedSummaryOnly: !!job.summaryOnly,
  });
  toast(clear ? "已保留摘要" : "已删除任务");
  return result;
}

function diskUsage(data, perform) {
  const { databaseBytes: db, walBytes: wal, reusableBytes: free } = data;
  const compact = button(
    "压缩数据库",
    () =>
      perform(async () => {
        if (!(await confirmAction("压缩数据库", "压缩期间服务将暂时停止响应，所有任务都会保留。", "压缩")))
          return;
        const next = await request("/storage/compact", {});
        toast("已压缩数据库");
        return next;
      }),
    "btn sm",
  );
  compact.disabled = !data.compactable;
  compact.title = data.compactReason || "";
  // In WAL mode the logical free-page count can exceed the main file size.
  // Normalize by the displayed segments, keeping the file total independent.
  const segments = [
    [Math.max(db - free, 0), "数据库", "var(--run)"],
    [wal, "日志", "var(--wait)"],
    [free, "可复用", "var(--idle)"],
  ];
  const total = segments.reduce((n, [size]) => n + size, 0);
  return group(
    row(
      icon("disk"),
      "本地存储 · " + bytes(db + wal),
      data.freeBytes == null ? "内存数据库" : "磁盘可用 " + bytes(data.freeBytes),
      compact,
    ),
    h(
      "div",
      { class: "disk-track", "aria-hidden": "true" },
      segments.map(([size, name, color]) =>
        h("i", {
          title: name + " " + bytes(size),
          style: `width:${total ? (100 * size) / total : 0}%;background-color:${color}`,
        }),
      ),
    ),
    h(
      "div",
      { class: "disk-legend" },
      segments.map(([size, name, color]) =>
        h("small", {}, h("i", { style: "background:" + color }), name + " " + bytes(size)),
      ),
    ),
    data.freeBytes != null && data.compactReason && h("small", { class: "disk-hint" }, data.compactReason),
  );
}

function retentionPolicy(data, draft, perform) {
  const choices = h("div", { class: "segmented", role: "group", "aria-label": "新任务保留方式" });
  for (const [mode, text] of [
    ["full", "完整保留"],
    ["summary", "导出后清理"],
  ]) {
    choices.append(
      h(
        "button",
        {
          type: "button",
          dataset: { mode },
          onclick: () => {
            draft.strategy = mode;
            update();
          },
        },
        text,
      ),
    );
  }
  const save = h("button", { type: "submit", class: "btn sm primary" }, "保存");
  const days = h("input", {
    class: "input",
    type: "number",
    min: 1,
    max: 365,
    step: 1,
    inputMode: "numeric",
    required: true,
    value: draft.days,
    title: "1–365 天",
    "aria-label": "明细保留天数",
    "aria-describedby": "retention-help",
    oninput: () => {
      draft.days = days.value;
      update();
    },
  });
  const help = h("span", { id: "retention-help" });
  const period = row(icon("clock"), "明细保留期", help, h("label", { class: "retention-days" }, days, "天"));
  function update() {
    const summary = draft.strategy === "summary";
    for (const el of choices.children)
      el.setAttribute("aria-pressed", String(draft.strategy === el.dataset.mode));
    period.hidden = days.disabled = !summary;
    const invalid = summary && !days.validity.valid;
    days.setAttribute("aria-invalid", String(invalid));
    help.classList.toggle("bad", invalid);
    help.textContent = invalid
      ? "请输入 1 至 365 的整数。"
      : "任务完成后，首次导出分析结果或完整记录时开始计时。到期仅保留摘要。";
    save.disabled =
      invalid || (data.strategy === draft.strategy && (!summary || data.graceDays === days.valueAsNumber));
  }
  update();
  const submit = guard(() =>
    perform(async () => {
      if (save.disabled) return;
      const strategy = draft.strategy;
      const graceDays = strategy === "summary" ? days.valueAsNumber : data.graceDays;
      if (
        strategy === "summary" &&
        data.strategy !== strategy &&
        !(await confirmAction(
          "启用自动清理？",
          `新任务完成后，从首次导出分析结果或完整记录起保留 ${graceDays} 天。到期清除明细，保留统计和费用。`,
          "启用",
        ))
      )
        return;
      const next = await request("/storage/policy", { strategy, graceDays });
      draft.days = String(next.graceDays);
      toast("已更新保留方式");
      return next;
    }),
  );
  return h(
    "form",
    {
      class: "surface pref-group storage-policy",
      onsubmit: (event) => {
        event.preventDefault();
        submit();
      },
    },
    row(
      icon("layers"),
      "新任务保留方式",
      "已有任务沿用创建时的设置。",
      h("div", { class: "retention-controls" }, choices, save),
    ),
    period,
  );
}

const shortTime = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
function stamp(time) {
  const date = new Date(time);
  const year = date.getFullYear();
  return h(
    "time",
    { dateTime: date.toISOString(), title: fmtTime(time) },
    (year === new Date().getFullYear() ? "" : year + "/") + shortTime.format(date),
  );
}

function recordInfo(job) {
  const state = job.summaryOnly ? "仅保留摘要" : label(job.state);
  const detail =
    job.cleanupAt != null
      ? h(
          "span",
          { class: "storage-deadline" },
          h("span", {}, "首次导出 ", stamp(job.exportedAt)),
          h("span", {}, icon("clock"), stamp(job.cleanupAt), "清理明细"),
        )
      : job.strategy === "summary" && job.state === "completed" && !job.summaryOnly
        ? " · 首次导出后保留 " + job.graceDays + " 天"
        : null;
  return h(
    "span",
    {},
    state + " · " + fmtN(job.total) + " 条 · " + new Date(job.created).toLocaleDateString(),
    detail,
  );
}

export async function storagePage(body, controls, current) {
  let data = await request("/storage");
  if (!current()) return;
  body.removeAttribute("aria-busy");
  let filter = "",
    sort = "bytes",
    limit = 40,
    busy = false;
  const draft = { strategy: data.strategy, days: String(data.graceDays) };
  const perform = async (fn) => {
    if (busy || !current()) return;
    busy = true;
    body.setAttribute("aria-busy", "true");
    try {
      const next = await fn();
      if (next && current()) {
        data = next;
        render();
      }
    } finally {
      if (current()) body.removeAttribute("aria-busy");
      busy = false;
    }
  };
  controls.replaceChildren(button("刷新", () => perform(() => request("/storage")), "btn glass", "refresh"));
  const list = group();
  list.classList.add("storage-list");
  const title = h("h2", { "aria-live": "polite" });
  const search = h("input", {
    class: "input",
    type: "search",
    placeholder: "搜索任务或模型",
    "aria-label": "搜索任务或模型",
    oninput: (event) => {
      filter = event.target.value.trim().toLowerCase();
      limit = 40;
      draw();
    },
  });
  const order = h(
    "select",
    {
      class: "input",
      "aria-label": "任务排序",
      onchange: (event) => {
        sort = event.target.value;
        draw();
      },
    },
    h("option", { value: "bytes" }, "占用最大"),
    h("option", { value: "created" }, "最近创建"),
    h("option", { value: "cleanupAt" }, "最早清理"),
  );
  const tools = h("div", { class: "storage-tools" }, title, search, order);

  // A browser download does not navigate away. Read this job's clock without
  // rescanning all job sizes, and release the temporary export lock in the UI.
  function afterExport(job, attempt = 0) {
    setTimeout(async () => {
      if (!current() || !data.jobs.includes(job)) return;
      const latest = await api(path(job.id)).catch(() => null);
      if (!latest || !current() || !data.jobs.includes(job)) return;
      for (const field of ["exportedAt", "cleanupAt", "canClear", "canDelete", "blocked", "strategy"])
        job[field] = latest[field];
      draw();
      if (attempt < 2 && !job.canClear) afterExport(job, attempt + 1);
    }, [500, 2000, 6000][attempt]);
  }

  function entry(job) {
    const { title, subtitle, full } = identity(job);
    const view = h(
      "a",
      { class: "storage-title", href: "#job/" + encodeURIComponent(job.id), title: full },
      h("span", { class: "ellipsis" }, title),
      subtitle && h("span", { class: "ellipsis" }, subtitle),
    );
    const del = button("", () => perform(() => changeJob(job)), "icon", "trash");
    del.title = job.canDelete ? "删除任务" : job.blocked || "请先暂停任务";
    del.disabled = !job.canDelete;
    del.setAttribute("aria-label", "删除任务 " + full);
    const keep =
      job.cleanupAt != null &&
      button(
        "取消清理",
        () =>
          perform(async () => {
            const next = await request("/storage/" + encodeURIComponent(job.id) + "/keep", {});
            toast("已取消清理，完整记录将继续保留");
            return next;
          }),
        "link",
      );
    const download =
      job.canClear &&
      !job.exportedAt &&
      h(
        "a",
        {
          class: "icon",
          href: path(job.id) + "/export",
          download: "",
          title: "导出完整记录",
          "aria-label": "导出完整记录 " + full,
          onclick: () => afterExport(job),
        },
        icon("download"),
      );
    return row(
      family(job.models[0], job.providers?.[0]) || icon("model"),
      view,
      recordInfo(job),
      h("span", { class: "storage-size", title: "按记录内容估算" }, bytes(job.bytes)),
      h(
        "div",
        { class: "storage-ops" },
        keep,
        download,
        job.canClear && button("清除明细", () => perform(() => changeJob(job, true)), "btn sm"),
        del,
      ),
    );
  }

  function draw() {
    const jobs = data.jobs.filter(
      (j) =>
        !filter ||
        [j.taskName, j.taskId, j.name, j.id, ...j.models, ...(j.providers || [])].some((v) =>
          v?.toLowerCase().includes(filter),
        ),
    );
    jobs.sort(
      (a, b) =>
        (sort === "cleanupAt" ? (a.cleanupAt ?? Infinity) - (b.cleanupAt ?? Infinity) : b[sort] - a[sort]) ||
        b.created - a.created,
    );
    title.textContent = "任务 · " + fmtN(jobs.length);
    list.replaceChildren(...jobs.slice(0, limit).map(entry));
    if (!jobs.length) list.append(h("p", { class: "empty" }, filter ? "没有匹配的任务" : "暂无任务"));
    if (limit < jobs.length)
      list.append(
        button(
          "显示更多",
          () => {
            limit += 40;
            draw();
          },
          "btn sm",
        ),
      );
  }

  function render() {
    body.replaceChildren(diskUsage(data, perform), retentionPolicy(data, draft, perform), tools, list);
    draw();
  }
  render();
}
