import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Bind installed instructions to one local workspace across port changes.
// Publish only a port number. No database path, credentials or job metadata.
export function instanceId(database) {
  if (database === ":memory:") return undefined;
  return createHash("sha256").update(realpathSync(database)).digest("hex").slice(0, 16);
}

export function publishPort(id, port) {
  const dir = join(homedir(), ".parallax");
  const current = join(dir, id + ".port");
  const staged = join(dir, `.${randomUUID()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw Error();
    writeFileSync(staged, String(port) + "\n", { flag: "wx", mode: 0o600 });
    try {
      renameSync(staged, current);
    } catch (err) {
      unlinkSync(staged);
      throw err;
    }
    return () => {
      try {
        unlinkSync(current);
      } catch {
        // A missing address file must not prevent releasing the DB lock.
      }
    };
  } catch {
    console.warn("无法保存本机端口，变更端口后请在设置中更新 Parallax Skill。");
  }
}
