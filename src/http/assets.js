import { readFile, stat } from "node:fs/promises";
import { familyIcons } from "../../public/families.js";

const PUBLIC = new URL("../../public/", import.meta.url);
const JS = "text/javascript; charset=utf-8";
const CSS = "text/css; charset=utf-8";
const SVG = "image/svg+xml";
// Only declared assets can be served. Never resolve a request as a file path.
const files = new Map([
  ["/", [new URL("index.html", PUBLIC), "text/html; charset=utf-8"]],
  ["/mark.svg", [new URL("mark.svg", PUBLIC), SVG]],
  ["/marked.js", [new URL(import.meta.resolve("marked")), JS]],
  ["/liquid-glass.css", [new URL(import.meta.resolve("@dpawlikowski/liquid-glass/css")), CSS]],
]);

function assets(type, suffix, names) {
  for (const name of names) {
    const file = name + "." + suffix;
    files.set("/" + file, [new URL(file, PUBLIC), type]);
  }
}
assets(JS, "js", [
  "app",
  "overview",
  "finder",
  "authorize",
  "spending",
  "monitor",
  "shared-budget",
  "ui",
  "items",
  "inspector",
  "billing",
  "analytics",
  "motion",
  "families",
  "catalog",
  "settings",
  "skill-preview",
  "preferences",
  "notifications",
  "storage",
  "tasks",
  "task-menu",
  "intervention",
]);
assets(CSS, "css", [
  "style",
  "overview",
  "finder",
  "authorize",
  "analytics",
  "inspector",
  "motion",
  "catalog",
  "billing",
  "settings",
  "intervention",
  "notifications",
  "storage",
  "tasks",
]);
for (const slug of familyIcons) {
  const file = new URL(import.meta.resolve(`@lobehub/icons-static-svg/icons/${slug}.svg`));
  files.set(`/icons/${slug}.svg`, [file, SVG]);
}

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

export async function serveStatic(req, res, pathname) {
  const asset = files.get(pathname);
  if (!asset) return false;
  const [file, type] = asset;
  const { mtimeMs, size } = await stat(file);
  const etag = `W/"${size}-${mtimeMs}"`;
  const headers = { "Content-Security-Policy": CSP, "Cache-Control": "private, no-cache", ETag: etag };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers).end();
  } else {
    const body = await readFile(file);
    res.writeHead(200, { ...headers, "Content-Type": type, "Content-Length": body.length }).end(body);
  }
  return true;
}
