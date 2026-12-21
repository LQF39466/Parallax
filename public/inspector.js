import {
  $,
  h,
  icon,
  money,
  state,
  badge,
  fmtN,
  sum,
  cacheLabel,
  fmtTime,
  fmtDuration,
  tryJSON,
  errObj,
  kindLabel,
  path,
  post,
  api,
  toast,
  copyText,
  refresh,
  guard,
  SYSTEMONE_MODELS,
  ACTIONABLE,
  ACTION_LABELS,
} from "./ui.js";
import { chooseModel } from "./catalog.js";
import { confirmChange, confirmSingle, retryOnline } from "./authorize.js";

const pretty = (data) => JSON.stringify(data, null, 2);
const textOf = (data) => (typeof data === "string" ? data : pretty(data));
const charge = (cost, currency) => (cost == null ? null : money({ [currency || "unknown"]: cost }, 6));

function cacheUsage(usage) {
  const parts = cacheLabel(usage);
  return parts ? "输入含" + parts + " Token" : "";
}

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const transitions = new WeakMap();
function enterFrom(element, direction) {
  if (!direction || !element || reducedMotion.matches) return;
  transitions.get(element)?.cancel();
  const animation = element.animate(
    [
      { opacity: 0.45, translate: 14 * Math.sign(direction) + "px 0" },
      { opacity: 1, translate: "0 0" },
    ],
    { duration: 245, easing: "cubic-bezier(.19, 1.15, .36, 1)" },
  );
  transitions.set(element, animation);
}

function copyButton(title, getText) {
  return h(
    "button",
    { type: "button", class: "icon", title, "aria-label": title, onclick: guard(() => copyText(getText())) },
    icon("copy"),
  );
}

// Native buttons also work with Tab and Space. Arrow keys stay within a focused group.
function switcher(group, select) {
  const buttons = [...group.querySelectorAll("button")];
  let current = 0;
  function activate(index) {
    current = index;
    buttons.forEach((button, i) => button.setAttribute("aria-pressed", String(i === index)));
    return select(index, buttons[index]);
  }
  buttons.forEach((button, i) => {
    button.onclick = guard(() => {
      const direction = i - current;
      if (direction) enterFrom(activate(i), direction);
    });
    button.onkeydown = (event) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      if (!step) return;
      event.preventDefault();
      event.stopPropagation();
      const next = (i + step + buttons.length) % buttons.length;
      buttons[next].focus({ preventScroll: true });
      buttons[next].click();
    };
  });
  return activate;
}

const sameModel = (a, b) => a.provider === b.provider && a.model === b.model;
function modelRestriction(job, count) {
  if (job.taskId) return "对比任务中的平台和模型已锁定。";
  if (job.batches.some((b) => !sum(b.counts))) return "有配置尚未添加请求，无法更换平台或模型。";
  if (count !== sum(job.counts)) return "更换平台或模型需选中任务的全部请求。";
  return "";
}

function editor(prefix, jsonId) {
  const field = (name, control) => h("label", { class: "qfield" }, name, control);
  const input = (key, options = {}) =>
    h("input", { type: "text", class: "input", id: prefix + "-cfg-" + key, spellcheck: false, ...options });
  const select = (options) =>
    h(
      "select",
      { class: "input" },
      options.map(([v, t]) => h("option", { value: v }, t)),
    );
  const provider = input("provider");
  const model = input("model");
  const mode = select([
    ["online", "实时"],
    ["batch", "原生 Batch"],
  ]);
  let generation = 0,
    fixed,
    initial;
  const choose = h(
    "button",
    {
      type: "button",
      class: "icon choose-model",
      title: "选择模型",
      "aria-label": "选择模型",
      "aria-haspopup": "dialog",
      onclick: guard(async () => {
        const ticket = generation;
        const config = read();
        const selected = await chooseModel({
          provider: provider.value,
          model: model.value,
          protocol: config.protocol,
          execution: mode.value,
        });
        if (ticket !== generation || !choose.closest("dialog").open) return;
        if (selected !== null) {
          config.model = model.value = selected;
          json.value = pretty(config);
          updateControls(config);
        }
        choose.focus({ preventScroll: true });
      }),
    },
    icon("model"),
  );
  const thinking = select([
    ["__default__", "默认"],
    ["off", "关闭"],
    ...["minimal", "low", "medium", "high", "xhigh", "max"].map((k) => [k, k]),
    ["__custom__", "自定义"],
  ]);
  thinking.lastChild.disabled = true;
  const temp = input("temp", { type: "number", min: 0, step: 0.1, placeholder: "默认" });
  const max = input("max", { type: "number", min: 1, step: 1, placeholder: "默认" });
  const presets = [256, 512, 1024, 2048, 4096, 8192].map((n) =>
    h(
      "button",
      {
        type: "button",
        value: String(n),
        onclick: () => {
          max.value = String(n);
          max.dispatchEvent(new Event("input"));
        },
      },
      n,
    ),
  );
  const picks = h("div", { class: "token-presets", role: "group", "aria-label": "输出上限预设" }, presets);
  const modelField = h(
    "div",
    { class: "qfield" },
    h("label", { htmlFor: model.id }, "模型"),
    h("div", { class: "model-picker" }, model, choose),
  );
  const providerField = field("平台", provider);
  const identity = h("b", { class: "ellipsis" });
  const explanation = h("small");
  const fixedModel = h("div", { class: "fixed-model" }, icon("lock"), h("div", {}, identity, explanation));
  const form = h(
    "div",
    { class: "model-form" },
    modelField,
    providerField,
    field("执行方式", mode),
    field("思考强度", thinking),
    field("温度", temp),
    field("输出上限 · Token", max),
    picks,
  );
  const json = h("textarea", { id: jsonId, rows: 12, spellcheck: false, "aria-label": "配置 JSON" });
  const tabs = h(
    "div",
    { class: "segmented", role: "group", "aria-label": "参数视图" },
    h("button", { type: "button" }, "常用参数"),
    h("button", { type: "button" }, "配置 JSON"),
  );
  const activate = switcher(tabs, (index) => {
    form.hidden = index === 1;
    json.hidden = !form.hidden;
    if (form.hidden) return json;
    syncInputs(read());
    return form;
  });
  $(prefix + "-editor").append(
    h(
      "header",
      { class: "pane-tools" },
      tabs,
      copyButton("复制配置", () => (fixed ? pretty(read()) : json.value)),
    ),
    fixedModel,
    form,
    json,
  );

  // A partial edit exposes only mutable parameters. Keep full configurations
  // on the clipboard and on the wire, including when a user pastes JSON.
  function fields(config) {
    if (!fixed) return pretty(config);
    const { provider, model, ...parameters } = config;
    return pretty(parameters);
  }
  function invalid(message) {
    activate(1);
    json.focus({ preventScroll: true });
    throw Error(message);
  }
  function read() {
    const config = tryJSON(json.value);
    if (!config || typeof config !== "object" || Array.isArray(config)) invalid("请输入有效的 JSON 配置对象");
    if (!fixed) return config;
    for (const key of ["provider", "model"]) {
      if (Object.hasOwn(config, key) && config[key] !== fixed[key]) invalid(explanation.textContent);
    }
    return { ...config, ...fixed };
  }
  function updateControls(c) {
    const systemOne =
      c.provider === "opencode" && (c.protocol === "systemone" || SYSTEMONE_MODELS.has(c.model));
    for (const element of [mode, thinking, temp, max]) element.disabled = json.readOnly || systemOne;
    picks.hidden = json.readOnly || systemOne;
    for (const btn of presets) btn.setAttribute("aria-pressed", String(btn.value === max.value));
  }
  function syncInputs(c) {
    provider.value = c.provider ?? "";
    model.value = c.model ?? "";
    mode.value = c.execution || "online";
    thinking.value = c.thinking ?? "__default__";
    if (!thinking.value) thinking.value = "__custom__";
    temp.value = c.temperature ?? "";
    max.value = c.maxOutputTokens ?? "";
    updateControls(c);
  }
  function bind(control, key, value) {
    control.oninput = guard(() => {
      const config = read();
      config[key] = value();
      if (control === mode) {
        if (mode.value === "batch" && config.stream === true) delete config.stream;
        if (mode.value === "online") delete config.batchSize;
      }
      json.value = fields(config);
      updateControls(config);
    });
  }
  bind(model, "model", () => model.value.trim());
  bind(provider, "provider", () => provider.value.trim());
  bind(mode, "execution", () => (mode.value === "batch" ? "batch" : undefined));
  bind(thinking, "thinking", () => (thinking.value === "__default__" ? undefined : thinking.value));
  bind(temp, "temperature", () => (temp.value === "" ? undefined : Number(temp.value)));
  bind(max, "maxOutputTokens", () => (max.value === "" ? undefined : Number(max.value)));

  return {
    load(config, { editable, restriction, keepView = false }) {
      generation++;
      fixed = editable && restriction ? { provider: config.provider, model: config.model } : null;
      fixedModel.hidden = !fixed;
      tabs.lastElementChild.textContent = fixed ? "参数 JSON" : "配置 JSON";
      explanation.textContent = restriction;
      identity.title = identity.textContent = fixed ? fixed.provider + " · " + fixed.model : "";
      modelField.hidden = providerField.hidden = !!fixed;
      choose.hidden = choose.disabled = model.readOnly = provider.readOnly = !editable || !!fixed;
      json.readOnly = !editable;
      initial = json.value = fields(config);
      activate(keepView && form.hidden ? 1 : 0);
      form.scrollTop = json.scrollTop = json.scrollLeft = 0;
      model.scrollLeft = provider.scrollLeft = 0;
    },
    changed: (config) => fields(config) !== initial,
    read,
  };
}
const itemEditor = editor("item", "config");
const batchEditor = editor("batch", "cfg-json");
let version = 0;

function renderDecisionTable(decision) {
  const answers = decision?.answers;
  if (!answers || typeof answers !== "object") return null;
  const rows = Object.entries(answers).map(([qid, ans]) => {
    const probs = Object.entries(ans.probabilities || {}).sort((a, b) => b[1] - a[1]);
    return h(
      "tr",
      {},
      h("td", { class: "mono" }, qid),
      h("td", {}, h("span", { class: "badge", dataset: { s: "completed" } }, ans.choice || "—")),
      h("td", { class: "num mono" }, ans.confidence != null ? `${(ans.confidence * 100).toFixed(1)}%` : "—"),
      h(
        "td",
        {},
        h(
          "div",
          { class: "prob-bar-wrap" },
          ...probs.map(([opt, p]) =>
            h(
              "span",
              { class: `prob-pill ${opt === ans.choice ? "picked" : ""}` },
              opt,
              h("b", {}, `${(p * 100).toFixed(1)}%`),
            ),
          ),
        ),
      ),
    );
  });

  return h(
    "div",
    { class: "decision-table" },
    h(
      "table",
      {},
      h(
        "thead",
        {},
        h(
          "tr",
          {},
          h("th", {}, "题目"),
          h("th", {}, "选择"),
          h("th", { class: "num" }, "置信度"),
          h("th", {}, "选项概率"),
        ),
      ),
      h("tbody", {}, ...rows),
    ),
  );
}

function renderLogprobs(logprobs) {
  const content = logprobs?.content;
  if (!Array.isArray(content) || !content.length) return null;
  const flow = h("div", { class: "logprobs-flow" });
  const more = h("button", { class: "btn sm", onclick: appendTokens }, "显示更多");
  let offset = 0;
  function appendTokens() {
    const entries = content.slice(offset, offset + 500);
    flow.append(
      ...entries.map((entry) => {
        const prob = Math.exp(entry.logprob ?? 0);
        const pct = (prob * 100).toFixed(1);
        const hueColor = prob >= 0.8 ? "var(--ok)" : prob >= 0.4 ? "var(--wait)" : "var(--bad)";
        const alpha = Math.round((1 - Math.min(0.95, prob)) * 28 + 6);
        const topList = (entry.top_logprobs || [])
          .slice(0, 5)
          .map(
            (t) =>
              `${JSON.stringify(t.token)}: ${(Math.exp(t.logprob) * 100).toFixed(1)}% (${t.logprob.toFixed(3)})`,
          )
          .join("\n");
        const tip = `Token: ${JSON.stringify(entry.token)}\n概率: ${pct}% (logprob ${Number(entry.logprob).toFixed(4)})${topList ? `\n\nTop 候选:\n${topList}` : ""}`;
        return h(
          "span",
          {
            class: "lp-tok",
            style: `background:color-mix(in srgb, ${hueColor} ${alpha}%, transparent)`,
            title: tip,
          },
          entry.token === "\n" ? "↵\n" : entry.token,
        );
      }),
    );
    offset += entries.length;
    more.hidden = offset >= content.length;
  }
  appendTokens();
  return h("div", { class: "probabilities" }, flow, more);
}

function renderOutcome(item, result) {
  const err = errObj(item.error);
  const last = item.attemptHistory?.at(-1);
  let partial;
  if (!result) {
    for (let i = (item.attemptHistory?.length || 0) - 1; i >= 0; i--) {
      const attempt = tryJSON(item.attemptHistory[i].partial);
      if (attempt?.text || attempt?.reasoning) {
        partial = attempt;
        break;
      }
    }
  }
  const text = result?.partial ?? partial?.text;
  const reasoning = result?.reasoning ?? partial?.reasoning;
  const probabilities = result?.logprobs ?? partial?.logprobs;
  const output = h("div", { class: "pane-scroll", tabindex: 0, "aria-label": "输出内容" });
  const usage = result?.usage ?? tryJSON(last?.usage);
  const tokenLabel = (n) => (n == null ? "—" : fmtN(n));
  $("request-tokens").textContent =
    usage?.inputTokens != null || usage?.outputTokens != null
      ? "输入 " + tokenLabel(usage.inputTokens) + " · 输出 " + tokenLabel(usage.outputTokens) + " Token"
      : "暂无 Token 用量";
  $("request-cache").textContent = cacheUsage(usage);
  const finish = result?.finishReason;
  $("request-metrics").title = finish ? "结束原因 · " + finish : "";
  $("request-metrics").textContent = [
    fmtN(item.attemptHistory?.length) + " 次请求",
    finish && finish !== "stop" && !result.contentFiltered && finish,
    last?.ended && fmtDuration(last.ended - last.started),
    charge(result?.cost ?? last?.cost, result?.currency ?? last?.currency),
  ]
    .filter(Boolean)
    .join(" · ");

  function answer() {
    const nodes = [];
    if (err) {
      const next =
        item.state === "waiting" && item.next && itemSource.job.state !== "paused"
          ? "下次重试 " + fmtTime(item.next)
          : null;
      const reason = [kindLabel(err.kind), err.status && "HTTP " + err.status, err.code]
        .filter(Boolean)
        .join(" · ");
      nodes.push(
        h(
          "div",
          { class: "request-error" },
          h("b", {}, reason),
          h("p", {}, err.message || textOf(err)),
          next && h("small", {}, next),
        ),
      );
    }
    if (result?.contentFiltered) {
      const filter = result.contentFilter;
      nodes.push(
        h("p", { class: "wait" }, filter?.message || filter?.reason || textOf(filter) || "内容已过滤"),
      );
    }
    if (partial && text) nodes.push(h("small", { class: "wait" }, "部分输出"));
    if (result?.decision) nodes.push(renderDecisionTable(result.decision));
    else if (text) nodes.push(h("pre", { class: "request-text" }, text));
    if (!nodes.length) {
      const placeholder = { queued: "等待运行", running: "等待模型响应", skipped: "已跳过" }[item.state];
      nodes.push(h("p", { class: "muted" }, placeholder || "无文本输出"));
    }
    return nodes;
  }

  const views = [
    {
      label: "输出",
      render: answer,
      copy: () => text || textOf(result?.decision || err || result || partial),
    },
  ];
  if (reasoning)
    views.push({
      label: "思考",
      render: () => h("pre", { class: "request-text" }, reasoning),
      copy: () => reasoning,
    });
  if (probabilities?.content?.length)
    views.push({
      label: "Token 概率",
      render: () => renderLogprobs(probabilities),
      copy: () => pretty(probabilities),
    });
  if (err?.body)
    views.push({
      label: "平台响应",
      render: () => h("pre", {}, textOf(tryJSON(err.body))),
      copy: () => textOf(tryJSON(err.body)),
    });

  let selected;
  const copy = copyButton("复制输出", () => selected.copy());
  const section =
    views.length === 1
      ? h("h3", {}, "输出")
      : h(
          "div",
          { class: "segmented", role: "group", "aria-label": "输出视图" },
          views.map((v) => h("button", { type: "button" }, v.label)),
        );
  function show(index) {
    selected = views[index];
    copy.hidden = !result && !err && !partial;
    copy.title = "复制" + selected.label;
    copy.setAttribute("aria-label", copy.title);
    const content = selected.render();
    output.replaceChildren(...(Array.isArray(content) ? content.filter(Boolean) : [content]));
    output.scrollTop = 0;
    return output;
  }
  if (views.length > 1) switcher(section, show)(0);
  else show(0);
  $("modal-outcome").replaceChildren(h("header", { class: "pane-tools" }, section, copy), output);
}

function renderInputSection(input, editable) {
  const messages = Array.isArray(input.messages);
  const prompt = $("prompt");
  const messagePane = $("messages-view");
  const toggle = $("toggle-prompt-override");
  const format = $("format-prompt");
  prompt.readOnly = !editable;
  prompt.value = input.prompt ?? "";
  prompt.placeholder = messages ? "留空保留原会话" : "";
  prompt.scrollTop = messagePane.scrollTop = 0;
  toggle.hidden = !messages || !editable;
  messagePane.replaceChildren();

  if (messages) {
    const roles = { system: "系统", user: "用户", assistant: "助手", tool: "工具" };
    for (const m of input.messages) {
      const content = textOf(m.content);
      messagePane.append(
        h(
          "div",
          { class: "conversation-turn" },
          h(
            "header",
            { class: "pane-tools" },
            h("b", {}, roles[m.role] || m.role),
            copyButton("复制消息", () => content),
          ),
          h("pre", { class: "request-text" }, content),
        ),
      );
    }
    if (input.metadata != null)
      messagePane.append(h("small", {}, "元数据"), h("pre", {}, pretty(input.metadata)));
  }

  function setOverride(override) {
    state.overrideMessages = override;
    prompt.hidden = messages && !override;
    messagePane.hidden = !prompt.hidden;
    toggle.textContent = override ? "保留原会话" : "替换为文本";
    $("prompt-label").textContent = override ? "新输入" : "输入";
    if (override) prompt.focus();
  }
  setOverride(false);
  toggle.onclick = () => {
    setOverride(!state.overrideMessages);
    enterFrom(state.overrideMessages ? prompt : messagePane, state.overrideMessages ? 1 : -1);
  };
  prompt.oninput = () => {
    format.hidden = messages || !/^\s*[\[{]/.test(prompt.value);
  };
  prompt.oninput();
  format.onclick = () => {
    const parsed = tryJSON(prompt.value);
    if (parsed && typeof parsed === "object") prompt.value = pretty(parsed);
    else toast("输入不是有效的 JSON", "error");
  };
  $("copy-prompt").onclick = () => copyText(prompt.hidden ? pretty(input.messages) : prompt.value);
}

function renderTimeline(item) {
  const entries = [];
  for (const attempt of item.attemptHistory || []) {
    const usage = tryJSON(attempt.usage);
    const err = errObj(attempt.error);
    const partial = tryJSON(attempt.partial);
    const cache = cacheUsage(usage);
    const origin = tryJSON(attempt.billing_config);
    const stats = [
      attempt.ended && fmtDuration(attempt.ended - attempt.started),
      usage?.inputTokens != null && "输入 " + fmtN(usage.inputTokens),
      usage?.outputTokens != null && "输出 " + fmtN(usage.outputTokens),
      charge(attempt.cost, attempt.currency),
    ]
      .filter(Boolean)
      .join(" · ");
    entries.push({
      time: attempt.started,
      node: h(
        "li",
        { dataset: { ok: attempt.state === "succeeded" ? "true" : err ? "false" : "" } },
        h(
          "div",
          { class: "row" },
          badge(attempt.state),
          origin && h("small", {}, origin.provider + " · " + origin.model),
          !attempt.counted && h("small", {}, "不计入重试次数"),
          h("small", {}, fmtTime(attempt.started)),
        ),
        stats && h("div", {}, stats),
        cache && h("small", {}, cache),
        err && h("p", { class: "bad" }, kindLabel(err.kind) + " · " + (err.message || textOf(err))),
        attempt.request_id &&
          h(
            "div",
            { class: "row" },
            h("small", { class: "mono" }, attempt.request_id),
            copyButton("复制平台请求 ID", () => attempt.request_id),
          ),
        partial?.text && h("pre", {}, partial.text),
      ),
    });
  }
  for (const act of item.actions || []) {
    const detail = tryJSON(act.detail);
    entries.push({
      time: act.time,
      node: h(
        "li",
        {},
        h(
          "div",
          { class: "row" },
          h("b", {}, ACTION_LABELS[act.action] || act.action),
          h("small", {}, fmtTime(act.time)),
        ),
        detail &&
          typeof detail === "object" &&
          Object.keys(detail).length > 0 &&
          h("pre", {}, pretty(detail)),
      ),
    });
  }
  entries.sort((a, b) => a.time - b.time);
  $("attempts").replaceChildren(
    ...(entries.length ? entries.map((e) => e.node) : [h("li", { class: "muted" }, "暂无请求记录")]),
  );
}

function renderRaw(item) {
  $("raw-request").textContent = pretty({
    ...item,
    input: tryJSON(item.input),
    error: tryJSON(item.error),
    result: tryJSON(item.result),
    attemptHistory: (item.attemptHistory || []).map((a) => ({
      ...a,
      error: tryJSON(a.error),
      usage: tryJSON(a.usage),
      partial: tryJSON(a.partial),
    })),
    actions: (item.actions || []).map((act) => ({ ...act, detail: tryJSON(act.detail) })),
  });
  $("raw-request").scrollTop = 0;
}
$("copy-raw").onclick = () => copyText($("raw-request").textContent);

const dialog = $("modal");
let itemSource;
let activeView = 0;
const showView = switcher($("request-views"), (index, button) => {
  activeView = index;
  const target = button.getAttribute("aria-controls");
  for (const section of dialog.querySelectorAll(".modal-body > section"))
    section.hidden = section.id !== target;
  if (target === "raw" && !$("raw-request").textContent) renderRaw(state.current);
  if (target === "timeline" && !$("attempts").childElementCount) renderTimeline(state.current);
  dialog.querySelector(".modal-body").scrollTop = 0;
  return $(target);
});
dialog.addEventListener("close", async () => {
  if (dialog.open) return;
  version++;
  // Preserve the exiting sheet's layout through the native dialog transition.
  await Promise.allSettled(dialog.getAnimations().map((a) => a.finished));
  if (dialog.open) return;
  $("raw-request").textContent = "";
  $("attempts").replaceChildren();
  $("modal-outcome").replaceChildren();
  $("messages-view").replaceChildren();
  $("prompt").value = "";
  $("prompt").oninput = null;
  for (const id of ["copy-id", "copy-prompt", "toggle-prompt-override", "format-prompt"])
    $(id).onclick = null;
  state.current = null;
  itemSource = null;
});

export async function openItem(id, direction = 0, source = { job: state.summary, rows: state.rows }) {
  const ticket = ++version;
  const item = await api("/api/items/" + id);
  if (
    item.job !== source.job?.id ||
    ticket !== version ||
    (source.active ? !source.active() : item.job !== state.jobId)
  )
    return;
  itemSource = source;
  const switching = dialog.open;
  const previousFocus = document.activeElement;
  state.current = item;
  const result = tryJSON(item.result);
  const editable = ACTIONABLE.has(item.state);
  const j = source.job;
  const runnable =
    j.state === "paused" &&
    !j.counts.running &&
    !j.budget.blocked &&
    (!j.single || j.single.state === "done") &&
    item.state === "queued" &&
    item.configBody.execution !== "batch";

  $("modal-title").title = item.query_id;
  const codepoints = Array.from(item.query_id);
  $("modal-title").replaceChildren(
    h("span", { class: "ellipsis" }, codepoints.slice(0, -5).join("")),
    h("span", {}, codepoints.slice(-5).join("")),
  );
  $("copy-id").onclick = () => copyText(item.query_id, "已复制请求 ID");
  const model = [item.configBody.provider, item.configBody.model, item.batch].filter(Boolean).join(" · ");
  $("request-model").textContent = $("request-model").title = model;
  $("request-state").replaceChildren(badge(result?.contentFiltered ? "filtered" : item.state));

  const idx = source.rows.findIndex((r) => r.id === id);
  $("prev-item").disabled = idx <= 0;
  $("next-item").disabled = idx < 0 || idx >= source.rows.length - 1;
  renderInputSection(JSON.parse(item.input), editable);
  renderOutcome(item, result);
  itemEditor.load(item.configBody, {
    editable,
    restriction: modelRestriction(j, 1),
    keepView: switching && activeView === 1,
  });
  dialog.querySelector(".request-actions").hidden = !editable && !runnable;
  $("run-item").hidden = !runnable;
  $("retry").hidden = !editable;
  $("retry-online").hidden = item.state !== "held" || item.configBody.execution !== "batch";
  $("skip").hidden = !editable || item.state === "skipped";
  const paused = j.state === "paused";
  $("retry").replaceChildren(icon(paused ? "check" : "refresh"), paused ? "保存并排队" : "保存并重试");
  $("raw-request").textContent = "";
  $("attempts").replaceChildren();
  const visible = showView(switching ? activeView : 0);
  if (!switching) dialog.showModal();
  visible.scrollTop = visible.scrollLeft = 0;
  if (switching) {
    enterFrom(visible, direction);
    if (
      !dialog.contains(document.activeElement) ||
      previousFocus?.disabled ||
      previousFocus?.closest("[hidden]")
    ) {
      const fallback = direction > 0 ? $("prev-item") : $("next-item");
      (fallback.disabled ? dialog.querySelector("[data-close]") : fallback).focus({ preventScroll: true });
    }
  }
}

for (const [key, direction] of [
  ["prev-item", -1],
  ["next-item", 1],
]) {
  $(key).onclick = guard(async () => {
    const rows = itemSource.rows;
    const idx = rows.findIndex((r) => r.id === state.current?.id);
    const next = idx >= 0 && rows[idx + direction];
    if (next) await openItem(next.id, direction, itemSource);
  });
}
$("modal").addEventListener("keydown", (e) => {
  if (
    e.altKey ||
    e.metaKey ||
    e.ctrlKey ||
    e.shiftKey ||
    ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)
  )
    return;
  const target = { ArrowLeft: "prev-item", ArrowRight: "next-item" }[e.key];
  if (!target) return;
  e.preventDefault();
  if (!$(target).disabled) $(target).click();
});

$("run-item").onclick = guard(async () => {
  const item = state.current;
  if (!(await confirmSingle(itemSource.job, item)) || !dialog.open || item !== state.current) return;
  await post(`/api/jobs/${item.job}/run-one`, { itemId: item.id });
  $("modal").close();
  refresh();
});

async function retryItem(online) {
  const item = state.current;
  const source = itemSource;
  const input = JSON.parse(item.input);
  const patch = {};
  let config;
  try {
    config = itemEditor.read();
  } catch (error) {
    showView(1);
    $("config").focus({ preventScroll: true });
    throw error;
  }
  if (itemEditor.changed(config)) patch.config = config;
  if (Array.isArray(input.messages)) {
    if (state.overrideMessages && $("prompt").value !== "") patch.prompt = $("prompt").value;
  } else if ($("prompt").value !== (input.prompt ?? "")) {
    patch.prompt = $("prompt").value;
  }
  if (online) {
    return retryOnline(source.job, { ids: [item.id] }, 1, {
      patch, sample: item.query_id,
      active: () => dialog.open && state.current === item && (!source.active || source.active()),
      onApplied() {
        if (state.current === item) dialog.close();
        source.onApplied?.();
      },
    });
  }
  await actOnItem(item, "retry", patch);
}
$("retry").onclick = guard(() => retryItem(false));
$("retry-online").onclick = guard(() => retryItem(true));

$("skip").onclick = guard(() => actOnItem(state.current, "skip"));

export const expectedScope = (job, count) => ({
  expectedCount: count,
  expectedJobState: job.state,
  expectedActionId: job.actionId,
});

export function retryNotice(job) {
  if (job.state === "paused") return "任务保持暂停，恢复后可能再次计费。";
  if (job.state === "preflight_blocked" && job.counts.queued)
    return `重试可能再次计费。预检通过后，排队中的 ${fmtN(job.counts.queued)} 条请求将继续运行。`;
  return "重试可能再次计费。";
}

async function actOnItem(item, action, patch) {
  const source = itemSource;
  const retry = action === "retry";
  const config = patch?.config ?? item.configBody;
  const verb = retry ? (source.job.state === "paused" ? "重新排队" : "重试") : "跳过";
  const notice = retry ? retryNotice(source.job) : "将保留请求记录，导出时标为已跳过。";
  if (
    !(await confirmChange({
      title: verb + " 1 条请求",
      job: source.job,
      config,
      scope: "样本 ID · " + item.query_id,
      fromBatch: retry && item.configBody.execution === "batch",
      note: notice,
      action: verb,
    }))
  )
    return;
  if (!dialog.open || item !== state.current) return;
  await post("/api/items/" + item.id, {
    action,
    patch,
    jobId: item.job,
    expectedState: item.state,
    ...expectedScope(source.job, 1),
  });
  if (item === state.current) dialog.close();
  source.onApplied?.();
  toast(retry ? "已重新排队" : "已跳过");
  refresh();
}

// The overview can open both editors without changing the active job route.
let configSource;
export function openConfigModal({
  title,
  scopeText,
  config,
  scope,
  job = state.summary,
  count,
  batches,
  onApplied,
}) {
  if ($("config-modal").open || !job) return;
  if (scope.ids && !batches) {
    const ids = new Set(scope.ids);
    const selected = state.rows.filter((row) => ids.has(row.id));
    if (selected.length !== scope.ids.length) throw Error("操作范围已变化，请重新选择。");
    const names = new Set(selected.map((row) => row.batch));
    batches = job.batches.filter((b) => names.has(b.batch));
  }
  const matching = ({ counts: c }) =>
    scope.state ? c[scope.state] || 0 : (c.queued || 0) + (c.held || 0) + (c.waiting || 0);
  const targets = scope.ids
    ? batches
    : job.batches.filter((b) => (!scope.batch || b.batch === scope.batch) && matching(b));
  if (!targets?.length) throw Error("没有可修改的请求");
  if (targets.some((b) => !sameModel(b.config, config)))
    throw Error("所选请求包含多个平台或模型，请按配置分别修改。");
  const actual = scope.ids?.length ?? targets.reduce((n, b) => n + matching(b), 0);
  if (!actual || (count != null && count !== actual)) throw Error("操作范围已变化，请重新选择。");
  count = actual;
  const queued = scope.state || scope.ids ? 0 : targets.reduce((n, b) => n + (b.counts.queued || 0), 0);
  const fromBatch = targets.some((b) => b.config.execution === "batch");
  configSource = { job, count, scope, scopeText, onApplied, queued, fromBatch };
  $("cfg-modal-title").textContent = title;
  $("cfg-scope-banner").textContent = $("cfg-scope-banner").title = scopeText;
  batchEditor.load(config, { editable: true, restriction: modelRestriction(job, count) });
  $("cfg-retry").checked = queued !== count;
  $("cfg-retry").closest(".retry-control").hidden = queued === count;
  $("cfg-retry-label").textContent =
    job.state === "paused" ? "重新排队，保持暂停" : "重新排队并重试，可能再次计费";
  $("cfg-submit").replaceChildren(icon("check"), "保存配置");
  $("config-modal").querySelector(".modal-body").scrollTop = 0;
  $("config-modal").showModal();
}
$("config-modal").addEventListener("close", () => {
  if (!$("config-modal").open) configSource = null;
});

$("cfg-submit").onclick = guard(async () => {
  const source = configSource;
  const { job, scope, scopeText, count, onApplied, queued } = source;
  const config = batchEditor.read();
  const retry = $("cfg-retry").checked;
  const notice = retry
    ? retryNotice(job)
    : queued
      ? job.state === "paused"
        ? "任务保持暂停，恢复后将使用新配置。"
        : `${fmtN(queued)} 条已排队请求将使用新配置，可能产生费用。`
      : "仅更新配置，保留当前请求状态。";
  const verb = retry ? (job.state === "paused" ? "保存并排队" : "保存并重试") : "保存配置";
  if (
    !(await confirmChange({
      title: `修改 ${fmtN(count)} 条请求的配置`,
      job,
      config,
      scope: scopeText,
      fromBatch: source.fromBatch,
      note: notice,
      action: verb,
    }))
  )
    return;
  if (!$("config-modal").open || source !== configSource) return;
  const result = await post(path(job.id) + "/batch-ops", {
    action: "patch_config",
    config,
    retry,
    ...scope,
    ...expectedScope(job, count),
  });
  if (source === configSource) $("config-modal").close();
  if (job.id === state.jobId) state.chosen.clear();
  onApplied?.();
  toast(`已更新 ${fmtN(result.count)} 条请求配置`);
  refresh();
});
