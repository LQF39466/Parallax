import { batchOverride, fixedRoot, providerKey, providerOverrides } from "./endpoints.js";

let vault = null;
const inactive = new Map();
let pending = Promise.resolve();
export const storageMode = () => vault?.storage || "session";

function checkId(id) {
  if (
    typeof id !== "string" ||
    !/^[a-z][a-z0-9_]{0,63}$/.test(id) ||
    id.endsWith("_batch") ||
    Object.hasOwn(Object.prototype, id)
  )
    throw Error("平台标识请使用小写字母、数字和下划线，以字母开头");
}

function rootOf(value) {
  const url = typeof value === "string" && value.length <= 2048 && URL.parse(value.trim());
  if (
    !url ||
    url.username ||
    url.password ||
    /[?#\\\s]/.test(value.trim()) ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw Error("请输入 HTTPS 或本机地址，不能包含密钥、查询参数或片段");
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    throw Error("平台地址编码无效");
  }
  if (/(?:^|\/)(?:sk-[^/]+|(?:api[_-]?key|access[_-]?token|secret)[=/].+)(?:\/|$)/i.test(path))
    throw Error("地址中不能包含密钥");
  return url.href.replace(/\/+$/, "");
}

function validate(id, body) {
  checkId(id);
  if (
    !body ||
    Object.keys(body).some((k) => !["apiKey", "baseURL"].includes(k)) ||
    typeof body.apiKey !== "string" ||
    !/^[\x21-\x7e]{0,4096}$/.test(body.apiKey)
  )
    throw Error("请重新输入有效密钥");
  const root = fixedRoot(id);
  if (root && body.baseURL !== undefined) throw Error("内置平台和环境配置的地址不可修改");
  if (root && !body.apiKey) throw Error("请输入平台密钥");
  const baseURL = rootOf(root || body.baseURL);
  if (!root) {
    const decoded = decodeURIComponent(baseURL);
    for (const key of [body.apiKey, providerKey(id)])
      if (key && (baseURL.includes(key) || decoded.includes(key))) throw Error("地址中不能包含密钥");
  }
  const batchURL = batchOverride(id);
  if (batchURL) rootOf(batchURL);
  // A dashboard-defined host cannot borrow an unrelated Batch override.
  if (!root && batchURL) throw Error("此标识已用于环境配置，请更换标识");
  return { baseURL, apiKey: body.apiKey, batchURL, custom: !root };
}

export async function initSettings(store) {
  const entries = providerOverrides();
  entries.clear();
  inactive.clear();
  vault = null;
  if (!store) return;
  try {
    const raw = await store.read();
    for (const [id, entry] of raw ? JSON.parse(raw) : []) {
      checkId(id);
      // Never reuse a saved key if an environment override changed its target.
      const root = fixedRoot(id);
      if (
        (entry.custom ? root : !root || rootOf(root) !== entry.baseURL) ||
        batchOverride(id) !== entry.batchURL
      ) {
        // Keep an unrelated save from erasing a profile with an old endpoint.
        inactive.set(id, entry);
        continue;
      }
      const input = entry.custom
        ? { baseURL: entry.baseURL, apiKey: entry.apiKey }
        : { apiKey: entry.apiKey };
      const checked = validate(id, input);
      entries.set(id, checked);
    }
    vault = store;
  } catch {
    entries.clear();
    inactive.clear();
    // Do not overwrite a vault that could not be read.
  }
}

function change(id, entry) {
  // Serialize edits to the single vault record. Publish a replacement only
  // after a successful write, leaving the previous key in use on failure.
  const work = pending.then(async () => {
    const active = providerOverrides();
    const next = new Map([...inactive, ...active]);
    if (entry) next.set(id, entry);
    else if (!next.delete(id)) throw Error("仅可移除在此保存的配置");
    if (next.size > 100) throw Error("最多可保存 100 个平台");
    if (vault) {
      try {
        await vault.write(next.size ? JSON.stringify([...next]) : "");
      } catch {
        throw Error("系统密钥库写入失败，配置未更改");
      }
    }
    inactive.delete(id);
    if (entry) active.set(id, entry);
    else active.delete(id);
  });
  pending = work.catch(() => {});
  return work;
}

export async function saveProvider(id, body) {
  return change(id, validate(id, body));
}

export async function removeProvider(id) {
  checkId(id);
  return change(id, null);
}

export function providerInfo(id, settings) {
  const saved = providerOverrides().get(id);
  const key = providerKey(id);
  const source = saved ? (storageMode() === "session" ? "session" : "saved") : key ? "env" : "none";
  // An environment URL may contain credentials in its path or query.
  const address = saved?.custom || settings.official ? settings.root : URL.parse(settings.root)?.origin || "";
  const baseURL = key && key.length >= 8 && address.includes(key) ? "" : address;
  return {
    source,
    baseURL,
    custom: settings.custom,
    editableURL: Boolean(saved?.custom),
    removable: Boolean(saved),
    maskedKey: !key ? null : key.length >= 13 ? key.slice(0, 3) + "••••••" + key.slice(-4) : "••••••••",
  };
}
