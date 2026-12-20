import { h, api } from "./ui.js";
export function request(path = "", payload) {
  const headers = { "X-LLM-Jobs": "settings" };
  if (payload === undefined) return api("/api/settings" + path, { headers });
  headers["Content-Type"] = "application/json";
  return api("/api/settings" + path, { method: "POST", headers, body: JSON.stringify(payload) });
}

export const row = (symbol, title, sub, ...actions) =>
  h(
    "div",
    { class: "pref-row" },
    symbol,
    h("div", { class: "pref-name" }, h("b", {}, title), sub && h("small", {}, sub)),
    ...actions,
  );
export const group = (...items) => h("section", { class: "surface pref-group" }, ...items);
