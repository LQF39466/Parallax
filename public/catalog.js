import { $, h, icon, api, copyText, fmtN, money } from "./ui.js";
import { family } from "./families.js";

const catalog = $("catalog");
const columns = [
  ["input", "输入"],
  ["output", "输出"],
  ["cacheRead", "缓存命中"],
  ["cacheWrite", "缓存写入"],
];
export const priceOf = (model, execution) => (execution === "batch" ? model?.batchPrices : model?.prices);
export function ratesLabel(price) {
  return columns
    .filter(([key]) => price?.[key] != null)
    .map(([key, name]) => name + " " + money({ [price.currency]: price[key] }, 8))
    .join(" · ");
}

// The service selects and caches provider endpoints. Reference requests carry no job data.
export async function fetchModels(provider, source, protocol, signal, retry = true) {
  const query = new URLSearchParams({ source });
  if (retry) query.set("retry", "1");
  if (protocol) query.set("protocol", protocol);
  return api(`/api/providers/${encodeURIComponent(provider)}/models?${query}`, { signal });
}

export function chooseModel(config) {
  return browse(config);
}
export function mountCatalog(container, options) {
  return browse(null, container, options);
}
function browse(config, root = $("catalog-content"), options = {}) {
  if (config && catalog.open) return Promise.resolve(null);
  if (config) $("catalog-title").textContent = "选择模型";
  let resolve,
    controller,
    current,
    models = [],
    source = "provider",
    execution = config?.execution || "online",
    page = 0;
  const promise = new Promise((done) => (resolve = done));

  const providers = h("div", { class: "provider-list" });
  const picker = h("select", { class: "input", "aria-label": "平台" });
  const search = h("input", { type: "search", placeholder: "搜索模型", "aria-label": "搜索模型", value: "" });
  const sourceButtons = h(
    "div",
    { class: "segmented", role: "group", "aria-label": "数据来源" },
    ["provider", "reference"].map((id, i) =>
      h(
        "button",
        {
          onclick: () => {
            if (source !== id) {
              source = id;
              load();
            }
          },
        },
        i ? "参考价" : "平台接口",
      ),
    ),
  );
  const methods = h(
    "div",
    { class: "segmented", role: "group", "aria-label": "执行方式" },
    ["online", "batch"].map((id, i) =>
      h(
        "button",
        {
          onclick: () => {
            execution = id;
            render();
          },
        },
        i ? "Batch" : "实时",
      ),
    ),
  );
  const status = h("small", { role: "status" });
  const list = h("div", { class: "catalog-list" });
  const tools = h(
    "div",
    { class: "catalog-tools" },
    picker,
    h("label", { class: "search" }, icon("search"), search),
    sourceButtons,
  );
  const note = h("small", { class: "catalog-note" });
  const section = h(
    "div",
    { class: "catalog-main" },
    tools,
    h(
      "div",
      { class: "catalog-caption" },
      status,
      config ? h("small", {}, execution === "batch" ? "原生 Batch" : "实时") : methods,
    ),
    h(
      "div",
      { class: "catalog-cols" },
      h("span", {}, "模型"),
      columns.map(([, name]) => h("span", {}, name)),
      h("span", {}),
    ),
    list,
    note,
  );
  root.replaceChildren(providers, section);
  root.classList.toggle("select-model", !!config);
  list.append(h("p", { class: "empty" }, "正在读取平台…"));
  if (config)
    catalog.addEventListener(
      "close",
      () => {
        controller?.abort();
        resolve(null);
      },
      { once: true },
    );
  if (config) catalog.showModal();
  function render() {
    const q = search.value.trim().toLowerCase();
    const matches = models.filter((m) => [m.id, m.name].some((v) => v?.toLowerCase().includes(q)));
    [...methods.children].forEach((b, i) =>
      b.setAttribute("aria-pressed", String(execution === (i ? "batch" : "online"))),
    );
    const priced = models.some((m) => priceOf(m, execution));
    section.classList.toggle("models-only", !priced);
    status.textContent =
      `${fmtN(matches.length)} 个模型` +
      (priced ? " · 单价 / 百万 Token" : execution === "batch" ? " · 未提供 Batch 单价" : "");
    const count = 80;
    page = Math.min(page, Math.max(0, Math.ceil(matches.length / count) - 1));
    list.replaceChildren();
    list.scrollTop = 0;
    if (!matches.length) list.append(h("p", { class: "empty" }, q ? "没有匹配的模型" : "未返回模型"));
    for (const m of matches.slice(page * count, (page + 1) * count)) {
      const price = priceOf(m, execution);
      const detail = m.note || (m.name && m.name !== m.id ? m.name : null);
      const title = config ? "选择 " + m.id : "复制 " + m.id;
      list.append(
        h(
          "button",
          {
            class: "catalog-cols catalog-entry",
            title: [title, detail, ratesLabel(price)].filter(Boolean).join("\n"),
            "aria-label": title,
            onclick: () => {
              if (!config) return copyText(m.id, "已复制模型 ID");
              resolve(m.id);
              catalog.close();
            },
          },
          h(
            "div",
            { class: "catalog-model" },
            family(m.id, current.id) || icon("model"),
            h("div", {}, h("b", {}, m.id), detail && h("small", {}, detail)),
          ),
          priced &&
            columns.map(([k, name]) =>
              h(
                "span",
                { dataset: { field: name } },
                price?.[k] != null ? money({ [price.currency]: price[k] }, 8) : "—",
              ),
            ),
          icon(config ? (config.model === m.id ? "check" : "right") : "copy"),
        ),
      );
    }
    if (matches.length > count)
      list.append(
        h(
          "div",
          { class: "pager" },
          h(
            "button",
            {
              class: "btn sm",
              disabled: page === 0,
              onclick: () => {
                page--;
                render();
              },
            },
            "上一页",
          ),
          h("span", {}, `${page + 1} / ${Math.ceil(matches.length / count)}`),
          h(
            "button",
            {
              class: "btn sm",
              disabled: (page + 1) * count >= matches.length,
              onclick: () => {
                page++;
                render();
              },
            },
            "下一页",
          ),
        ),
      );
  }
  async function load(retry = false) {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    models = [];
    page = 0;
    search.disabled = true;
    sourceButtons.children[0].disabled = !current.models;
    sourceButtons.children[1].disabled = !current.reference;
    [...sourceButtons.children].forEach((b, i) =>
      b.setAttribute("aria-pressed", String(source === (i ? "reference" : "provider"))),
    );
    note.textContent =
      source === "reference"
        ? "models.dev 第三方参考价 · 不自动计费"
        : current.pricing
          ? "新任务自动采用匹配的接口单价 · 缺失项可手动补充"
          : "接口仅提供模型列表 · 可在提交时或任务详情补充单价";
    status.textContent = current.name;
    section.classList.add("models-only");
    methods.hidden = true;
    list.replaceChildren(h("p", { class: "empty" }, "正在读取模型…"));
    if (!current.models && source === "provider") {
      list.firstChild.textContent = "尚未配置 " + current.name + " 密钥";
      if (options.edit)
        list.firstChild.append(
          h("button", { class: "link", onclick: () => options.edit(current.id) }, "配置密钥"),
        );
      return;
    }
    try {
      const result = await fetchModels(current.id, source, config?.protocol, signal, retry);
      if (signal.aborted) return;
      models = result;
      methods.hidden = !models.some((m) => m.batchPrices);
      if (!config && methods.hidden) execution = "online";
      search.disabled = false;
      render();
    } catch (error) {
      if (!signal.aborted)
        list.replaceChildren(
          h(
            "div",
            { class: "catalog-error" },
            h("p", {}, error.message),
            h("button", { class: "btn sm", onclick: () => load(true) }, "重试"),
          ),
        );
    }
  }
  search.oninput = () => {
    page = 0;
    render();
  };
  (options.providers ? Promise.resolve(options.providers) : api("/api/providers"))
    .then((items) => {
      if (!root.isConnected || (config && !catalog.open) || root.firstChild !== providers) return;
      if (config) items = items.filter((p) => p.id === config.provider);
      if (!items.length) throw Error("未配置该平台");
      function select(p) {
        current = p;
        options.selected?.(p);
        picker.value = p.id;
        for (const b of providers.children) b.setAttribute("aria-pressed", String(b.dataset.id === p.id));
        source = !p.models && p.reference ? "reference" : "provider";
        search.value = "";
        load();
      }
      for (const p of items) {
        picker.append(h("option", { value: p.id }, p.name));
        providers.append(
          h(
            "button",
            { dataset: { id: p.id }, onclick: () => select(p) },
            family(null, p.id) || icon("model"),
            h("span", { class: "ellipsis" }, p.name),
          ),
        );
      }
      picker.onchange = () => select(items.find((p) => p.id === picker.value));
      picker.disabled = !!config;
      select(
        items.find((p) => p.id === options.initial) ||
          items.find((p) => p.configured && p.pricing) ||
          items.find((p) => p.configured) ||
          items.find((p) => p.pricing) ||
          items[0],
      );
    })
    .catch((error) => {
      if (root.firstChild === providers) list.replaceChildren(h("p", { class: "empty" }, error.message));
    });
  return config ? promise : () => controller?.abort();
}
