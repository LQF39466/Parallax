import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const targets = [
  { id: "codex", name: "Codex", base: ".agents/skills" },
  { id: "claude", name: "Claude Code", base: ".claude/skills" },
  { id: "antigravity", name: "Antigravity", base: ".gemini/config/skills" },
];
const slug = "parallax";
const source = fileURLToPath(new URL(`../skills/${slug}/SKILL.md`, import.meta.url));
const maxSkillBytes = 65536;
const marker = "\n<!-- parallax:managed:sha256=";
const describe = ({ id, name, base }, status) => ({ id, name, path: `~/${base}/${slug}`, status });

// Keep the ownership marker and content together across atomic updates.
// A local edit invalidates the marker and must be preserved.
const digest = (body) => createHash("sha256").update(body).digest("hex");
const managed = (body, version = digest(body)) => body + marker + version + " -->\n";

function connection(port, instance) {
  // Use the listening socket, never a Host header or browser-supplied URL.
  const origin = "http://127.0.0.1:" + port;
  if (!instance) return "使用 `" + origin + "`，先查 `GET /api/status`，核对 `service=parallax`。";
  return [
    "读取 `~/.parallax/" + instance + ".port` 的端口，连接 `http://127.0.0.1:{端口}`。",
    "文件不可用时尝试 `" + origin + "`。",
    "先查 `GET /api/status`，核对 `service=parallax` 和 `instance=" + instance + "`。",
  ].join("");
}

// Preview only the bundled file, never an agent's installed copy or a
// user-supplied path. Installation writes these exact bytes, marker included.
export async function skillPreview({ port = 3210, instance } = {}) {
  try {
    if ((await realpath(source)) !== source) throw Error();
    const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxSkillBytes) throw Error();
      const template = await file.readFile("utf8");
      const parts = template.split(/<!-- \/?parallax:connection -->/);
      if (parts.length !== 3) throw Error();
      const body = parts[0] + connection(port, instance) + parts[2];
      const version = digest(body);
      const markdown = managed(body, version);
      const bytes = Buffer.byteLength(markdown);
      if (bytes > maxSkillBytes) throw Error();
      return { filename: "SKILL.md", markdown, bytes, version };
    } finally {
      await file.close();
    }
  } catch {
    throw Error("无法读取内置 SKILL.md");
  }
}

async function inspect(target, wanted, createParents = false) {
  let dir = os.homedir();
  if (!(await lstat(dir)).isDirectory()) return "conflict";
  for (const component of [...target.base.split("/"), slug]) {
    dir = join(dir, component);
    let info;
    try {
      info = await lstat(dir);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      if (!createParents || component === slug) return "missing";
      await mkdir(dir, { mode: 0o700 });
      info = await lstat(dir);
    }
    if (!info.isDirectory()) return "conflict"; // lstat rejects symlinked parents too.
  }

  const entries = await readdir(dir);
  if (entries.length !== 1 || entries[0] !== "SKILL.md") return "conflict";
  const file = join(dir, "SKILL.md");
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > maxSkillBytes) return "conflict";
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const installed = await handle.readFile("utf8");
    if (installed === wanted) return "installed";
    const index = installed.lastIndexOf(marker);
    return index > 0 && installed === managed(installed.slice(0, index)) ? "update" : "conflict";
  } finally {
    await handle.close();
  }
}

export async function skillStatus(local) {
  const { markdown: wanted } = await skillPreview(local);
  return Promise.all(targets.map(async (t) => describe(t, await inspect(t, wanted).catch(() => "conflict"))));
}

export async function installSkill(id, { version, ...local } = {}) {
  const target = targets.find((t) => t.id === id);
  if (!target) throw Error("未知安装目标");
  const { markdown: wanted, version: current } = await skillPreview(local);
  if (version !== undefined && current !== version) throw Error("Skill 已更新，请重新预览后安装");
  const parent = join(os.homedir(), target.base);
  const dir = join(parent, slug);
  const file = join(dir, "SKILL.md");
  const options = { flag: "wx", mode: 0o600 };
  const conflict = "安装目录冲突，请核对现有文件和符号链接";
  try {
    const status = await inspect(target, wanted, true);
    if (status === "conflict") throw Error(conflict);
    if (status === "missing") {
      await mkdir(dir, { mode: 0o700 });
      await writeFile(file, wanted, options);
    } else if (status === "update") {
      const staging = join(parent, `.${slug}-${randomUUID()}.tmp`);
      await writeFile(staging, wanted, options);
      try {
        if ((await inspect(target, wanted)) !== "update") throw Error(conflict);
        await rename(staging, file);
      } catch (error) {
        await unlink(staging);
        throw error;
      }
    }
    return describe(target, "installed");
  } catch (error) {
    if (error.message === conflict || error.code === "EEXIST") throw Error(conflict);
    throw Error("安装失败，请检查目录权限和磁盘空间");
  }
}
