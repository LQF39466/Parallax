import { HttpError, readJSON, sendJSON } from "./util.js";
import { saveProvider, removeProvider } from "../settings.js";
import { refreshCatalog, settingsSummary } from "../catalog.js";
import { registerStorage } from "../storage.js";
import { registerRunPolicy } from "../run-policy.js";
import { installSkill, skillPreview, skillStatus } from "../skills.js";

// Settings affect the host machine. Require an explicit local UI request in
// addition to guardLocal's Host / Origin checks. Keep keys out of URLs and
// never propagate JSON parser messages containing parts of a malformed key.
export function settingsRoutes(add, scheduler, instance) {
  function route(method, path, handler) {
    add(method, "/api/settings" + path, async ({ req, res, params }) => {
      if (
        req.headers["x-llm-jobs"] !== "settings" ||
        (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")
      )
        throw new HttpError(403, "请从本地设置页操作");
      let body;
      if (method === "POST") {
        if (
          req.headers.origin !== "http://" + req.headers.host ||
          !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")
        )
          throw new HttpError(403, "请从本地设置页操作");
        try {
          body = await readJSON(req, 16384);
        } catch {
          throw new HttpError(400, "设置格式无效或内容过长");
        }
        if (!body || Array.isArray(body) || typeof body !== "object")
          throw new HttpError(400, "设置格式无效");
      }
      sendJSON(res, 200, await handler(params, body, { port: req.socket.localPort, instance }));
    });
  }
  registerStorage(route, scheduler);
  registerRunPolicy(route, scheduler);
  route("GET", "", settingsSummary);
  route("GET", "/skills", (_, __, local) => skillStatus(local));
  route("GET", "/skills/preview", (_, __, local) => skillPreview(local));
  route("POST", "/skills/:target", ({ target }, { version }, local) =>
    installSkill(target, { ...local, version }),
  );
  route("POST", "/providers/:provider", async ({ provider }, body) => {
    await saveProvider(provider, body);
    void refreshCatalog({ provider }).catch(() => {});
    return settingsSummary();
  });
  route("POST", "/providers/:provider/remove", async ({ provider }) => {
    await removeProvider(provider);
    return settingsSummary();
  });
  route("POST", "/refresh", async (_, body) => {
    const { provider } = body;
    if (provider !== undefined && !settingsSummary().providers.some((p) => p.id === provider))
      throw new HttpError(400, "未知平台");
    await refreshCatalog({ provider });
    return settingsSummary();
  });
}
