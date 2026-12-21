import { confirmJob, confirmSingle, reviewBudgetRisk, budgetRiskBanner } from "./authorize.js";
import { openFinder, syncFinder } from "./finder.js";
import { bindTaskMenu, canPause, completionOption } from "./task-menu.js";
import { arrange } from "./motion.js";
import {
  taskLink,
  taskBill,
  editTaskBudget,
  grouped,
  taskScope,
  clearTask,
  showTask,
  configStrip,
  thinkingLabel,
} from "./tasks.js";
import { family, providerName } from "./families.js";
import { updateNotifications, backgroundNotifications } from "./notifications.js";
import { changeJob, bytes } from "./storage.js";
import { settingsPage, closeSettings, quickSetup } from "./settings.js";
import { intervene, invalidSetup } from "./intervention.js";
import { dashboard } from "./overview.js";
import { analytics, resetAnalytics } from "./analytics.js";
import {
  $,
  h,
  icon,
  sheet,
  confirmAction,
  button,
  badge,
  label,
  stackBar,
  updateStack,
  money,
  ago,
  sum,
  kindLabel,
  fmtN,
  cacheLabel,
  fmtCompact,
  fmtDuration,
  fmtTime,
  errMsg,
  tryJSON,
  api,
  post,
  path,
  toast,
  guard,
  fail,
  copyText,
  state,
  refresh,
} from "./ui.js";
import { editBudget, inspectUsage, amount, coverage, spendBar, jobCost } from "./billing.js";
import { requests, filterItems } from "./items.js";
import { openItem, openConfigModal } from "./inspector.js";

const done = (c) => (c.succeeded || 0) + (c.skipped || 0);
const percent = (c) => (sum(c) ? (done(c) * 100) / sum(c) : 0);
const progressLabel = (pct) => (pct > 0 && pct < 1 ? "<1%" : Math.floor(pct) + "%");
const settled = (j) => j.state === "paused" && done(j.counts) === sum(j.counts);
const sampling = (j) => ["pending", "running"].includes(j.single?.state);
const blocked = (j) => j.budgetRisk || j.taskBudget?.blocked || j.budgetBlocked || j.budget?.blocked;
const watching = (j) => ["preflight", "running"].includes(j.state);
const attention = (j) =>
  !settled(j) &&
  !!(
    j.counts.held ||
    ["preflight_blocked", "needs_attention"].includes(j.state) ||
    (blocked(j) && j.state === "paused")
  );
const review = (j) => j.state === "paused" && !attention(j) && !j.counts.running && !sampling(j);
const awaitingReview = (j) => review(j) && !settled(j) && (!j.concludedAttempts || !!j.single);
function railTone(j) {
  if (attention(j)) return "held";
  if (sampling(j)) return "sampling";
  if (j.children ? review(j) && j.children.some(awaitingReview) : awaitingReview(j)) return "review";
  return j.state;
}
function priority(j) {
  if (j.budgetRisk) return -1;
  if (attention(j)) return 0;
  if (watching(j) || sampling(j) || j.counts.running) return 1;
  return j.state === "completed" ? 3 : 2;
}
// Completion timestamps change with every response. Only a change of priority
// should move an existing task while the researcher is reading the list.
const orderJobs = (a, b) => priority(a) - priority(b) || b.created - a.created;

function jobBadge(j) {
  if (sampling(j)) return badge("sampling");
  if (settled(j)) return badge("paused");
  if (j.budgetRisk)
    return h("span", { class: "badge", dataset: { s: "waiting" } }, "预算暂停");
  if (j.state === "paused" && blocked(j))
    return h("span", { class: "badge", dataset: { s: "held" } }, "预算暂停");
  if (awaitingReview(j)) return badge("review");
  if (j.counts.held) return badge("held");
  return badge(j.state);
}
let data,
  overviewStream,
  jobStream,
  allDays = false,
  inSettings = false,
  inSetup = false;
let lastSide = "",
  lastList = "",
  lastModels = "",
  lastSample = "";
const jobLink = (j) => "#job/" + encodeURIComponent(j.id);
const scope = (b) => (b.config.provider === "opencode" ? "opencode:" + b.config.model : b.config.provider);
const controls = () => data?.status.controls || {};
const general = () => data?.status || {};
const soon = (time) => fmtDuration(Math.max(0, time - Date.now()));
function nav() {
  const active = state.taskId || data.jobs.find((j) => j.id === state.jobId)?.taskId;
  // The sidebar is a short working set. Keep the selected experiment in it
  // even when newer runs or failures would push it out of the first screen.
  const collected = grouped(data.jobs, true, active);
  const jobs = collected.slice(0, 16);
  for (const id of [active, state.jobId]) {
    if (!id || jobs.some((j) => j.id === id)) continue;
    const current = collected.find((j) => j.id === id);
    if (current) jobs.push(current);
  }
  const key = JSON.stringify([
    state.jobId,
    state.taskId,
    inSettings,
    jobs.map((j) => [j.id, railTone(j), j.counts, j.name, j.children?.some(canPause) ?? canPause(j)]),
  ]);
  if (lastSide === key) return;
  lastSide = key;
  if (inSettings) $("settings-link").setAttribute("aria-current", "page");
  else $("settings-link").removeAttribute("aria-current");
  if (!state.taskId && !state.jobId && !inSettings) $("home").setAttribute("aria-current", "page");
  else $("home").removeAttribute("aria-current");
  $("recent").previousElementSibling.hidden = !jobs.length && !data.hiddenCount;
  arrange($("recent"), jobs, (j, row) => {
    const pct = percent(j.counts);
    const tone = railTone(j);
    const problem = tone === "held";
    const symbol = j.children
      ? "layers"
      : problem
        ? "attention"
        : j.state === "completed"
          ? "check"
          : tone === "review"
            ? "review"
            : review(j)
              ? "pause"
              : "activity";
    if (!row)
      row = h(
        "a",
        { class: "nav recent" + (j.taskId ? " subjob" : ""), href: j.children ? taskLink(j.id) : jobLink(j) },
        h("i", { class: "status-mark" }),
        h("div", { class: "rail-name ellipsis" }, j.name),
        h("small", { class: "rail-percent" }),
        h("div", { class: "rail-track" }, h("i"), h("i")),
      );
    row.title = `${j.name} · ${fmtN(done(j.counts))} / ${fmtN(sum(j.counts))} · ${problem ? "待处理" : label(tone)}`;
    row.setAttribute("aria-label", row.title);
    bindTaskMenu(row, j);
    if (row.children[1].textContent !== j.name) row.children[1].textContent = j.name;
    row.dataset.s = tone;
    if (j.id === state.jobId || j.id === state.taskId) row.setAttribute("aria-current", "page");
    else row.removeAttribute("aria-current");
    if (row.dataset.symbol !== symbol) {
      row.dataset.symbol = symbol;
      row.firstChild.replaceChildren(icon(symbol));
    }
    row.children[2].textContent = progressLabel(pct);
    row.lastChild.firstChild.style.width = pct > 0 ? `max(2px, ${pct}%)` : "0%";
    const held = j.counts.held;
    row.lastChild.lastChild.style.width = held ? `max(2px, ${(100 * held) / sum(j.counts)}%)` : "0%";
    return row;
  });
}

function historyBars(bins) {
  if (!bins.some(Boolean)) return null;
  const max = Math.max(...bins);
  return h(
    "div",
    { class: "chart", title: "近 60 秒，每列 5 秒" },
    bins.map((n) =>
      h("i", {
        style: `height:${Math.max(9, (n / max) * 100)}%;opacity:${n ? 0.44 + (0.56 * n) / max : 0.14}`,
        title: n + " 条",
      }),
    ),
  );
}
function metric(title, value, sub, extra, props = {}) {
  return h(
    "div",
    { class: "metric", ...props },
    h("div", { class: "metric-title" }, title),
    h("div", { class: "figure" }, value, extra),
    h("small", {}, sub),
  );
}
function metrics(el, j, id, context = data) {
  const c = j.counts,
    pct = percent(c);
  const bins = id
    ? context?.activity?.[id] || Array(12).fill(0)
    : Object.values(context.activity || {}).reduce((v, a) => a.map((n, i) => n + v[i]), Array(12).fill(0));
  const rate = sum(bins);
  const progress = metric(
    "完成进度",
    progressLabel(pct),
    `${fmtN(done(c))} / ${fmtN(sum(c))} 条`,
    h(
      "div",
      { class: "ring", style: `--pct:${pct}%;--tone:${pct === 100 ? "var(--ok)" : "var(--accent)"}` },
      pct === 100 && icon("check"),
    ),
  );
  const eta =
    id &&
    j.state === "running" &&
    !j.nativeBatches.length &&
    rate >= 3 &&
    bins.slice(0, 6).some(Boolean) &&
    c.queued
      ? "约剩 " + fmtDuration((60000 * ((c.running || 0) + c.queued + (c.waiting || 0))) / rate)
      : null;
  const throughput = metric(
    "近 1 分钟成功",
    h("span", {}, fmtN(rate), h("em", {}, " 条")),
    eta || `在途 ${fmtN(c.running)} 条`,
    id && historyBars(bins),
  );
  const tokens = metric(
    button(
      "Token 用量",
      () => inspectUsage(id ? j : context.totals, id ? null : context.jobs),
      "link",
      "right",
    ),
    j.concludedAttempts ? fmtCompact(j.inputTokens + j.outputTokens) : "—",
    `输入 ${fmtCompact(j.inputTokens)} · 输出 ${fmtCompact(j.outputTokens)}`,
    null,
    { title: `输入 ${fmtN(j.inputTokens)} · 输出 ${fmtN(j.outputTokens)}` },
  );
  const b = j.budget;
  const bill = id
    ? metric(
        button("价格与预算", editBudget, "link", "settings"),
        (b.estimated || b.limit != null || b.prices.length) && (!b.unknown || b.spent)
          ? (b.estimated ? "≈ " : "") + amount(b, b.spent)
          : money(j.cost),
        b.limit != null
          ? "上限 " + amount(b, b.limit)
          : b.projected != null && (c.queued || c.running || c.waiting) && j.concludedAttempts
            ? "预计 " + amount(b, b.projected)
            : coverage(j),
        null,
        { title: `平台费用 ${money(j.cost)} · 本地估价 ${amount(b, b.estimated)} · ${coverage(j)}` },
      )
    : taskBill(context.jobs);
  if (b?.limit && (!b.unknown || b.spent)) {
    bill.append(spendBar(b));
    const over = b.projected != null && b.projected > b.limit;
    if (over && !b.exceeded) {
      bill.querySelector("small").textContent = "预计超出 " + amount(b, b.projected - b.limit);
      bill.querySelector("small").className = "cool";
    }
  }
  let speed = throughput;
  if (!id && !rate && !c.running) {
    const confirmations = context.jobs.filter(awaitingReview);
    speed =
      confirmations.length && !c.held
        ? metric("待确认模型", fmtN(confirmations.length), "排队 " + fmtN(c.queued) + " 条")
        : metric(
            "待处理请求",
            h("span", {}, fmtN(c.held), h("em", {}, " 条")),
            `排队 ${fmtN(c.queued)} · 跳过 ${fmtN(c.skipped)}`,
          );
  }
  if (id && !watching(j) && !sampling(j) && !c.running) {
    const n = j.durationSamples;
    speed = metric(
      "平均耗时",
      n ? fmtDuration(j.durationMs / n) : "—",
      n === j.concludedAttempts ? `已结束 ${fmtN(n)} 次` : `已计时 ${fmtN(n)} / ${fmtN(j.concludedAttempts)} 次`,
    );
  }
  if (j.cacheReadTokens != null || j.cacheWriteTokens != null) {
    tokens.title += " · " + cacheLabel(j);
    tokens.append(h("small", { class: "cache-line" }, cacheLabel(j, true)));
  }
  const interactive = (node, fn) => {
    node.classList.add("inspectable");
    node.onclick = (e) => {
      if (!e.target.closest("button")) fn();
    };
  };
  interactive(tokens, () => inspectUsage(id ? j : context.totals, id ? null : context.jobs));
  if (id) interactive(bill, () => inspectUsage(j));
  const focusIndex = [...el.children].findIndex((m) => m.contains(document.activeElement));
  el.replaceChildren(progress, speed, tokens, bill);
  el.children[focusIndex]?.querySelector("button")?.focus({ preventScroll: true });
}

function renderList() {
  const task = state.taskId;
  const context = task ? taskScope(data, task) : data;
  const jobs = context.jobs;
  if (task) showTask(task, jobs);
  $("scopes").hidden = !!task;
  $("find").hidden = !!task;
  $("model-search").hidden = !task;
  const query = task ? $("search").value.trim().toLowerCase() : "";
  const empty = inSetup || (!task && !jobs.length && !data.hiddenCount);
  if (empty && !$("welcome").childElementCount) quickSetup($("welcome"), guide, inSetup);
  if (!empty && $("welcome").childElementCount) $("welcome").replaceChildren();
  $("welcome").hidden = !empty;
  $("stats").hidden = empty || !task;
  $("list-head").hidden = $("list").hidden = empty || !task;
  $("no-recent").hidden = empty || !!task || !!jobs.length;
  dashboard(context, !empty && !!jobs.length, allDays, findTasks);
  $("overview-tools").hidden = empty || (!!task && jobs.length < 7 && !query);
  if (empty || !task) {
    if (lastList) $("list").replaceChildren();
    lastList = "";
    return;
  }
  const matches = query
    ? jobs.filter((j) =>
        [j.name, j.id, ...j.models, ...j.providers, ...j.providers.map(providerName)].some((v) =>
          v?.toLowerCase().includes(query),
        ),
      )
    : jobs;
  metrics($("stats"), context.totals, null, context);
  $("list-title").replaceChildren(query ? "搜索结果" : "模型进度", h("span", {}, fmtN(matches.length)));
  const key = JSON.stringify([task, matches, allDays, query, data.hiddenCount]);
  if (key !== lastList) {
    lastList = key;
    arrange($("list"), matches, (j, old) => {
      const signature = JSON.stringify([task, j]);
      if (old?.signature === signature) return old;
      const c = j.counts;
      const reason = c.held
        ? `${j.topError?.kind && j.topError.count === c.held && !c.waiting ? kindLabel(j.topError.kind) : "待处理"} · ${fmtN(c.held)} 条`
        : c.waiting
          ? `${fmtN(c.waiting)} 条等待重试`
          : null;
      const cost =
        j.unknown && !j.spent && !j.billedAttempts
          ? "费用未知"
          : (j.estimated ? "≈ " : "") + money(jobCost(j));
      const row =
        old ||
        h(
          "div",
          { class: "job" },
          h("a", { class: "job-title", href: jobLink(j) }),
          h("div", { class: "job-state" }),
          h("div", { class: "progress" }, h("div"), stackBar(c)),
          h("div", { class: "job-cost" }),
          icon("right"),
        );
      const [title, status, progress, amount] = row.children;
      bindTaskMenu(row, j);
      row.dataset.problem = attention(j);
      const provider = (j.providers || []).map(providerName).join(" / ");
      const models = [!j.taskId && j.models.join(" / "), provider].filter(Boolean).join(" · ");
      if (title.firstChild?.title !== j.name || title.lastChild?.title !== models) {
        title.replaceChildren(
          h("b", { class: "ellipsis", title: j.name }, j.name),
          h(
            "small",
            { class: "job-model", title: models },
            family(j.models[0], j.providers?.[0]),
            h("span", { class: "ellipsis" }, models),
          ),
        );
      }
      if (j.budgetRisk) {
        status.replaceChildren(
          button(
            j.budgetRisk.next == null ? "费用未知" : "预计超支",
            () => reviewBudgetRisk(j.id),
            "btn sm risk-action",
          ),
        );
      } else if (c.held) {
        const action = button(
          "处理 " + fmtN(c.held) + " 条",
          () => intervene(j.id),
          "btn sm attention-action",
        );
        action.setAttribute("aria-label", "处理 " + j.name + " 的 " + fmtN(c.held) + " 条异常");
        status.replaceChildren(action);
        if (watching(j)) status.append(h("small", {}, "运行中"));
      } else if (j.taskBudget?.blocked && j.state === "paused" && !settled(j)) {
        status.replaceChildren(jobBadge(j));
      } else if (j.budgetBlocked && j.state === "paused" && !settled(j)) {
        status.replaceChildren(
          button(
            "调整预算",
            async () => {
              const summary = await api(path(j.id));
              if (!state.jobId && !inSettings) editBudget(summary);
            },
            "btn sm attention-action",
          ),
        );
      } else status.replaceChildren(jobBadge(j));
      progress.firstChild.replaceChildren(
        fmtN(done(c)) + " / " + fmtN(sum(c)),
        h("span", {}, progressLabel(percent(c))),
      );
      if (old) updateStack(progress.lastChild, c);
      amount.title = coverage(j);
      amount.replaceChildren(
        cost,
        h(
          "small",
          { class: c.held ? "bad" : "" },
          reason || (j.summaryOnly ? "仅摘要" : ago(j.lastActivity)),
        ),
      );
      row.signature = signature;
      return row;
    });
    if (!matches.length)
      $("list").append(h("div", { class: "empty" }, query ? "没有匹配的模型" : "评测任务不存在或已删除"));
  }
}
function renderJob(j, force = false) {
  if (!j) {
    location.hash = "overview";
    return;
  }
  if (j.id !== state.jobId) return;
  state.summary = j;
  $("detail").hidden = $("job-tools").hidden = false;
  $("title").textContent = $("title").title = j.name;
  document.title = [j.name, j.taskName, "Parallax"].filter(Boolean).join(" · ");
  $("status").replaceChildren(jobBadge(j));
  const pending = j.counts.queued || j.counts.waiting;
  const sample = j.single;
  $("export").hidden = !!j.summaryOnly;
  $("data-toolbar").hidden = !!j.summaryOnly;
  if (j.summaryOnly) {
    $("requests").hidden = true;
    $("models").hidden = false;
  }
  $("pause").hidden =
    !watching(j) &&
    !["preflight_blocked", "needs_attention"].includes(j.state) &&
    sample?.state !== "pending" &&
    !(sample?.state === "running" && sample.autoContinue);
  $("one").hidden =
    j.state !== "paused" ||
    !!j.counts.running ||
    sampling(j) ||
    !j.batches.some((b) => b.counts.queued && b.config.execution !== "batch");
  $("resume").hidden =
    !settled(j) &&
    (sampling(j) ||
      j.state === "completed" ||
      j.state === "importing" ||
      (!pending && !j.counts.held && !j.nativeBatches.some((b) => b.error)) ||
      (watching(j) && !j.counts.waiting) ||
      (!pending && j.counts.held && !j.errorGroups.some((g) => g.error.kind === "auth")));
  $("resume").replaceChildren(
    icon(settled(j) ? "check" : "play"),
    settled(j) ? "完成任务" : watching(j) ? "解除等待" : "全量运行",
  );
  $("resume").disabled = $("one").disabled = !!general().fatal || (!settled(j) && !!blocked(j));
  const metaKey = JSON.stringify([
    j.id,
    j.taskName,
    j.taskBudget?.currency,
    j.taskBudget?.limit,
    j.summaryOnly,
    j.batches.map((b) => [
      b.config.provider,
      b.config.model,
      b.config.thinking,
      b.config.execution,
      b.config.maxOutputTokens,
    ]),
  ]);
  if ($("meta").signature !== metaKey) {
    $("meta").signature = metaKey;
    $("meta").replaceChildren(
      ...configStrip(j, () =>
        j.summaryOnly ? $("models").scrollIntoView({ block: "start" }) : switchPanel("models", true),
      ),
      button(j.id.slice(0, 8), () => copyText(j.id), "link identity-id", "copy"),
    );
  }
  metrics($("job-stats"), j, j.id);
  renderDiagnosis(j);
  renderModels(j);
  renderSample(j).catch(fail);
  analytics(j, j.summaryOnly ? null : showRequests);
  if (!$("requests").hidden) requests(j, force);
}
async function removeJob(j) {
  if (!(await changeJob(j))) return;
  $("sheet").close();
  if (state.jobId === j.id) location.hash = "overview";
  connect();
}
function renderDiagnosis(j) {
  const nodes = [];
  const line = (text, action, tone = "") =>
    h(
      "div",
      { class: "notice " + tone },
      icon(tone === "bad" ? "attention" : "clock"),
      h("span", {}, text),
      action,
    );
  if (j.summaryOnly) {
    $("diagnosis").replaceChildren(
      h(
        "div",
        { class: "record-note" },
        icon("disk"),
        "仅保留任务摘要 · 明细已于 " + fmtTime(j.summaryAt) + " 清除",
      ),
    );
    return;
  }
  if (j.cleanupAt)
    nodes.push(
      h(
        "div",
        { class: "record-note" },
        icon("clock"),
        "明细将于 " + fmtTime(j.cleanupAt) + " 清除",
        h("a", { href: "#settings/storage", class: "link" }, "存储管理"),
      ),
    );
  if (j.single?.autoContinue && sampling(j))
    nodes.push(
      line(
        "单条通过后将自动全量运行",
        button(
          "取消自动运行",
          async () => {
            await post(path(j.id) + "/pause");
            refresh();
          },
          "btn sm",
        ),
      ),
    );
  if (!j.taskBudget && j.budget.limit == null && j.budget.unknown > 0 && j.state !== "completed")
    nodes.push(line("部分费用未知 · 未设置预算，运行不受限制", button("设置价格", editBudget, "btn sm")));
  if (j.budgetRisk) nodes.push(budgetRiskBanner(j));
  else if (blocked(j) && j.state !== "completed" && !settled(j))
    nodes.push(
      j.taskBudget?.blocked
        ? line(
            j.taskBudget.blocked,
            button("共享预算", () => editTaskBudget(j.taskId), "btn sm"),
            "bad",
          )
        : line(j.budget.blocked, button("调整预算", editBudget, "btn sm"), "bad"),
    );
  if (watching(j) || j.single?.state === "pending") {
    const cooldown = Math.max(
      0,
      ...j.batches
        .filter((b) => b.config.execution !== "batch" && (b.counts.queued || b.counts.waiting))
        .map((b) => controls()[scope(b)]?.cooldown || 0),
    );
    if (cooldown > Date.now()) nodes.push(line("通道冷却 · " + soon(cooldown) + " 后自动继续"));
  }
  if (j.nativeBatches.some((b) => b.phase === "uncertain")) {
    nodes.push(
      line(
        "远端提交状态未知，请核对分片 ID",
        button(
          "查看分片",
          () => {
            switchPanel("models", true);
          },
          "btn sm",
        ),
        "bad",
      ),
    );
  }
  const groups = j.errorGroups;
  for (const g of groups.slice(0, 3)) {
    const message = g.error.message || "未返回错误说明";
    const retry = g.state === "waiting" && watching(j);
    const batch = j.batches.length > 1 ? g.batch + " · " : "";
    nodes.push(
      line(
        h(
          "span",
          { title: message },
          batch + kindLabel(g.error.kind) + " · " + fmtN(g.count) + " 条",
          h("small", {}, retry ? "等待自动重试" : message.slice(0, 180)),
        ),
        g.state === "held"
          ? button("处理异常", () => intervene(j.id, g.batch), "btn sm")
          : button("查看请求", () => showRequests(g.state, g.batch), "btn sm"),
        g.state === "held" ? "bad" : "",
      ),
    );
  }
  if (groups.length > 3)
    nodes.push(
      button(
        `查看全部 ${groups.length} 组异常`,
        () =>
          sheet(
            "异常分组",
            ...groups.map((g) =>
              button(
                `${g.batch} · ${kindLabel(g.error.kind)} · ${g.count} 条`,
                () => {
                  $("sheet").close();
                  showRequests(g.state, g.batch);
                },
                "option",
              ),
            ),
          ),
        "link",
      ),
    );
  if (!groups.length && j.error && !j.nativeBatches.some((b) => b.phase === "uncertain"))
    nodes.push(line(errMsg(j.error), null, "bad"));
  if (j.state === "paused" && j.counts.running && !sampling(j))
    nodes.push(line(`已暂停新请求，仍有 ${fmtN(j.counts.running)} 条在途`));
  if (j.contentFiltered)
    nodes.push(
      line(
        `内容已过滤 · ${fmtN(j.contentFiltered)} 条`,
        button("查看请求", () => showRequests("filtered", ""), "btn sm"),
      ),
    );
  if (invalidSetup(j))
    nodes.push(
      h(
        "div",
        { class: "record-note" },
        icon("trash"),
        "配置有误时，可修正后重试或删除此任务。",
        button("删除任务", () => removeJob(j), "link bad"),
      ),
    );
  $("diagnosis").replaceChildren(...nodes);
}

async function renderSample(j) {
  const box = $("sample");
  const key =
    j.single && j.state === "paused" ? JSON.stringify([j.id, j.single, j.counts, j.lastActivity]) : "";
  if (lastSample === key) return;
  lastSample = key;
  if (!key || sampling(j)) return box.replaceChildren();
  if (!box.childElementCount) box.replaceChildren(h("div", { class: "surface sample-slot", "aria-busy": "true" }));
  const item = await api("/api/items/" + j.single.item);
  if (key !== lastSample) return;
  if (item.state === "queued") return box.replaceChildren();
  const input = tryJSON(item.input),
    result = tryJSON(item.result);
  const prompt = input.prompt ?? input.messages?.findLast((m) => m.role === "user")?.content;
  const text = typeof prompt === "string" ? prompt : prompt?.find?.((p) => p.type === "text")?.text;
  box.replaceChildren(
    h(
      "section",
      { class: "surface sample" },
      h(
        "div",
        { class: "sample-head" },
        icon("single"),
        h("h2", {}, "单条结果"),
        h("small", { class: "ellipsis" }, item.query_id + " · " + item.configBody.model),
        button("查看详情", () => openItem(item.id), "link"),
      ),
      h(
        "div",
        { class: "sample-body" },
        h("div", {}, h("small", {}, "输入"), h("p", {}, text?.slice(0, 1500) || "多模态消息")),
        h(
          "div",
          {},
          h("small", {}, result?.contentFiltered ? "内容已过滤" : "输出"),
          h("p", {}, result?.partial?.slice(0, 1500) || errMsg(item.error) || "—"),
        ),
      ),
    ),
  );
}

function showRequests(filter, batch = "") {
  switchPanel("requests", false, false);
  filterItems(filter, batch, false);
  $("data-toolbar").scrollIntoView({ block: "start" });
}
function switchPanel(panel, scroll = false, load = true) {
  for (const tab of $("data-switch").children)
    tab.setAttribute("aria-pressed", String(tab.dataset.panel === panel));
  $("requests").hidden = $("table-tools").hidden = panel !== "requests";
  $("models").hidden = panel !== "models";
  if (state.summary) {
    if (panel === "models") renderModels(state.summary);
    else if (load) requests(state.summary);
  }
  if (scroll) $("data-toolbar").scrollIntoView({ block: "start" });
}
$("data-switch").onclick = (e) => {
  if (e.target.dataset.panel) switchPanel(e.target.dataset.panel);
};
function renderModels(j) {
  if ($("models").hidden) return;
  const key = JSON.stringify([j.id, j.batches, j.nativeBatches, controls()]);
  if (lastModels === key) return;
  lastModels = key;
  const list = $("model-list");
  const remotes = new Map();
  for (const shard of j.nativeBatches) {
    if (!remotes.has(shard.config)) remotes.set(shard.config, []);
    remotes.get(shard.config).push(shard);
  }
  list.replaceChildren(
    ...j.batches.map((b) => {
      const c = b.config,
        count = b.counts,
        u = b.usage,
        ctl = controls()[scope(b)];
      const qty = (count.held || 0) + (count.waiting || 0) + (count.queued || 0);
      const stats = [
        c.provider,
        c.execution === "batch" ? "原生 Batch" : "实时",
        "思考 " + thinkingLabel(c.thinking),
        c.temperature != null && "温度 " + c.temperature,
        c.topP != null && "Top P " + c.topP,
        c.seed != null && "种子 " + c.seed,
        c.maxOutputTokens && "输出上限 " + fmtN(c.maxOutputTokens),
        ctl && c.execution !== "batch" && `在途 ${ctl.inFlight} · 自动窗口 ${ctl.cap}`,
        ctl?.cooldown > Date.now() && c.execution !== "batch" && "冷却 " + soon(ctl.cooldown),
      ].filter(Boolean);
      return h(
        "div",
        { class: "model-row" },
        h(
          "div",
          { class: "row" },
          family(c.model, c.provider),
          h("b", {}, c.model),
          h("span", { class: "tag" }, b.batch),
          !j.summaryOnly &&
            j.batches.length > 1 &&
            button("查看请求", () => showRequests("", b.batch), "link"),
          !j.summaryOnly &&
            button("查看参数", () => sheet("模型参数", h("pre", {}, JSON.stringify(c, null, 2))), "link"),
          button("用量明细", () => inspectUsage(j, null, c), "link"),
          qty > 0 &&
            button(
              "修改配置",
              () =>
                openConfigModal({
                  title: "修改配置",
                  scopeText: `${b.batch} · ${fmtN(qty)} 条未完成请求`,
                  scope: { batch: b.batch },
                  config: c,
                }),
              "btn sm",
            ),
        ),
        h("small", {}, stats.join(" · ")),
        stackBar(count),
        h(
          "small",
          {},
          [
            `完成 ${fmtN(done(count))} / ${fmtN(sum(count))}`,
            "输入 " + fmtN(u.inputTokens),
            "输出 " + fmtN(u.outputTokens),
            cacheLabel(u),
            Object.keys(u.cost).length && money(u.cost),
          ]
            .filter(Boolean)
            .join(" · "),
        ),
        ...(remotes.get(b.id) || []).map((b) => remoteLine(j, b)),
      );
    }),
  );
}
function remoteLine(j, b) {
  const name = b.remote_id || "llm-req-" + b.id;
  const pending = b.phase === "pending",
    reconcile = b.phase === "uncertain" || (pending && b.error);
  const action = (kind, title, explain) =>
    button(
      title,
      async () => {
        const body = { action: kind };
        if (explain) {
          const value = await confirmAction(title, explain, title, {
            danger: kind !== "attach",
            input: kind === "attach",
          });
          if (!value) return;
          if (kind === "attach") body.remoteId = value;
        }
        await post(path(j.id) + "/native-batches/" + b.id, body);
        refresh();
      },
      "btn sm",
    );
  return h(
    "div",
    { class: "row shard" },
    button(name, () => copyText(name), "link ellipsis"),
    badge(b.phase),
    fmtN(b.total) + " 条",
    b.status,
    b.cost != null && money({ USD: b.cost }),
    b.error && h("small", { class: "bad" }, b.error.message),
    pending && action("poll", "查询"),
    pending && !b.cancel && action("cancel", "取消分片", "同时暂停新请求。已执行部分可能计费。"),
    reconcile && action("attach", "关联 ID", "输入已核对的远端 Batch ID。"),
    reconcile && action("abandon", "放弃关联", "将停止回收此分片。远端可能仍在运行，重试可能重复计费。"),
  );
}

function openView() {
  document.querySelectorAll("dialog[open]").forEach((d) => d.close());
  closeSide();
  jobStream?.close();
  jobStream = null;
  const [route, query] = location.hash.slice(1).split("?");
  closeSettings();
  const previousTask = state.taskId;
  state.taskId = /^task\/([\w-]+)$/.exec(route)?.[1] || null;
  clearTask();
  if (previousTask !== state.taskId) {
    $("search").value = "";
    if (!allDays && !!previousTask !== !!state.taskId) connect();
  }
  document.body.classList.toggle("task-focus", !!state.taskId);
  inSetup = route === "setup";
  $("welcome").replaceChildren();
  inSettings = route === "settings" || route.startsWith("settings/");
  $("settings").hidden = !inSettings;
  const id = /^job\/([\w-]+)$/.exec(route)?.[1];
  document.body.dataset.direction = id ? (state.jobId ? "across" : "forward") : "back";
  state.jobId = id || null;
  state.summary = null;
  lastModels = lastSample = "";
  $("sample").replaceChildren();
  resetAnalytics();
  $("model-list").replaceChildren();
  switchPanel("requests");
  $("title").title = "";
  $("title").textContent = inSettings ? "设置" : id ? "任务详情" : "任务概览";
  document.title = $("title").textContent + " · Parallax";
  $("status").replaceChildren();
  $("back").hidden = !state.taskId && !id && !inSettings && !inSetup;
  $("overview").hidden = $("overview-tools").hidden = !!id || inSettings;
  $("detail").hidden = $("job-tools").hidden = true;
  window.scrollTo(0, 0);
  if (data) nav();
  if (inSettings) {
    settingsPage(route.split("/")[1], new URLSearchParams(query), {
      setTheme, setWallpaper, allDays, setDays, guide,
    });
    return;
  }
  if (!id) {
    if (data) renderList();
    return;
  }
  const qs = new URLSearchParams(query);
  filterItems(qs.get("state") || "", qs.get("batch") || "", false);
  if (!document.hidden) watchJob();
}
function watchJob() {
  const id = state.jobId;
  jobStream?.close();
  const stream = (jobStream = new EventSource(path(id) + "/events"));
  stream.onmessage = (event) => {
    if (jobStream === stream) renderJob(JSON.parse(event.data));
  };
  stream.onerror = async () => {
    if (stream !== jobStream) return;
    if (stream.readyState === EventSource.CLOSED) {
      try {
        renderJob(await api(path(id)));
      } catch (e) {
        if (state.jobId === id) {
          fail(e);
          location.hash = "overview";
        }
      }
    } else $("connection").textContent = "正在重连";
  };
}
function connect() {
  overviewStream?.close();
  const stream = (overviewStream = new EventSource(
    "/api/stream" + (allDays || state.taskId ? "?all=1" : ""),
  ));
  stream.onerror = () => {
    $("connection").textContent = "正在重连";
    $("connection").dataset.online = "false";
  };
  stream.onmessage = (event) => {
    if (stream !== overviewStream) return;
    data = JSON.parse(event.data);
    data.jobs.sort(orderJobs);
    syncFinder(data);
    updateNotifications(data.jobs);
    $("connection").textContent = "本地服务";
    $("connection").title = location.host;
    $("connection").dataset.online = "true";
    const free = general().diskFreeBytes;
    const low = free != null && free < 1024 ** 3;
    $("banner").hidden = !general().fatal && !low;
    $("banner").replaceChildren(
      general().fatal ? "已停止派发 · " + general().fatal : low ? "磁盘仅剩 " + bytes(free) : "",
      h("a", { href: "#settings/storage", class: "link" }, "存储管理"),
    );
    nav();
    if (state.summary) {
      renderModels(state.summary);
      renderDiagnosis(state.summary);
      metrics($("job-stats"), state.summary, state.jobId);
      if (general().fatal) $("resume").disabled = $("one").disabled = true;
    } else if (!state.jobId && !inSettings) renderList();
  };
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    if (!backgroundNotifications()) overviewStream?.close();
    jobStream?.close();
  } else {
    if (overviewStream?.readyState !== EventSource.OPEN) connect();
    if (state.jobId) watchJob();
  }
});
document.addEventListener(
  "refresh-job",
  guard(async () => {
    const id = state.jobId;
    if (id) {
      const j = await api(path(id));
      if (state.jobId === id) {
        renderJob(j, true);
      }
    } else if (!inSettings) connect();
  }),
);
$("scopes").onclick = (e) => {
  if (!e.target.dataset.days) return;
  setDays(e.target.dataset.days === "all");
};
function setDays(value, initial = false) {
  allDays = value;
  for (const btn of $("scopes").children)
    btn.setAttribute("aria-pressed", String((btn.dataset.days === "all") === allDays));
  if (!initial) {
    try {
      localStorage.setItem("llm-jobs-all", String(value));
    } catch {}
    connect();
  }
}
function findTasks(filter = "all") {
  closeSide();
  if (data) openFinder(data, filter, showExport);
}
$("find").onclick = $("find-all").onclick = () => findTasks();
$("include-all").onclick = () => setDays(true);
$("search").oninput = () => {
  if (data && !inSettings && !state.jobId) renderList();
};
$("back").onclick = () => {
  location.hash = state.summary?.taskId ? taskLink(state.summary.taskId) : "overview";
};
function closeSide() {
  document.body.classList.remove("expanded");
  $("menu").setAttribute("aria-expanded", "false");
  $("scrim").hidden = true;
}
$("menu").onclick = () => {
  document.body.classList.add("expanded");
  $("menu").setAttribute("aria-expanded", "true");
  $("scrim").hidden = false;
};
$("scrim").onclick = closeSide;
$("sidebar").onclick = (e) => {
  if (e.target.closest("a")) closeSide();
};
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSide();
  if (document.querySelector("dialog[open]")) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if (inSettings) return $("settings-body").querySelector("input[type=search]")?.focus();
    if (!state.jobId && !state.taskId) return findTasks();
    if (state.jobId && $("requests").hidden) switchPanel("requests");
    if (state.taskId) $("overview-tools").hidden = false;
    (state.jobId ? $("item-search") : $("search")).focus();
  }
});

$("pause").onclick = guard(async () => {
  await post(path() + "/pause");
  refresh();
});
$("one").onclick = guard(async () => {
  const j = state.summary;
  const batch =
    j.batches.find(
      (b) =>
        b.config.execution !== "batch" &&
        b.counts.queued &&
        (!state.batchFilter || state.batchFilter === b.batch),
    ) || j.batches.find((b) => b.config.execution !== "batch" && b.counts.queued);
  if (!batch) return;
  const first = (
    await api(path(j.id) + "/items?" + new URLSearchParams({ state: "queued", batch: batch.batch }))
  )[0];
  if (!first || state.jobId !== j.id) return;
  if (await confirmSingle(j, first, batch)) {
    await post(path(j.id) + "/run-one", { itemId: first.id });
    refresh();
  }
});
$("resume").onclick = guard(async () => {
  const j = state.summary;
  if (settled(j)) {
    await post(path(j.id) + "/complete");
    toast("已标记为完成");
    refresh();
    return;
  }
  if (
    !(await confirmJob(j, {
      release: watching(j),
      cooldown: j.batches.some((b) => controls()[scope(b)]?.cooldown > Date.now()),
    }))
  )
    return;
  await post(path(j.id) + (watching(j) ? "/resume" : "/continue"));
  refresh();
});
$("export").onclick = () => showExport(state.summary);
function showExport(j) {
  const link = (title, summary, compact) =>
    h(
      "a",
      {
        class: "option",
        href: path(j.id) + "/export" + (compact ? "?format=compact" : ""),
        download: "",
        onclick: () => $("sheet").close(),
      },
      icon("download"),
      h("div", {}, title, h("small", {}, summary)),
    );
  sheet(
    "导出 JSONL",
    ...(j.strategy === "summary" && j.state === "completed"
      ? [
          h(
            "small",
            { class: "cool" },
            j.cleanupAt
              ? "明细将于 " + fmtTime(j.cleanupAt) + " 清除。"
              : `首次导出后 ${j.graceDays} 天清除明细，可在存储设置取消。`,
          ),
        ]
      : []),
    ...(j.state === "completed"
      ? []
      : [h("small", { class: "cool" }, "任务尚未完成，导出内容可能随进度变化。")]),
    link("分析结果", "保留 ID、元数据、文本、用量和异常标记", true),
    link("完整记录", "包含原始输入、配置、输出和请求记录", false),
  );
}
$("more").onclick = () => {
  const j = state.summary;
  const key = j.submission_key || j.taskKey;
  const remove = button("删除任务", () => removeJob(j), "option bad", "trash");
  remove.disabled = !j.canDelete;
  remove.title = j.blocked || "";
  sheet(
    "任务操作",
    h("small", {}, "创建于 " + fmtTime(j.created)),
    ...(key ? [button("复制提交键 · " + key, () => copyText(key), "option", "copy")] : []),
    button("复制任务链接", () => copyText(location.href), "option", "copy"),
    button(
      "价格与预算",
      () => {
        $("sheet").close();
        editBudget();
      },
      "option",
      "cost",
    ),
    ...(j.state === "completed" ? [] : [completionOption(j, $("sheet"))]),
    remove,
  );
};
const themes = { auto: ["跟随系统", "theme"], light: ["浅色", "sun"], dark: ["深色", "moon"] };
function setWallpaper(mode) {
  const value = mode === "still" ? "still" : "auto";
  document.documentElement.dataset.wallpaper = value;
  try {
    localStorage.setItem("parallax-wallpaper", value);
  } catch {}
}
function setTheme(mode) {
  if (!Object.hasOwn(themes, mode)) mode = "auto";
  const [title, name] = themes[mode];
  document.documentElement.dataset.theme = mode;
  $("theme").title = title;
  $("theme").setAttribute("aria-label", "主题 · " + title);
  $("theme").replaceChildren(icon(name));
  for (const b of $("settings-body").querySelectorAll('[aria-label="外观"] button'))
    b.setAttribute("aria-pressed", String(b.dataset.value === mode));
  try {
    localStorage.setItem("llm-jobs-theme", mode);
  } catch {}
}
$("theme").onclick = () =>
  setTheme({ auto: "light", light: "dark", dark: "auto" }[document.documentElement.dataset.theme]);
try {
  setWallpaper(localStorage.getItem("parallax-wallpaper"));
  setTheme(localStorage.getItem("llm-jobs-theme"));
  setDays(localStorage.getItem("llm-jobs-all") === "true", true);
} catch {
  setTheme("auto");
}
const code = `from llm_jobs import LLMJobs

client = LLMJobs("${location.origin}")
job = client.prepare(
    name="情感分类",
    submission_key="reviews-dev-v1",
    run_policy={"online": "review", "batch": "manual"},
    config={"provider": "deepseek", "model": "deepseek-flash"},
    queries=[
        {"id": "001", "prompt": "判断情感：送达很快。"},
        {"id": "002", "prompt": "判断情感：包装破损。"},
    ],
)
print(client.url(job))`;
function codeBlock(title, content) {
  return h(
    "section",
    { class: "code" },
    h(
      "div",
      { class: "row" },
      h("b", {}, title),
      button("复制", () => copyText(content), "link", "copy"),
    ),
    h("pre", {}, content),
  );
}
function guide() {
  closeSide();
  sheet(
    "Python 接入",
    codeBlock("安装 Python 客户端 · 仓库根目录", "python3 -m pip install -e ."),
    codeBlock("Python · 单条运行", code),
    h("small", {}, "在设置中配置平台与密钥。实时请求可能计费，原生 Batch 等待确认。"),
  );
}
window.addEventListener("hashchange", openView);
openView();
if (!overviewStream) connect();
