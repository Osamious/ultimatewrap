// macOS Keychain backend using `/usr/bin/security`.
// Writes use `security -i` interactive mode over stdin so secrets never appear in argv.
import { spawnSync } from "node:child_process";

const SERVICE_NAME = "ultimatewrap";

function defaultRunner(cmd, args, opts) {
  return spawnSync(cmd, args, opts);
}

function escapeInteractiveArg(val) {
  return `"${String(val).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function createKeychainBackend({
  command = "security",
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
      throw new Error(`keychain backend failed to invoke ${command}: ${res.error.message}`);
    }
    return res;
  }

  return {
    name: "keychain",
    get(target) {
      const res = run(["find-generic-password", "-s", SERVICE_NAME, "-a", String(target), "-w"]);
      if (res.status !== 0) return null;
      return String(res.stdout ?? "").replace(/\r?\n$/, "");
    },
    set(target, secret) {
      const line = `add-generic-password -U -s ${escapeInteractiveArg(SERVICE_NAME)} -a ${escapeInteractiveArg(target)} -w ${escapeInteractiveArg(secret)}\n`;
      const res = run(["-i"], line);
      if (res.status !== 0) {
        throw new Error(`keychain store failed with status ${res.status}`);
      }
    },
    delete(target) {
      const res = run(["delete-generic-password", "-s", SERVICE_NAME, "-a", String(target)]);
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
