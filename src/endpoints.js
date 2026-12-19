// A custom provider is enabled by a server-side LLM_<NAME>_BASE_URL.
const builtins = {
  openai: { baseURL: "https://api.openai.com/v1", protocols: ["responses", "chat"] },
  deepseek: { baseURL: "https://api.deepseek.com/v1", protocols: ["chat"] },
  mimo: { baseURL: "https://api.xiaomimimo.com/v1", protocols: ["chat"] },
  bailian: { baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", protocols: ["chat"] },
  anthropic: { baseURL: "https://api.anthropic.com/v1", protocols: ["anthropic"] },
  google_ai_studio: { baseURL: "https://generativelanguage.googleapis.com/v1beta", protocols: ["google"] },
  google: { baseURL: "https://generativelanguage.googleapis.com/v1beta", protocols: ["google"] },
  opencode: {
    baseURL: "https://opencode.ai/inference",
    protocols: ["chat", "responses", "anthropic", "google", "systemone"],
  },
};
const gatewayPaths = {
  chat: "/openai/v1", responses: "/openai/v1",
  anthropic: "/anthropic/v1", google: "/google/v1beta", systemone: "/systemone/v1",
};
const decisionModels = new Set(["gemini-decision-1", "jev-1.13"]);

export function usesSystemOne(c) {
  return c.provider === "opencode" && (c.protocol === "systemone" || decisionModels.has(c.model));
}

function envPrefix(provider) {
  const prefix = Object.hasOwn(builtins, provider) ? "" : "LLM_";
  return prefix + provider.toUpperCase();
}

export function keyVariable(provider) {
  return envPrefix(provider) + "_API_KEY";
}

export function keyVariables(provider) {
  if (provider === "google_ai_studio") return ["GOOGLE_AI_STUDIO_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"];
  if (provider === "google") return ["GOOGLE_API_KEY", "GEMINI_API_KEY"];
  return [keyVariable(provider)];
}

export function endpoint(c) {
  if (typeof c.provider !== "string" || Object.hasOwn(Object.prototype, c.provider) || !/^[a-z][a-z0-9_]*$/.test(c.provider))
    throw Error("未知 provider");
  const preset = builtins[c.provider];
  const protocols = preset?.protocols ?? ["chat", "responses", "anthropic", "google"];
  const prefix = envPrefix(c.provider);
  const base = process.env[prefix + "_BASE_URL"]?.trim() || preset?.baseURL;
  if (!base) throw Error(`未知 provider ${c.provider}，请配置 ${prefix}_BASE_URL`);
  let protocol = c.protocol === undefined ? protocols[0] : c.protocol;
  if (usesSystemOne(c)) {
    if (c.protocol !== undefined && c.protocol !== "systemone")
      throw Error("该 OpenCode 决策模型使用 systemone 协议");
    protocol = "systemone";
  } else if (c.provider === "opencode" && c.protocol === undefined) {
    if (/^(claude|qwen)/i.test(c.model)) protocol = "anthropic";
    else if (/^(gpt|o[134](?:-|$))/i.test(c.model)) protocol = "responses";
    else if (/^gemini/i.test(c.model)) protocol = c.execution === "batch" ? "chat" : "google";
  }
  if (!protocols.includes(protocol))
    throw Error(`${c.provider === "openai" ? "OpenAI" : c.provider} 仅支持 ${protocols.join(" / ")} 协议`);
  const baseURL = base.replace(/\/+$/, "") + (c.provider === "opencode" ? gatewayPaths[protocol] : "");
  return { baseURL, protocol, custom: !preset };
}

// Only explicit server-side overrides may route a key to a different batch host.
export function batchEndpoint(c) {
  const { baseURL, protocol, custom } = endpoint(c);
  const name = envPrefix(c.provider) + "_BATCH_BASE_URL";
  const override = process.env[name]?.trim().replace(/\/+$/, "");
  if (protocol === "systemone" || (c.provider === "opencode" && protocol === "google"))
    throw Error("OpenCode Batch 仅支持 chat、responses、anthropic 协议");
  if (custom || c.provider === "deepseek") {
    if (!override || !["chat", "responses"].includes(protocol))
      throw Error(c.provider + " 未配置兼容 OpenAI 的 Batch API，不能使用 batch");
  }
  if (c.provider === "mimo" && !override)
    throw Error("MiMo 批量推理使用独立的区域地址，请配置 MIMO_BATCH_BASE_URL");
  if (c.provider === "opencode")
    return { kind: "opencode", base: (override || baseURL.slice(0, -gatewayPaths[protocol].length) + "/v1"), protocol };
  const kind = ["google", "anthropic"].includes(protocol) ? protocol : "files";
  if (kind === "google" && !/^[\w.-]+$/.test(c.model))
    throw Error("Google Batch 请填写不含 models/ 前缀的模型 ID");
  return { kind, base: override || baseURL, protocol };
}
