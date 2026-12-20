export const providerNames = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google_ai_studio: "Google AI Studio",
  google: "Google",
  deepseek: "DeepSeek",
  mimo: "Xiaomi MiMo",
  bailian: "阿里云百炼",
  opencode: "OpenCode",
};
export const providerName = (id) => (Object.hasOwn(providerNames, id) ? providerNames[id] : id);
// Exact family prefixes only. A gateway can serve many model families.
const rules = [
  [/^(gpt(?:[-.]|$)|chatgpt|o[134](?:-|$)|codex|text-embedding|dall-e)/, "openai"],
  [/^claude/, "claude-color"],
  [/^(gemini|gemma|imagen|veo[-\d])/, "gemini-color"],
  [/^deepseek/, "deepseek-color"],
  [/^(qwen|qwq|qvq)/, "qwen-color"],
  [/^(xiaomi[-_])?mimo/, "xiaomimimo"],
  [/^(llama|meta-llama)/, "meta-color"],
  [/^(mistral|mixtral|codestral|ministral|pixtral|devstral)/, "mistral-color"],
  [/^(glm|chatglm|zhipu)/, "zhipu-color"],
  [/^(kimi|moonshot)/, "kimi-color"],
  [/^grok/, "grok"],
  [/^minimax/, "minimax-color"],
  [/^doubao/, "doubao-color"],
  [/^(command-r|command-a|cohere)/, "cohere-color"],
];
const providerIcons = {
  bailian: "bailian-color",
  opencode: "opencode",
  google: "google-color",
  google_ai_studio: "google-color",
  openai: "openai",
  anthropic: "anthropic",
  deepseek: "deepseek-color",
  mimo: "xiaomimimo",
};
export const familyIcons = new Set([
  ...rules.map((r) => r[1]),
  ...Object.values(providerIcons),
  "codex-color",
  "claudecode-color",
  "antigravity-color",
]);
export function family(model, provider) {
  const id = String(model || "")
    .split("/")
    .pop()
    .toLowerCase()
    .replace(/^(us|eu|global)\.anthropic\./, "");
  const slug =
    rules.find(([pattern]) => pattern.test(id))?.[1] ||
    (Object.hasOwn(providerIcons, provider) ? providerIcons[provider] : null);
  if (!slug) return null;
  const image = document.createElement("img");
  image.className = "family" + (slug.endsWith("-color") ? "" : " mono-logo");
  image.src = `/icons/${slug}.svg`;
  image.alt = "";
  image.width = image.height = 18;
  return image;
}
