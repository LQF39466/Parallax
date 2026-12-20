import { readJSON } from "./util.js";
import { waitForProviderPrices } from "../catalog.js";

const CHUNK_ROWS = 250;
const CHUNK_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_JSONL_BYTES = 512 * 1024 * 1024;
const MAX_JSONL_BYTES = Number(process.env.LLM_MAX_JSONL_BYTES ?? DEFAULT_MAX_JSONL_BYTES);
if (!Number.isSafeInteger(MAX_JSONL_BYTES) || MAX_JSONL_BYTES < 1 || MAX_JSONL_BYTES > 8 * 1024 ** 3)
  throw Error("LLM_MAX_JSONL_BYTES must be a positive integer no greater than 8 GiB");
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_LINE = 2_000_000;

async function beginImport(store, spec, state) {
  const configs =
    Array.isArray(spec?.batches) && spec.batches.length <= 1000
      ? spec.batches.map((b) => b?.config)
      : [spec?.config];
  await waitForProviderPrices(configs);
  state.importer = store.begin(spec);
}

/** 流式解析 JSONL：首行为 Job 头，其余为 query；按块写入。 */
async function importJSONL(req, store, state) {
  let pending = "";
  let bytes = 0;
  let lineNo = 0;
  let rows = [];
  let rowBytes = 0;
  const decoder = new TextDecoder();

  const consume = (text) => {
    lineNo++;
    if (!text.trim()) return;
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      throw Error(`第 ${lineNo} 行 JSON 无效`);
    }
    try {
      if (!state.importer) {
        return beginImport(store, value, state).catch((e) => {
          throw Error(`第 ${lineNo} 行: ${e.message}`);
        });
      }
      rows.push(value);
      rowBytes += Buffer.byteLength(text);
      if (rows.length >= CHUNK_ROWS || rowBytes >= CHUNK_BYTES) {
        store.append(state.importer, rows);
        rows = [];
        rowBytes = 0;
      }
    } catch (e) {
      throw Error(`第 ${lineNo} 行: ${e.message}`);
    }
  };

  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_JSONL_BYTES) throw Error(`Job 超过 ${MAX_JSONL_BYTES / 1024 / 1024}MB`);
    pending += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, index);
      if (line.length > MAX_LINE) throw Error("单行超过 2M 字符");
      // Only the header can wait for an in-progress provider catalogue.
      const header = consume(line);
      if (header) await header;
      pending = pending.slice(index + 1);
    }
    if (pending.length > MAX_LINE) throw Error("单行超过 2M 字符");
  }
  pending += decoder.decode();
  if (pending.trim()) await consume(pending);
  if (!state.importer) throw Error("空文件");
  if (rows.length) store.append(state.importer, rows);
}

async function importJSON(req, store, state) {
  const spec = await readJSON(req, MAX_JSON_BYTES);
  await beginImport(store, spec, state);
  const single = state.importer.single;
  if (!single && spec.queries !== undefined) throw Error("多个批次请将 queries 放入对应 batch");
  for (const batch of single ? [spec] : spec.batches) {
    if (!Array.isArray(batch.queries)) throw Error("JSON 格式每个 batch 必须有 queries 数组");
    for (let k = 0; k < batch.queries.length; k += CHUNK_ROWS) {
      const rows = batch.queries.slice(k, k + CHUNK_ROWS);
      store.append(state.importer, single ? rows : rows.map((q) => ({ ...q, batch: batch.id })));
    }
  }
}

/** 导入并封存一个 Job，失败时清理半成品；返回 Job ID。 */
export async function importJob(req, store) {
  const state = { importer: null };
  try {
    const isJSONL = (req.headers["content-type"] || "").includes("ndjson");
    await (isJSONL ? importJSONL : importJSON)(req, store, state);
    for (const [batch, configId] of state.importer.batches)
      if (
        !state.importer.deferred.has(batch) &&
        !store.get("SELECT 1 FROM items WHERE config=? LIMIT 1", configId)
      )
        throw Error(`批次 ${batch} 没有 query`);
    return store.seal(state.importer);
  } catch (e) {
    if (state.importer) store.abortImport(state.importer);
    throw e;
  }
}
