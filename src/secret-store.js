import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Use absolute tool paths and pipes. Do not pass provider keys in argv, the
// child's environment, diagnostics or temporary files.
function run(file, args, input = "", allowMissing = false) {
  const env = { PATH: "/usr/bin:/bin" };
  for (const name of ["HOME", "TMPDIR", "LANG", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"])
    if (process.env[name]) env[name] = process.env[name];
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { env, timeout: 30_000, maxBuffer: 2 ** 20 }, (error, out, err) => {
      if (!error) resolve(out);
      else if (allowMissing && error.code === 1 && !err && !out) resolve("");
      else reject(Error("系统密钥库不可用"));
    });
    child.stdin.on("error", () => reject(Error("系统密钥库不可用")));
    child.stdin.end(input);
  });
}

// Only persistent databases have a corresponding system vault.
export function systemVault(dbPath) {
  if (dbPath === ":memory:") return null;
  const account = createHash("sha256").update(resolve(dbPath)).digest("hex");
  if (process.platform === "darwin") {
    const script = fileURLToPath(new URL("./keychain.swift", import.meta.url));
    const invoke = (action, input) => run("/usr/bin/swift", [script, action, account], input);
    return {
      storage: "keychain",
      async read() {
        // Avoid launching the developer tools installer on machines without Swift.
        await run("/usr/bin/xcode-select", ["-p"]);
        return invoke("read");
      },
      write: (data) => invoke(data ? "write" : "clear", data),
    };
  }
  if (process.platform === "linux") {
    const file = "/usr/bin/secret-tool";
    const attrs = ["application", "LLM-Req", "account", account];
    return {
      storage: "secret-service",
      read: () => run(file, ["lookup", ...attrs], "", true),
      write: (data) =>
        run(file, data ? ["store", "--label=LLM-Req providers", ...attrs] : ["clear", ...attrs], data),
    };
  }
  return null;
}
