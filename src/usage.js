// Normalize the provider's original counters, not the SDK's already aggregated
// input. This also makes normalization idempotent for stored responses.
export const isTokenCount = (n) => Number.isSafeInteger(n) && n >= 0;
const count = (n) => (isTokenCount(n) ? n : null);
const sumKnown = (a, b) => (a == null && b == null ? null : (a ?? 0) + (b ?? 0));

// Only older attempts with provider metadata need the compatibility path.
// New records always include cacheReadTokens, even when its value is null.
export const tokenSum = (key) => `sum(CASE WHEN json_type(a.usage,'$.cacheReadTokens') IS NULL
  AND json_type(a.usage,'$.raw')='object' THEN legacy_token_count(a.usage,'${key}')
  ELSE json_extract(a.usage,'$.${key}') END)`;

export function normalizeUsage(usage) {
  if (!usage) return null;
  const u = usage.raw;
  const billed = u?.opencode?.tokens;
  const details = u?.prompt_tokens_details ?? u?.input_tokens_details;
  const cacheReadTokens = count(
    billed?.cache_read ??
      u?.cache_read_input_tokens ??
      details?.cached_tokens ??
      u?.prompt_cache_hit_tokens ??
      u?.cached_tokens ??
      u?.cachedContentTokenCount ??
      usage.cacheReadTokens ??
      usage.inputTokenDetails?.cacheReadTokens ??
      usage.cachedInputTokens,
  );
  const cacheWriteTokens = count(
    sumKnown(count(billed?.cache_write_5m), count(billed?.cache_write_1h)) ??
      u?.cache_creation_input_tokens ??
      details?.cache_write_tokens ??
      details?.cache_creation_input_tokens ??
      u?.cache_write_tokens ??
      sumKnown(
        count(u?.cache_creation?.ephemeral_5m_input_tokens),
        count(u?.cache_creation?.ephemeral_1h_input_tokens),
      ) ??
      usage.cacheWriteTokens ??
      usage.inputTokenDetails?.cacheWriteTokens,
  );
  const cached = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  // Anthropic Messages and OpenCode's billing breakdown exclude both
  // cache categories. OpenAI, DeepSeek and Gemini prompt totals include them.
  const separate =
    u?.cache_read_input_tokens != null || u?.cache_creation_input_tokens != null || u?.cache_creation != null;
  let inputTokens = count(u ? (u.prompt_tokens ?? u.input_tokens ?? u.promptTokenCount) : usage.inputTokens);
  if (isTokenCount(billed?.input)) inputTokens = billed.input + cached;
  else if (isTokenCount(u?.input_tokens) && separate && u.prompt_tokens == null)
    inputTokens = u.input_tokens + cached;
  else if (
    inputTokens == null &&
    isTokenCount(u?.prompt_cache_hit_tokens) &&
    isTokenCount(u.prompt_cache_miss_tokens)
  )
    inputTokens = u.prompt_cache_hit_tokens + u.prompt_cache_miss_tokens;
  else if (isTokenCount(u?.promptTokenCount)) inputTokens += count(u.toolUsePromptTokenCount) ?? 0;

  // Gemini lists thoughts separately. Other supported protocols include
  // reasoning in completion/output tokens already.
  let outputTokens = count(
    u ? (billed?.output ?? u.completion_tokens ?? u.output_tokens) : usage.outputTokens,
  );
  if (outputTokens == null && isTokenCount(u?.candidatesTokenCount))
    outputTokens = u.candidatesTokenCount + (count(u.thoughtsTokenCount) ?? 0);
  const totalTokens =
    inputTokens != null && outputTokens != null
      ? inputTokens + outputTokens
      : count(u?.total_tokens ?? u?.totalTokenCount ?? usage.totalTokens);
  return { ...usage, inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens };
}

// Streams can split the usage and cache fields across multiple events.
// These are cumulative snapshots, not per-event token deltas.
function mergeUsage(previous, next) {
  if (!previous) return next;
  const merged = { ...previous, ...next };
  for (const key of Object.keys(next))
    if (next[key] == null && previous[key] != null) merged[key] = previous[key];
  for (const key of ["input_tokens_details", "prompt_tokens_details", "cache_creation", "opencode"])
    if (previous[key] && next[key]) merged[key] = { ...previous[key], ...next[key] };
  if (previous.opencode?.tokens && next.opencode?.tokens)
    merged.opencode.tokens = { ...previous.opencode.tokens, ...next.opencode.tokens };
  return merged;
}

export function captureUsage(capture, usage, provider) {
  capture.rawUsage = mergeUsage(capture.rawUsage, usage);
  capture.usage = normalizeUsage({ raw: capture.rawUsage });
  if (Number.isFinite(usage.cost)) {
    capture.cost = usage.cost;
    capture.currency = usage.currency || (provider === "opencode" ? "USD" : "unknown");
  }
}
