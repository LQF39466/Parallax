// The server loads this process-local overlay before starting the scheduler.
const saved = new Map();
export const providerOverrides = () => saved;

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
  chat: "/openai/v1",
  responses: "/openai/v1",
  anthropic: "/anthropic/v1",
  google: "/google/v1beta",
  systemone: "/systemone/v1",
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
  if (provider === "google_ai_studio")
    return ["GOOGLE_AI_STUDIO_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"];
  if (provider === "google") return ["GOOGLE_API_KEY", "GEMINI_API_KEY"];
  return [keyVariable(provider)];
}

export function fixedRoot(id) {
  if (typeof id !== "string" || Object.hasOwn(Object.prototype, id) || !/^[a-z][a-z0-9_]*$/.test(id))
    throw Error("平台标识无效");
  return (process.env[envPrefix(id) + "_BASE_URL"]?.trim() || builtins[id]?.baseURL)?.replace(/\/+$/, "");
}

export function batchOverride(id) {
  return process.env[envPrefix(id) + "_BATCH_BASE_URL"]?.trim().replace(/\/+$/, "") || "";
}

export function providerKey(id) {
  const entry = saved.get(id);
  // Even an anonymous custom provider must never inherit an environment key.
  if (entry) return entry.apiKey || undefined;
  return keyVariables(id)
    .map((k) => process.env[k]?.trim())
    .find(Boolean);
}

// Inference and model discovery share the configured origin. The OpenCode
// catalog lives at the provider root, outside the protocol gateways.
export function providerSettings(provider) {
  if (
    typeof provider !== "string" ||
    Object.hasOwn(Object.prototype, provider) ||
    !/^[a-z][a-z0-9_]*$/.test(provider)
  )
    throw Error("未知 provider");
  const preset = builtins[provider];
  const protocols = preset?.protocols ?? ["chat", "responses", "anthropic", "google"];
  const root = saved.get(provider)?.baseURL || fixedRoot(provider);
  if (!root) throw Object.assign(Error(`未知 provider ${provider}，请在平台设置添加地址`), { kind: "auth" });
  return { root, protocols, custom: !preset, official: root === preset?.baseURL };
}

export function endpoint(c) {
  const { root, protocols, custom } = providerSettings(c.provider);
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
  const baseURL = root + (c.provider === "opencode" ? gatewayPaths[protocol] : "");
  return { baseURL, protocol, custom };
}

// Only explicit server-side overrides may route a key to a different batch host.
export function batchEndpoint(c) {
  const { baseURL, protocol, custom } = endpoint(c);
  const override = batchOverride(c.provider);
  const saved = providerOverrides().get(c.provider);
  if (saved && override !== saved.batchURL) throw Error("Batch 地址已更改，请重新保存平台密钥");
  if (protocol === "systemone" || (c.provider === "opencode" && protocol === "google"))
    throw Error("OpenCode Batch 仅支持 chat、responses、anthropic 协议");
  if (custom || c.provider === "deepseek") {
    if (!override || !["chat", "responses"].includes(protocol))
      throw Error(c.provider + " 未配置兼容 OpenAI 的 Batch API，不能使用 batch");
  }
  if (c.provider === "mimo" && !override)
    throw Error("MiMo 批量推理使用独立的区域地址，请配置 MIMO_BATCH_BASE_URL");
  if (c.provider === "opencode")
    return {
      kind: "opencode",
      base: override || baseURL.slice(0, -gatewayPaths[protocol].length) + "/v1",
      protocol,
    };
  const kind = ["google", "anthropic"].includes(protocol) ? protocol : "files";
  if (kind === "google" && !/^[\w.-]+$/.test(c.model))
    throw Error("Google Batch 请填写不含 models/ 前缀的模型 ID");
  return { kind, base: override || baseURL, protocol };
}
