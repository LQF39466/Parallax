import { createHash } from "node:crypto";
import { batchOverride, endpoint, providerKey, providerOverrides, providerSettings } from "./endpoints.js";
import { providerInfo, storageMode } from "./settings.js";

import { providerNames as names } from "../public/families.js";
const referenceIds = {
  openai: "openai",
  anthropic: "anthropic",
  google: "google",
  google_ai_studio: "google",
  deepseek: "deepseek",
  mimo: "xiaomi",
};

function providerIds() {
  const ids = new Set([...Object.keys(names), ...providerOverrides().keys()]);
  for (const k of Object.keys(process.env)) {
    const id = /^LLM_([A-Z][A-Z0-9_]*)_BASE_URL$/.exec(k)?.[1].toLowerCase();
    if (id && !id.endsWith("_batch") && !Object.hasOwn(Object.prototype, id) && process.env[k]?.trim())
      ids.add(id);
  }
  return ids;
}

export function listProviders() {
  return [...providerIds()].map((id) => {
    const { protocols, custom, official } = providerSettings(id);
    const configured = custom || Boolean(providerKey(id));
    const pricing = custom || id === "opencode" || id === "bailian";
    const reference = official && Object.hasOwn(referenceIds, id);
    const cachedPriceSource =
      pricing && catalogStatus(id).state === "ready"
        ? "provider"
        : reference && catalogStatus(id, true).count
          ? "reference"
          : null;
    return {
      id,
      name: names[id] ?? id,
      protocols,
      configured,
      models: configured || id === "opencode",
      pricing,
      reference,
      ...(cachedPriceSource && { cachedPriceSource }),
    };
  });
}

const supported = new WeakMap();
const cache = new Map();
const waiting = [];
let active = 0;
const directoryKey = (id, custom, protocol) =>
  custom && ["anthropic", "google"].includes(protocol) ? id + ":" + protocol : id;

async function limited(load) {
  if (active >= 4) await new Promise((resolve) => waiting.push(resolve));
  else active++;
  try {
    return await load();
  } finally {
    if (waiting.length) waiting.shift()();
    else active--;
  }
}

function tagFor(id) {
  return createHash("sha256")
    .update(JSON.stringify([providerSettings(id).root, providerKey(id)]))
    .digest("hex");
}

// Cache only the normalized rows. Changing a key or endpoint makes its previous
// catalog inaccessible. A failed manual refresh preserves the last good copy.
async function cached(id, load, refresh, retry = true, cacheId = id) {
  const tag = id === "models.dev" ? "" : tagFor(id);
  let entry = cache.get(cacheId);
  if (!entry || entry.tag !== tag) {
    entry = { tag };
    if (cache.size >= 256) cache.delete(cache.keys().next().value);
    cache.set(cacheId, entry);
  }
  if (!refresh && entry.data) return entry.data;
  if (entry.pending) return entry.pending;
  if (!refresh && !retry && entry.error) throw Error(entry.error);
  entry.error = null;
  entry.pending = limited(async () => {
    if (cache.get(cacheId) !== entry || (tag && tag !== tagFor(id))) throw Error("平台配置已变更");
    const rows = await load();
    if (cache.get(cacheId) !== entry || (tag && tag !== tagFor(id))) throw Error("平台配置已变更");
    entry.data = rows;
    entry.byModel = null;
    entry.updatedAt = Date.now();
    return rows;
  })
    .catch((error) => {
      entry.error =
        /^(查询模型目录失败（HTTP \d+）|查询模型目录超时|模型目录过大|平台未返回有效的模型目录|平台配置已变更|模型目录页数过多|模型目录分页无效)$/.test(
          error.message,
        )
          ? error.message
          : "模型目录不可用";
      throw Error(entry.error);
    })
    .finally(() => {
      entry.pending = null;
    });
  return entry.pending;
}

function catalogStatus(id, reference = false) {
  const hit = cache.get(reference ? "models.dev" : id);
  const entry = reference || hit?.tag === tagFor(id) ? hit : null;
  const rows = reference ? entry?.data?.[referenceIds[id]] : entry?.data;
  return {
    state: entry?.pending ? "loading" : entry?.error ? "error" : entry?.data ? "ready" : "idle",
    count: rows?.length ?? 0,
    updatedAt: entry?.updatedAt ?? null,
    error: entry?.error ?? null,
  };
}

export function settingsSummary() {
  const providers = listProviders().map((p) => ({
    ...p,
    ...providerInfo(p.id, providerSettings(p.id)),
    catalog: catalogStatus(p.id),
    referenceCatalog: p.reference ? catalogStatus(p.id, true) : null,
  }));
  return { storage: storageMode(), providers };
}

export async function refreshCatalog({ provider } = {}) {
  const platforms = listProviders().filter((p) => (provider ? p.id === provider : p.models));
  const work = platforms.filter((p) => p.models).map((p) => listModels(p.id, { refresh: true }));
  // Keep any protocol-specific directories already used by a custom gateway
  // current. A failed refresh leaves its prior price list available.
  for (const p of platforms) {
    for (const protocol of ["anthropic", "google"]) {
      if (p.models && cache.has(p.id + ":" + protocol))
        work.push(listModels(p.id, { protocol, refresh: true }));
    }
  }
  if (
    platforms.some((p) => p.reference && (p.configured || cache.has("models.dev"))) ||
    (!provider && cache.has("models.dev"))
  )
    work.push(cached("models.dev", references, true));
  await Promise.allSettled(work);
}

export async function listModels(id, { protocol, source, refresh = false, retry = true } = {}) {
  if (!providerIds().has(id)) throw Error("未知平台");
  const settings = providerSettings(id);
  if (protocol != null && !settings.protocols.includes(protocol)) throw Error("平台不支持此协议");
  if (source != null && !["provider", "reference"].includes(source)) throw Error("未知模型目录来源");
  if (source === "reference") {
    if (!settings.official || !Object.hasOwn(referenceIds, id)) throw Error("此平台没有对应的公开参考价");
    const catalog = await cached("models.dev", references, refresh, retry);
    return catalog[referenceIds[id]] ?? [];
  }
  const key = providerKey(id);
  if (!key && !settings.custom && id !== "opencode") throw Error("请先配置平台密钥");
  // A custom gateway can expose different shapes and credentials by protocol.
  // OpenCode instead publishes one directory with per-row capability flags.
  const variant = directoryKey(id, settings.custom, protocol);
  const rows = await cached(id, () => nativeModels(id, settings, protocol, key), refresh, retry, variant);
  if (id !== "opencode" || !protocol) return rows;
  return rows.filter((row) => !supported.has(row) || supported.get(row).includes(apis[protocol]));
}

function priceDirectory(config) {
  try {
    const { provider, execution } = config;
    const { custom, protocol } = endpoint(config);
    if (!custom && provider !== "opencode" && provider !== "bailian") return;
    if (execution === "batch") {
      // Only OpenCode publishes explicit Batch rates in the supported
      // directories. A separately routed submission can be priced differently.
      const override = batchOverride(provider);
      if (provider !== "opencode" || (override && override !== providerSettings(provider).root + "/v1"))
        return;
    }
    return { provider, protocol, key: directoryKey(provider, custom, protocol) };
  } catch {
    // Validation owns malformed submissions. A missing provider on an older
    // Job must not prevent editing its budget.
  }
}

// Called once per import, before opening any transaction. Never wait for an
// unrelated provider or for the third-party reference directory.
export async function waitForProviderPrices(configs) {
  const seen = new Set(),
    pending = [];
  for (const config of configs) {
    const dir = priceDirectory(config);
    if (!dir || seen.has(dir.key)) continue;
    const { provider, key, protocol } = dir;
    seen.add(key);
    const entry = cache.get(key);
    const tag = tagFor(provider);
    if (entry?.pending && entry.tag === tag) pending.push(entry.pending);
    // A custom gateway can require different headers for the same /models
    // path. Warm an alternate shape once, never on individual inference calls.
    else if (key !== provider && cache.get(provider)?.tag === tag && entry?.tag !== tag)
      pending.push(listModels(provider, { protocol, retry: false }));
  }
  await Promise.allSettled(pending);
}

// Snapshot only platform data matching the current credentials and endpoint.
// Reference prices are kept in a separate cache entry.
export function providerPrices(configs) {
  const groups = new Map();
  for (const config of configs) {
    const { provider, model, execution = "online" } = config;
    const group = JSON.stringify([provider, model, execution]);
    const dir = priceDirectory(config);
    const entry = dir && cache.get(dir.key);
    let row;
    if (entry?.data && entry.tag === tagFor(provider)) {
      entry.byModel ??= new Map(entry.data.map((r) => [r.id, r]));
      row = entry.byModel.get(model);
      if (supported.has(row) && !supported.get(row).includes(apis[dir.protocol])) row = null;
    }
    const rate = execution === "batch" ? row?.batchPrices : row?.prices;
    const previous = groups.get(group);
    // Different protocol prices cannot safely share a single ledger bucket.
    if (
      !rate ||
      !valid(rate.input) ||
      !valid(rate.output) ||
      (previous !== undefined && previous?.signature !== JSON.stringify(rate))
    ) {
      groups.set(group, null);
      continue;
    }
    groups.set(group, {
      signature: JSON.stringify(rate),
      price: { provider, model, execution, ...rate, updatedAt: entry.updatedAt },
    });
  }
  return [...groups.values()].filter(Boolean).map(({ price }) => price);
}

// The timeout and byte budget cover all pages, including decompressed JSON.
// Never forward provider error bodies or URLs to the browser.
function reader(headers, maxBytes) {
  const signal = AbortSignal.timeout(15_000);
  return async (url) => {
    let status;
    try {
      const res = await fetch(url, { headers, signal, redirect: "error", credentials: "omit" });
      if (!res.ok) {
        status = res.status;
        await res.body?.cancel();
        throw Error();
      }
      const chunks = [];
      for await (const chunk of res.body) {
        maxBytes -= chunk.byteLength;
        if (maxBytes < 0) throw Error();
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      if (signal.aborted) throw Error("查询模型目录超时");
      if (maxBytes < 0) throw Error("模型目录过大");
      throw Error(status ? `查询模型目录失败（HTTP ${status}）` : "模型目录不可用");
    }
  };
}

const valid = (n) => Number.isFinite(n) && n >= 0;
const decimal = (v) => (typeof v === "string" && /^\d+(?:\.\d+)?(?:e-?\d+)?$/i.test(v) ? Number(v) : v);
const optional = (key, price) => (valid(price) ? { [key]: price } : {});

// Both OpenCode inference and models.dev v2 describe USD per million text
// tokens. Never silently flatten time / context tiers or assume a Batch discount.
function textPrices(cost) {
  const input = cost?.text?.input,
    output = cost?.text?.output;
  if (
    !valid(input?.price) ||
    !valid(output?.price) ||
    [input, output].some((p) => p.unit && p.unit !== "token")
  )
    return {};
  if (
    input.overrides?.length ||
    output.overrides?.length ||
    (output.reasoning != null && output.reasoning !== output.price)
  )
    return { note: "按上下文或推理用量分档" };
  const modifiers = cost.multipliers ?? [];
  if (!Array.isArray(modifiers) || modifiers.length > 100) return {};
  const batch = modifiers.filter((m) => m?.when?.batch?.equals === true && Object.keys(m.when).length === 1);
  const extra = modifiers.filter((m) => !batch.includes(m));
  if (
    extra.some(
      (m) =>
        Object.keys(m?.when ?? {}).length !== 1 ||
        (!m.when.region && !m.when.not?.region && !m.when.service_tier),
    )
  )
    return { note: "按时段或条件计价" };
  const prices = {
    currency: "USD",
    input: input.price,
    output: output.price,
    ...optional("cacheRead", input.cache?.read),
    ...optional("cacheWrite", input.cache?.write),
  };
  const result = { prices };
  if (extra.length) result.note = "标准区域和服务等级";
  const factor = batch.length === 1 ? batch[0].factor : null;
  const text = factor?.text ?? factor;
  const scale = valid(text) ? text : null;
  const a = scale ?? text?.input?.price ?? text?.input;
  const b = scale ?? text?.output?.price ?? text?.output;
  if (valid(a) && valid(b)) {
    const read = scale ?? text?.input?.cache?.read;
    const write = scale ?? text?.input?.cache?.write;
    result.batchPrices = {
      currency: "USD",
      input: a * prices.input,
      output: b * prices.output,
      ...optional("cacheRead", read * prices.cacheRead),
      ...optional("cacheWrite", write * prices.cacheWrite),
    };
  }
  return result;
}

function bailianPrices(row, host) {
  if (!row.prices?.length) return {};
  if (host !== "dashscope.aliyuncs.com" && !host.endsWith(".cn-beijing.maas.aliyuncs.com"))
    return { note: "请核对地域和计费币种" };
  const group = row.prices[0];
  if (row.prices.length !== 1 || group?.range_name !== "Default" || !Array.isArray(group.prices))
    return { note: "按用量分档" };
  function rate(type) {
    const rows = group.prices.filter((r) => r?.type === type);
    if (rows.length === 1 && rows[0].time_band === "standard" && /^每百万tokens$/i.test(rows[0].price_unit))
      return decimal(rows[0].price);
  }
  const input = rate("input_token"),
    output = rate("output_token");
  return valid(input) && valid(output) ? { prices: { currency: "CNY", input, output } } : {};
}

function routerPrices(p) {
  if (
    !valid(decimal(p?.prompt)) ||
    !valid(decimal(p.completion)) ||
    (p.currency && p.currency !== "USD") ||
    (p.unit && p.unit !== "token") ||
    p.tiers?.length ||
    p.thresholds?.length ||
    (p.request != null && decimal(p.request) !== 0)
  )
    return {};
  const tokens = (x) => (valid(decimal(x)) ? Number((decimal(x) * 1e6).toPrecision(12)) : undefined);
  return {
    prices: {
      currency: "USD",
      input: tokens(p.prompt),
      output: tokens(p.completion),
      ...optional("cacheRead", tokens(p.input_cache_read)),
      ...optional("cacheWrite", tokens(p.input_cache_write)),
    },
    note: "按 OpenRouter 每 Token 美元单价换算",
  };
}

function safeText(value, key) {
  return (
    typeof value === "string" &&
    value.trim() &&
    value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    !(key && value.includes(key))
  );
}

async function references() {
  const read = reader({}, 24 * 1024 ** 2);
  const data = await read("https://models.dev/experimental/v2.0/api.json");
  const result = {};
  for (const id of new Set(Object.values(referenceIds))) {
    if (data?.[id]?.id !== id) continue;
    const rows = [];
    for (const [model, row] of Object.entries(data[id].models ?? {})) {
      if (
        row?.id !== model ||
        !safeText(model) ||
        row.status === "deprecated" ||
        row.type !== "chat" ||
        !Array.isArray(row.modalities?.output) ||
        !row.modalities.output.includes("text")
      )
        continue;
      if (rows.length >= 5000) throw Error("模型目录过大");
      rows.push({ id: model, name: safeText(row.name) ? row.name : model, ...textPrices(row.cost) });
    }
    result[id] = rows;
  }
  return result;
}

const apis = {
  chat: "chat-completions",
  responses: "responses",
  anthropic: "messages",
  google: "generate-content",
  systemone: "systemone",
};

function modelRow(row, kind, host, key, custom) {
  if (kind === "google" && typeof row?.name !== "string") return;
  const id =
    kind === "google" ? row?.name?.replace(/^models\//, "") : kind === "bailian" ? row?.model : row?.id;
  if (!safeText(id, key)) return;
  let name = row.displayName ?? row.display_name ?? row.name;
  let rates;
  if (kind === "opencode") {
    if (row.type && !["chat", "decision"].includes(row.type)) return;
    rates = textPrices(row.cost);
  } else if (kind === "bailian") {
    const outputs = row.inference_metadata?.response_modality;
    if (Array.isArray(outputs) && !outputs.includes("Text")) return;
    rates = bailianPrices(row, host);
  } else if (kind === "google") {
    const methods = row.supportedGenerationMethods;
    if (Array.isArray(methods) && !methods.includes("generateContent")) return;
    name = row.displayName;
    if (custom) rates = routerPrices(row.pricing);
  } else if (custom) {
    rates = routerPrices(row.pricing);
  }
  const result = { id, name: safeText(name, key) ? name : id, ...rates };
  if (kind === "opencode" && row.api) supported.set(result, Object.keys(row.api));
  return result;
}

async function nativeModels(id, settings, protocol, key) {
  const kind = ["opencode", "bailian"].includes(id) ? id : (protocol ?? settings.protocols[0]);
  let url;
  try {
    url = new URL(settings.root);
  } catch {
    throw Error("平台地址无效");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && (!key || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))))
  )
    throw Error("请使用 HTTPS 或本机地址，密钥应单独配置");
  if (kind === "opencode") url.pathname = url.pathname.replace(/\/$/, "") + "/v1";
  if (kind === "bailian") url.pathname = url.pathname.replace(/\/compatible-mode\/v1$/, "/api/v1");
  url.pathname = url.pathname.replace(/\/$/, "") + "/models";

  const headers = {};
  if (kind === "google") {
    if (key) headers["x-goog-api-key"] = key;
    url.searchParams.set("pageSize", 1000);
  } else if (kind === "anthropic") {
    if (key) headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
    url.searchParams.set("limit", 1000);
  } else if (key) headers.Authorization = "Bearer " + key;

  const read = reader(headers, 8 * 1024 ** 2);
  const entries = new Map();
  const cursors = new Set();
  let seen = 0;
  for (let page = 1; page <= 24; page++) {
    if (kind === "bailian") {
      url.searchParams.set("page_no", page);
      url.searchParams.set("page_size", 100);
    }
    const body = await read(url.href);
    const rows = kind === "bailian" ? body?.output?.models : kind === "google" ? body?.models : body?.data;
    if (!Array.isArray(rows)) throw Error("平台未返回有效的模型目录");
    seen += rows.length;
    if (seen > 5000) throw Error("模型目录过大");
    for (const row of rows) {
      const entry = modelRow(row, kind, url.hostname, key, settings.custom);
      if (entry) entries.set(entry.id, entry);
    }
    if (kind === "bailian" && seen < body.output.total && rows.length) continue;
    const cursor =
      kind === "google" ? body.nextPageToken : kind === "anthropic" && body.has_more ? body.last_id : null;
    if (!cursor && !(kind === "anthropic" && body.has_more)) return [...entries.values()];
    if (typeof cursor !== "string" || !cursor || cursor.length > 4096 || cursors.has(cursor))
      throw Error("模型目录分页无效");
    cursors.add(cursor);
    url.searchParams.set(kind === "google" ? "pageToken" : "after_id", cursor);
  }
  throw Error("模型目录页数过多");
}
