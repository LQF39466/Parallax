import { forecastFor, jobCost, spending } from "./spending.js";
export { jobCost };
import { family } from "./families.js";
import { fetchModels, priceOf, ratesLabel } from "./catalog.js";
import {
  $,
  h,
  money,
  fmtN,
  api,
  icon,
  post,
  path,
  state,
  refresh,
  toast,
  guard,
  confirmAction,
} from "./ui.js";

export const amount = (budget, n) => money({ [budget.currency]: n });
export function coverage(j) {
  const n = j.concludedAttempts;
  if (!n) return "暂无账单";
  return j.billedAttempts ? `账单覆盖 ${fmtN(j.billedAttempts)} / ${fmtN(n)} 次` : "平台未返回金额";
}

export function overviewAmounts(jobs) {
  const amounts = Object.create(null);
  const estimates = Object.create(null);
  for (const j of jobs) {
    for (const [currency, value] of Object.entries(jobCost(j)))
      amounts[currency] = (amounts[currency] || 0) + value;
    if (j.estimated) estimates[j.budgetCurrency] = (estimates[j.budgetCurrency] || 0) + j.estimated;
  }
  return { amounts, estimates };
}

// The solid portion is observed spend. The lighter portion estimates the
// remaining work. A cap is a dispatch threshold, not a reservation.
export function spendBar(b) {
  const fraction = (value) => Math.min(100, (value / b.limit) * 100);
  const over = b.projected != null && b.projected > b.limit;
  const color = b.exceeded ? "bad" : over ? "wait" : "run";
  return h(
    "div",
    {
      class: "spend-bar",
      style: "--tone:var(--" + color + ")",
      title: [b.projected != null && "预计 " + amount(b, b.projected), "上限 " + amount(b, b.limit)]
        .filter(Boolean)
        .join(" · "),
    },
    b.projected != null && h("span", { style: `width:${fraction(b.projected)}%` }),
    h("i", { style: `width:${fraction(b.spent)}%` }),
  );
}

const key = ({ provider, model, execution = "online" }) => JSON.stringify([provider, model, execution]);
const kinds = { input: "普通输入", cacheRead: "缓存命中", cacheWrite: "缓存写入", output: "输出" };
const color = {
  input: "var(--run)",
  cacheRead: "var(--data-hit)",
  cacheWrite: "var(--data-write)",
  output: "var(--data-secondary)",
};
const dialog = $("economics");
const content = $("cost-content");
const cost = (currency, n) => money({ [currency]: n }, 8);
const field = (name, value) => h("span", {}, name, h("strong", {}, value));
const format = (n) => (n == null ? "—" : fmtN(n));

function show(title, ...children) {
  $("cost-title").textContent = title;
  content.replaceChildren(...children);
  dialog.showModal();
}
function stack(parts, metric) {
  const sum = parts.reduce((n, p) => n + (p[metric] || 0), 0);
  return h(
    "div",
    { class: "usage-bar", "aria-hidden": true },
    parts.map((p) =>
      p[metric] > 0
        ? h("i", { style: `background-color:${color[p.kind]};width:${(100 * p[metric]) / sum}%` })
        : null,
    ),
  );
}

function summary(j, group) {
  const read = j.cacheReadTokens,
    write = j.cacheWriteTokens;
  const ordinary = Math.max(0, j.inputTokens - (read || 0) - (write || 0));
  const parts = group
    ? group.items.map(({ kind, allTokens: n }) => ({ kind, n }))
    : [ordinary, read, write, j.outputTokens].map((n, i) => ({ kind: Object.keys(kinds)[i], n }));
  const total = parts.some((p) => p.n != null) ? parts.reduce((s, p) => s + (p.n || 0), 0) : null;
  const inputs = parts.filter((p) => p.kind !== "output").reduce((s, p) => s + (p.n || 0), 0);
  const hits = parts.find((p) => p.kind === "cacheRead")?.n;
  const hitRate =
    inputs > 0 && hits != null
      ? (hits / inputs).toLocaleString("zh-CN", { style: "percent", maximumFractionDigits: 1 })
      : null;
  return h(
    "section",
    { class: "usage-total" },
    h(
      "div",
      { class: "usage-head" },
      h("h3", {}, group ? "模型 Token 构成" : "Token 构成"),
      h(
        "div",
        {},
        hitRate && h("small", { title: "已报缓存命中 Token / 全部输入 Token" }, "输入命中 " + hitRate),
        h("b", {}, format(total)),
      ),
    ),
    stack(parts, "n"),
    h(
      "div",
      { class: "usage-parts" },
      parts.map(({ kind, n }) =>
        h("div", {}, h("small", {}, swatch(kind), kinds[kind]), h("b", {}, format(n))),
      ),
    ),
  );
}
const swatch = (kind) => h("i", { class: "swatch", style: "--color:" + color[kind] });
function overview(j, jobs, { title, authorized = false } = {}) {
  const { amounts, estimates } = overviewAmounts(jobs);
  const forecasts = [...spending(jobs, authorized).values()].map((b) => {
    const format = (n) => money({ [b.code]: n }, 6);
    return h(
      "div",
      { class: "formula-row" },
      h("b", {}, b.code === "unknown" ? "—" : b.code),
      h("span", {}, b.known ? format(b.receipts + b.estimates) : "—", h("small", {}, "已核算")),
      "+",
      h("span", {}, b.missing ? "—" : format(b.future), h("small", {}, "预计新增")),
      "=",
      h(
        "span",
        {},
        b.missing ? "待估算" : format(b.future + b.receipts + b.estimates),
        h("small", {}, b.missing ? b.missing + " 个 Job 缺数据" : "预计总额"),
      ),
    );
  });
  const list = h("div", { class: "cost-jobs" });
  for (const job of jobs) {
    const forecast = forecastFor(job, authorized);
    list.append(
      h(
        "a",
        { href: "#job/" + encodeURIComponent(job.id), onclick: () => dialog.close() },
        family(job.models[0]) || icon("model"),
        h(
          "div",
          {},
          h("b", { class: "ellipsis" }, [job.taskName, job.name].filter(Boolean).join(" · ")),
          h("small", {}, `输入 ${fmtN(job.inputTokens)} · 输出 ${fmtN(job.outputTokens)}`),
        ),
        h(
          "span",
          { class: "num" },
          (job.estimated ? "≈ " : "") + money(jobCost(job)),
          job.unknown
            ? h("small", { class: "cool" }, "费用未核全")
            : forecast.count
              ? h(
                  "small",
                  {},
                  forecast.total == null
                    ? "暂无预测"
                    : "预计 " + money({ [job.budgetCurrency]: forecast.total }),
                )
              : null,
        ),
        icon("right"),
      ),
    );
  }
  show(
    title || "用量与费用",
    h(
      "div",
      { class: "cost-scroll" },
      h(
        "div",
        { class: "ledger" },
        field("已核算费用", money(amounts)),
        field("本地估价", money(estimates)),
        field("平台账单", money(j.cost)),
      ),
      forecasts.length
        ? h(
            "div",
            { class: "formula" },
            forecasts,
            h(
              "small",
              {},
              authorized
                ? "当前授权含在途请求和已获准运行的队列。暂停后未派发的请求不计入预计新增。"
                : "全量预测按模型与执行方式的均价计算，含暂停和待确认请求。异常重试另计。",
            ),
          )
        : null,
      summary(j),
      list,
    ),
  );
}

function number(value, placeholder, label) {
  return h("input", {
    class: "input",
    type: "number",
    min: "0",
    step: "any",
    "aria-label": label,
    value: value ?? "",
    placeholder,
  });
}
function ratesEditor(b, groups, shared) {
  const pinned = new Map((b.priceSources ?? []).map((r) => [key(r), r]));
  const currency = h("input", {
    class: "input",
    value: b.currency,
    readOnly: !!shared || !!pinned.size,
    title: shared ? "与共享预算币种一致" : pinned.size ? "与平台单价币种一致" : "",
    required: true,
    maxLength: 3,
    pattern: "[a-zA-Z]{3}",
  });
  const label = shared ? "模型上限" : "预算上限";
  const limit = number(b.limit, shared ? "仅使用共享上限" : "不限", label);
  const forecast = h("div", { class: "forecast" });
  function preview() {
    const cap = limit.valueAsNumber;
    forecast.hidden =
      !(cap > 0) || currency.value.toUpperCase() !== b.currency || (!b.spent && b.unknown > 0);
    if (forecast.hidden) return;
    const balance = cap - b.spent;
    const warning =
      balance <= 0
        ? "已达到上限"
        : b.projected != null && b.projected > cap
          ? "预计超出 " + amount(b, b.projected - cap)
          : "";
    forecast.replaceChildren(
      h(
        "div",
        {},
        h("small", {}, "已核算 " + amount(b, b.spent)),
        h("small", { class: warning ? "cool" : "" }, warning || "剩余 " + amount(b, balance)),
      ),
      spendBar({ ...b, limit: cap, exceeded: balance <= 0 }),
    );
  }
  limit.oninput = currency.oninput = preview;
  preview();
  const prices = new Map(b.prices.map((r) => [key(r), r]));
  const entries = new Map(
    [...groups, ...b.prices].map(({ provider, model, execution = "online" }) => [
      key({ provider, model, execution }),
      { provider, model, execution },
    ]),
  );
  const rows = new Map();
  // Only create the controls for the model being edited. Keep the input nodes
  // for unsaved edits when switching between models.
  function fields(group) {
    const id = key(group);
    if (rows.has(id)) return rows.get(id);
    const inputs = {};
    const node = h(
      "div",
      { class: "price-fields" },
      ...Object.entries(kinds).map(([kind, name]) => {
        const fieldName = kind === "input" ? "输入" : name;
        const input = number(
          prices.get(id)?.[kind],
          kind.startsWith("cache") ? "同输入价" : "未设置",
          group.model + " " + fieldName + "单价",
        );
        inputs[kind] = input;
        if (pinned.get(id)?.fields.includes(kind)) {
          input.readOnly = true;
          input.title = "平台接口单价";
        }
        return h("label", {}, fieldName, input);
      }),
    );
    const row = { inputs, node };
    rows.set(id, row);
    return row;
  }
  function read() {
    const result = [];
    for (const [id, identity] of entries) {
      if (!rows.has(id)) {
        if (prices.has(id)) result.push(prices.get(id));
        continue;
      }
      const { inputs } = rows.get(id);
      const values = Object.values(inputs);
      if (values.some((i) => !i.validity.valid)) throw Error(identity.model + " 单价须为非负数");
      if (values.every((i) => i.value === "")) continue;
      if (!inputs.input.value || !inputs.output.value)
        throw Error(identity.model + " 请同时填写输入和输出单价");
      const row = { ...identity };
      for (const [name, input] of Object.entries(inputs))
        if (input.value !== "") row[name] = input.valueAsNumber;
      result.push(row);
    }
    if (!currency.validity.valid) throw Error("币种须为三位英文字母");
    if (!limit.validity.valid || (limit.value !== "" && !(limit.valueAsNumber > 0)))
      throw Error("预算上限须为正数");
    return {
      currency: currency.value.toUpperCase(),
      limit: limit.value ? limit.valueAsNumber : null,
      prices: result,
    };
  }
  const settings = h(
    "div",
    { class: "fields" },
    h("label", {}, "币种", currency),
    h("label", {}, label, limit),
  );
  return { currency, settings, forecast, fields, read };
}

function renderCalculation(group, price, currency, local) {
  if (!price) return h("small", {}, "尚未设置单价。查询价格或在「价格与预算」中填写。");
  const parts = group.items.map((item) => {
    const rate = price?.[item.kind] ?? price?.input ?? null;
    const n = local ? item.tokens : item.allTokens;
    return { ...item, rate, n, value: rate != null && n != null ? (n * rate) / 1e6 : null };
  });
  const calculated = parts.some((p) => p.value != null)
    ? parts.reduce((s, p) => s + (p.value || 0), 0)
    : null;
  const basis = parts.reduce((s, p) => s + (p.n || 0), 0);
  const cache = parts.filter((p) => p.kind === "cacheRead" || p.kind === "cacheWrite");
  const savings = cache.reduce((n, p) => n + ((p.n || 0) * (price.input - p.rate)) / 1e6, 0);
  const fallback = cache.filter((p) => p.n > 0 && price[p.kind] == null).map((p) => kinds[p.kind]);
  return h(
    "section",
    { class: "calculation" },
    h(
      "div",
      { class: "usage-head" },
      h("h3", {}, local ? "本地估价明细" : "按单价测算"),
      h("strong", {}, cost(currency, calculated)),
    ),
    calculated > 0 && stack(parts, "value"),
    h(
      "div",
      { class: "calc-row calc-head" },
      ["类别", "Token", "单价 / 百万", "金额"].map((t) => h("span", {}, t)),
    ),
    parts.map(({ kind, n, rate, value }) =>
      h(
        "div",
        { class: "calc-row" },
        h("span", {}, swatch(kind), kinds[kind]),
        h("span", {}, format(n)),
        h("span", {}, cost(currency, rate)),
        h("b", {}, cost(currency, value)),
      ),
    ),
    !!savings &&
      h(
        "div",
        { class: "cache-impact" },
        h("span", {}, "与全部按普通输入价相比"),
        h(
          "b",
          { class: savings > 0 ? "saving" : "cool" },
          (savings > 0 ? "节省 " : "增加 ") + cost(currency, Math.abs(savings)),
        ),
      ),
    h(
      "small",
      {},
      !basis
        ? "暂无可核算用量。"
        : local
          ? "仅含需本地估价的请求。平台账单按原金额计入。"
          : "按已报用量测算，平台账单优先。",
      fallback.length > 0 && fallback.join("、") + "按输入价计算。",
    ),
  );
}
export function editBudget(job, config) {
  openCost(job?.budget ? job : state.summary, true, config);
}
export function inspectUsage(j, jobs, config) {
  if (jobs) overview(j, jobs, config);
  else openCost(j, false, config);
}

function openCost(j, editing, config) {
  const b = j.budget;
  const groups = b.breakdown.slice();
  const known = new Set(groups.map(key));
  for (const p of b.prices)
    if (!known.has(key(p)))
      groups.push({
        ...p,
        items: Object.keys(kinds).map((kind) => ({ kind })),
        samples: 0,
        reported: 0,
        estimated: 0,
      });
  if (!groups.length) return;
  const editor = ratesEditor(b, groups, j.taskBudget);
  const modes = h(
    "div",
    { class: "segmented", role: "group", "aria-label": "费用视图" },
    h("button", { onclick: () => switchMode(false) }, "用量明细"),
    h("button", { onclick: () => switchMode(true) }, "价格与预算"),
  );
  const picker = h(
    "select",
    {
      class: "input",
      "aria-label": "计价模型",
      hidden: groups.length < 2,
      onchange: () => {
        local = false;
        render();
      },
    },
    groups.map((g, i) =>
      h(
        "option",
        { value: String(i) },
        g.model + " · " + g.provider + (g.execution === "batch" ? " · Batch" : " · 实时"),
      ),
    ),
  );
  if (config)
    picker.selectedIndex = Math.max(
      0,
      groups.findIndex((g) => key(g) === key(config)),
    );
  const scroll = h("div", { class: "cost-scroll" });
  const footer = h("footer", { class: "modal-foot" });
  const save = h(
    "button",
    {
      class: "btn primary",
      onclick: guard(async () => {
        const budget = editor.read();
        if (
          b.limit != null &&
          budget.limit == null &&
          !(await confirmAction(
            "移除模型上限？",
            j.taskBudget
              ? "仍受共享上限 " + amount(j.taskBudget, j.taskBudget.limit) + " 约束。"
              : "移除后，此模型不再因预计超支或费用未知而暂停。",
            "移除上限",
            { danger: true },
          ))
        )
          return;
        save.disabled = true;
        try {
          await post(path(j.id) + "/budget", budget);
          if (content.contains(save)) {
            dialog.close();
            toast("已保存预算");
          }
          refresh();
        } finally {
          save.disabled = false;
        }
      }),
    },
    "保存预算",
  );
  const note = h(
    "small",
    {},
    j.taskBudget
      ? "共享上限 " + amount(j.taskBudget, j.taskBudget.limit) + "。预计超支时暂停。"
      : "设置上限后，预计超支或无法核算时暂停。在途请求仍会结算。",
  );
  const panel = h(
    "div",
    { class: "cost-panel" },
    h("div", { class: "cost-nav" }, modes, picker),
    scroll,
    footer,
  );
  let local = false,
    providers,
    request,
    updateActions;
  const drafts = new Map();
  function switchMode(next) {
    if (editing === next) return;
    editing = next;
    render();
    scroll.classList.remove("transition-in");
    requestAnimationFrame(() => scroll.classList.add("transition-in"));
  }
  function render() {
    request?.abort();
    const group = groups[Number(picker.value)];
    const id = key(group);
    const rate = b.prices.find((r) => key(r) === id);
    const source = b.priceSources?.find((r) => key(r) === id);

    [...modes.children].forEach((el, i) => el.setAttribute("aria-pressed", String(editing === !!i)));
    const actions = h("div", { class: "row" });
    const result = h("div", { class: "price-lookup", role: "status" });
    const calc = h("div", {});
    const basis = h(
      "div",
      { class: "segmented", role: "group", "aria-label": "计价范围" },
      h(
        "button",
        {
          onclick: () => {
            local = false;
            recalc();
          },
        },
        "全部用量",
      ),
      h(
        "button",
        {
          onclick: () => {
            local = true;
            recalc();
          },
        },
        "本地估价",
      ),
    );
    function recalc() {
      const draft = drafts.get(id);
      const price = draft?.price || rate;
      const unit = draft?.price.currency || b.currency;
      basis.hidden = editing || !!draft || !(group.estimated > 0 && group.reported > 0);
      const onlyLocal = !basis.hidden && local;
      [...basis.children].forEach((el, i) => el.setAttribute("aria-pressed", String(onlyLocal === !!i)));
      calc.replaceChildren(renderCalculation(group, price, unit, onlyLocal));
      if (draft) {
        result.replaceChildren(
          h(
            "div",
            {},
            h("small", {}, draft.label + " · " + unit + " / 百万 Token"),
            h("b", {}, ratesLabel(price)),
          ),
          h(
            "button",
            {
              class: "btn sm",
              onclick: () => {
                if (editor.currency.value.toUpperCase() !== unit) {
                  if (j.taskBudget) {
                    toast("参考币种与共享预算不同，请按 " + j.taskBudget.currency + " 填写单价", "error");
                    return;
                  }
                  toast("请先将预算币种改为 " + unit + "，并核对其他单价", "error");
                  if (!editing) switchMode(true);
                  return;
                }
                const { inputs } = editor.fields(group);
                for (const [k, input] of Object.entries(inputs)) input.value = price[k] ?? "";
                drafts.delete(id);
                editing = true;
                render();
                toast("已填入单价，保存后生效");
              },
            },
            "填入单价",
          ),
        );
      }
    }
    async function lookup(source, button, automatic = false) {
      request?.abort();
      request = new AbortController();
      const { signal } = request;
      button.disabled = true;
      drafts.delete(id);
      recalc();
      result.replaceChildren(h("small", {}, "正在查询单价…"));
      try {
        const protocol = j.batches.find((r) => key(r.config) === id)?.config.protocol;
        const models = await fetchModels(group.provider, source, protocol, signal, !automatic);
        if (signal.aborted) return;
        const model = models.find((m) => m.id === group.model);
        const price = priceOf(model, group.execution);
        if (!price) {
          result.replaceChildren(
            h(
              "small",
              { class: "cool" },
              model?.note ||
                (!model
                  ? "未找到完全匹配的模型"
                  : group.execution === "batch"
                    ? "未提供 Batch 单价"
                    : "未提供可用单价"),
            ),
          );
          return;
        }
        drafts.set(id, {
          price,
          label: source === "reference" ? "models.dev 参考价" : "平台单价",
        });
        recalc();
      } catch (e) {
        if (!signal.aborted) result.replaceChildren(h("small", { class: "bad" }, e.message));
      } finally {
        button.disabled = false;
      }
    }
    function renderActions() {
      const p = providers?.find((p) => p.id === group.provider);
      if (!p) return;
      if (source) {
        actions.replaceChildren(
          h(
            "small",
            {
              class: "rate-origin",
              title: source.updatedAt ? new Date(source.updatedAt).toLocaleString() : "平台接口",
            },
            "平台接口单价",
          ),
        );
        return;
      }
      const query = (name, source) => {
        const control = h(
          "button",
          { class: "link", onclick: (e) => lookup(source, e.currentTarget) },
          icon("search"),
          name,
        );
        if (source === "provider" && !rate && !editing && !drafts.has(id) && p.cachedPriceSource === source)
          lookup(source, control, true);
        return control;
      };
      actions.replaceChildren();
      if (p.models && p.pricing) actions.append(query("查询平台价", "provider"));
      if (p.reference) actions.append(query("查询参考价", "reference"));
    }
    renderActions();
    const headline = h(
      "div",
      { class: "usage-head model-head" },
      h(
        "div",
        {},
        family(group.model, group.provider),
        h(
          "div",
          {},
          h("b", {}, group.model),
          h("small", {}, group.provider + " · " + (group.execution === "batch" ? "原生 Batch" : "实时")),
        ),
      ),
      actions,
    );
    const amounts = h(
      "div",
      { class: "ledger" },
      field("平台费用", money(j.cost)),
      field("本地估价", b.prices.length ? amount(b, b.estimated) : "—"),
      field("预计总额", amount(b, b.projected)),
    );
    const unresolved =
      b.unknown > 0 ? h("small", { class: "cool" }, `${fmtN(b.unknown)} 次费用未核算`) : null;
    const breakdown =
      groups.length > 1
        ? h(
            "small",
            {},
            `本模型 · 平台 ${amount(b, group.reported)} · 估价 ${amount(b, group.estimated)} · ${fmtN(group.samples)} 次`,
          )
        : null;
    scroll.replaceChildren(
      amounts,
      unresolved || "",
      ...(editing
        ? [
            editor.settings,
            editor.forecast,
            headline,
            result,
            h("small", {}, "单价 / 百万 Token"),
            editor.fields(group).node,
            h(
              "small",
              {},
              source
                ? "平台单价已锁定。未提供的缓存单价可补填，留空按输入价计算。"
                : "保存后重算历史估价。缓存单价留空按输入价计算。",
            ),
          ]
        : [summary(j, groups.length > 1 ? group : null), headline, breakdown, result, basis, calc]
      ).filter(Boolean),
    );
    footer.hidden = !editing;
    footer.replaceChildren(note, save);
    scroll.scrollTop = 0;
    recalc();
    updateActions = renderActions;
  }
  show("用量与费用", panel);
  render();
  dialog.addEventListener("close", () => request?.abort(), { once: true });
  api("/api/providers")
    .then((list) => {
      providers = list;
      if (content.contains(panel)) {
        updateActions();
      }
    })
    .catch(() => {});
}
