import {
  $,
  h,
  icon,
  sheet,
  button,
  api,
  post,
  path,
  money,
  fmtN,
  confirmAction,
  guard,
  refresh,
  toast,
} from "./ui.js";
import { amount, editBudget, overviewAmounts, spendBar } from "./billing.js";
import { family, providerName } from "./families.js";

// A child projection already includes its sample. Deleted models still consume
// the shared allowance. Never present a partial projection as a total.
function forecast(jobs, budget) {
  const totals = Object.create(null);
  if (budget) totals[budget.currency] = budget.removedSpent || 0;
  for (const job of jobs) {
    const currency = job.budgetCurrency || job.currency;
    if (!currency || job.projected == null || (budget && currency !== budget.currency)) return null;
    totals[currency] = (totals[currency] || 0) + job.projected;
  }
  return budget?.unknown ? null : totals;
}

function taskSpend(jobs) {
  const b = jobs[0].taskBudget;
  if (b) {
    if (b.unknown && !b.spent) return "费用未知";
    return (b.estimated ? "≈ " : "") + amount(b, b.spent);
  }
  const { amounts, estimates } = overviewAmounts(jobs);
  if (!Object.keys(amounts).length && jobs.some((j) => j.unknown)) return "费用未知";
  return (Object.keys(estimates).length ? "≈ " : "") + money(amounts);
}

export function taskBill(jobs) {
  if (!jobs.length) return h("div", { class: "metric" });
  const b = jobs[0].taskBudget;
  const unknown = b?.unknown ?? jobs.reduce((n, j) => n + j.unknown, 0);
  const spent = taskSpend(jobs);
  const total = forecast(jobs, b);
  const projected = b ? total?.[b.currency] : null;
  const over = b && projected != null && projected > b.limit * (1 + 1e-11);
  const detail = b?.exceeded
    ? "已达上限"
    : unknown
      ? fmtN(unknown) + " 次费用未知"
      : over
        ? "预计超出 " + amount(b, projected - b.limit)
        : total
          ? "全量预计 " + money(total)
          : "全量费用待估";
  const open = () => editTaskBudget(jobs[0].taskId);
  return h(
    "div",
    {
      class: "metric inspectable task-bill",
      title: [spent, b && "共享上限 " + amount(b, b.limit), detail].filter(Boolean).join(" · "),
      onclick: guard((e) => {
        if (!e.target.closest("button")) return open();
      }),
    },
    h("div", { class: "metric-title" }, button(b ? "共享预算" : "设置共享预算", open, "link", "settings")),
    h("div", { class: "figure" }, h("span", { class: "ellipsis" }, spent)),
    b && h("small", {}, "上限 " + amount(b, b.limit)),
    h("small", { class: b?.blocked ? "bad" : over || unknown ? "cool" : "" }, detail),
    b && spendBar({ ...b, projected }),
  );
}

function costRow(j, open) {
  const label = providerName(j.provider) + (j.limit != null ? " · 上限 " + amount(j, j.limit) : "");
  const cost = j.unknown && !j.spent ? "待核算" : (j.estimated ? "≈ " : "") + amount(j, j.spent);
  return h(
    "button",
    {
      type: "button",
      class: "shared-model",
      title: j.model + " · " + label + " · 调整单价与模型预算",
      onclick: guard(() => open(j.id)),
    },
    family(j.model, j.provider) || icon("model"),
    h("span", {}, h("b", { class: "ellipsis" }, j.model), h("small", { class: "ellipsis" }, label)),
    h(
      "span",
      { class: "num" },
      cost,
      j.unknown
        ? h("small", { class: "cool" }, fmtN(j.unknown) + " 次费用未知")
        : h("small", {}, j.projected == null ? "费用待估" : "预计 " + amount(j, j.projected)),
    ),
    icon("right"),
  );
}

export async function editTaskBudget(id) {
  const url = "/api/tasks/" + encodeURIComponent(id) + "/budget";
  const route = location.hash;
  let data = await api(url);
  if (location.hash !== route || document.querySelector("dialog[open]")) return;
  const dialog = $("sheet");
  const currency = h("input", {
    class: "input",
    required: true,
    maxLength: 3,
    pattern: "[a-zA-Z]{3}",
    autocomplete: "off",
  });
  const limit = h("input", {
    class: "input",
    type: "number",
    min: 0,
    step: "any",
    required: true,
    placeholder: "输入金额",
    value: data.budget?.limit ?? "",
  });
  const ledger = h("div", { class: "ledger" });
  const bar = h("div", { class: "forecast" });
  const message = h("small", { class: "shared-hint", role: "status" });
  const models = h("div", { class: "shared-models" });
  const remove = button(
    "移除上限",
    async () => {
      if (
        await confirmAction(
          "移除共享上限？",
          "各模型保留独立上限。未设上限的模型可继续产生费用，已暂停的模型需要手动恢复。",
          "移除上限",
          { danger: true },
        )
      )
        await save(null);
    },
    "link bad",
  );
  const submit = h("button", { type: "submit", class: "btn primary" }, "保存预算");
  const taskLink = "#task/" + encodeURIComponent(id);
  const form = h(
    "form",
    {
      class: "shared-form",
      onsubmit: (e) => {
        e.preventDefault();
        if (!(limit.valueAsNumber > 0)) {
          limit.focus();
          return toast("请输入大于 0 的共享上限", "error");
        }
        guard(save)(limit.valueAsNumber);
      },
    },
    h(
      "div",
      { class: "shared-title" },
      icon("layers"),
      h("b", { class: "ellipsis", title: data.name }, data.name),
      route !== taskLink && h("a", { href: taskLink, class: "link" }, "查看任务", icon("right")),
    ),
    ledger,
    h("div", { class: "fields" }, h("label", {}, "币种", currency), h("label", {}, "共享上限", limit)),
    h("div", { class: "shared-preview" }, bar, message),
    models,
    h(
      "div",
      { class: "row shared-actions" },
      remove,
      h("small", {}, "在途请求和已提交的分片仍可能计费。"),
      submit,
    ),
  );
  const visible = () => dialog.open && dialog.contains(form);
  async function save(value) {
    if (!visible() || remove.disabled || submit.disabled) return;
    submit.disabled = remove.disabled = true;
    try {
      const b = await post(url, { currency: currency.value.toUpperCase(), limit: value });
      if (visible()) {
        dialog.close();
        const note = value == null ? "已移除共享上限" : "已保存共享预算";
        toast(b?.blocked || note + (data.budget?.blocked ? "，请手动恢复运行" : ""));
      }
      refresh();
    } finally {
      submit.disabled = remove.disabled = false;
    }
  }
  async function editModel(job) {
    const summary = await api(path(job));
    if (!visible() || $("economics").open) return;
    editBudget(summary);
    $("economics").addEventListener(
      "close",
      guard(async () => {
        if (!visible()) return;
        const latest = await api(url);
        if (!visible()) return;
        // Keep the draft while the researcher looks up or fixes a price.
        data = latest;
        render();
      }),
      { once: true },
    );
  }
  function render() {
    const { jobs, budget: b, removed = [] } = data;
    const locked = new Set(jobs.filter((j) => j.configured).map((j) => j.currency));
    const currencies = new Set(jobs.map((j) => j.currency));
    // Re-enabling a limit must preview the same retained charges as saving it.
    for (const row of removed) {
      locked.add(row.currency);
      currencies.add(row.currency);
    }
    currency.readOnly = !!b || locked.size === 1;
    currency.value =
      b?.currency ||
      (locked.size === 1 && [...locked][0]) ||
      currency.value ||
      (currencies.size === 1 ? jobs[0].currency : "USD");
    remove.hidden = !b;
    const removedSpent = b?.removedSpent ?? removed[0]?.spent ?? 0;
    const removedUnknown = b?.removedUnknown ?? removed[0]?.unknown ?? 0;
    const spent = b?.spent ?? jobs.reduce((n, j) => n + j.spent, removedSpent);
    const unknown = b?.unknown ?? jobs.reduce((n, j) => n + j.unknown, removedUnknown);
    const total = forecast(
      jobs,
      b || (removed[0] && { currency: removed[0].currency, removedSpent, unknown }),
    );
    function preview() {
      const code = currency.value.toUpperCase();
      const cap = limit.valueAsNumber;
      const same = !!b || (currencies.size === 1 && currencies.has(code));
      const projected = same ? total?.[code] : null;
      const price = (n) => money({ [code]: n });
      const reached = same && cap > 0 && spent >= cap * (1 - 1e-11);
      const over = cap > 0 && projected != null && projected > cap * (1 + 1e-11);
      const stat = (label, value, tone = "") => h("span", {}, label, h("strong", { class: tone }, value));
      ledger.replaceChildren(
        stat("已核算", same && (spent || !unknown) ? price(spent) : "—"),
        stat("全量预计", projected != null ? price(projected) : "—", over ? "cool" : ""),
        stat(
          "剩余额度",
          cap > 0 && same && !unknown ? price(Math.max(0, cap - spent)) : "—",
          reached ? "bad" : "",
        ),
      );
      bar.style.visibility = same && cap > 0 ? "visible" : "hidden";
      if (same && cap > 0)
        bar.replaceChildren(spendBar({ currency: code, spent, limit: cap, exceeded: reached, projected }));
      const reasons = [
        removed.length > 1
          ? "已删除模型的账单涉及多个币种，无法设置共享预算"
          : locked.size > 1 && "请先统一各模型的预算币种" + (removed[0] ? "为 " + removed[0].currency : ""),
        !same && locked.size <= 1 && "不自动换汇，异币种账单需要补充同币种单价",
        unknown > 0 && fmtN(unknown) + " 次费用未知，将暂停新请求",
        removedUnknown > 0 && "含已删除模型，无法补算",
        reached ? "已达上限" : over && "全量预计超出 " + price(projected - cap) + "，超支前暂停",
        removedSpent > 0 && same && "含已删除模型费用 " + price(removedSpent),
        b?.blocked && "调整后需手动恢复运行",
      ];
      const hint = reasons.filter(Boolean).join(" · ");
      message.classList.toggle("cool", !!hint);
      message.textContent = hint || "达到上限、预计超支或费用未知时暂停新请求。";
      submit.disabled = remove.disabled || locked.size > 1;
    }
    currency.oninput = limit.oninput = preview;
    preview();
    models.replaceChildren(...jobs.map((j) => costRow(j, editModel)));
  }
  render();
  sheet("共享预算", form);
  limit.focus({ preventScroll: true });
  limit.select();
}
