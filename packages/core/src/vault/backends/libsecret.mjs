// Freedesktop Secret Service / GNOME Keyring backend (`secret-tool`).
// Secrets are passed strictly via stdin to `secret-tool store`, never argv.
import { spawnSync } from "node:child_process";

const SERVICE_ATTR = "ultimatewrap";

function defaultRunner(cmd, args, opts) {
  return spawnSync(cmd, args, opts);
}

export function createLibsecretBackend({
  command = "secret-tool",
  runCommand = defaultRunner,
  timeoutMs = 10_000,
} = {}) {
  function run(args, input = undefined) {
    const res = runCommand(command, args, {
      input,
      encoding: "utf8",
      timeout: timeoutMs,
    });
    if (res.error) {
      throw new Error(`libsecret backend failed to invoke ${command}: ${res.error.message}`);
    }
    return res;
  }

  return {
    name: "libsecret",
    get(target) {
      const res = run(["lookup", "service", SERVICE_ATTR, "target", String(target)]);
      if (res.status !== 0) return null;
      return String(res.stdout ?? "").replace(/\r?\n$/, "");
    },
    set(target, secret) {
      const res = run(
        ["store", "--label", `UltimateWrap ${target}`, "service", SERVICE_ATTR, "target", String(target)],
        String(secret),
      );
      if (res.status !== 0) {
        throw new Error(`libsecret store failed with status ${res.status}`);
      }
    },
    delete(target) {
      const res = run(["clear", "service", SERVICE_ATTR, "target", String(target)]);
      return res.status === 0;
    },
    has(target) {
      return this.get(target) !== null;
    },
    batchGet(targets) {
      const out = {};
      for (const t of targets ?? []) {
        const val = this.get(String(t));
        if (val !== null) out[String(t)] = val;
      }
      return out;
    },
  };
}
