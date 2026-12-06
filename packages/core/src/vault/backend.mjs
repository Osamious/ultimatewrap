// Cross-platform vault backend selector and WSL path conversion helpers.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { createWinCredBackend } from "./backends/wincred.mjs";
import { createLibsecretBackend } from "./backends/libsecret.mjs";
import { createKeychainBackend } from "./backends/keychain.mjs";
import { createFileEncBackend } from "./backends/file-enc.mjs";

export const CREDENTIAL_PREFIX = "LLMKEY:";

export function credentialTarget(id) {
  const s = String(id ?? "").trim();
  if (!s) throw new Error("Credential id must be a non-empty string");
  return s.startsWith(CREDENTIAL_PREFIX) ? s : `${CREDENTIAL_PREFIX}${s}`;
}

/**
 * Detect whether the current runtime is Windows Subsystem for Linux (WSL).
 */
export function detectWsl({
  platform = process.platform,
  env = process.env,
  readProcVersion = () => {
    try {
      return fs.readFileSync("/proc/version", "utf8");
    } catch {
      return "";
    }
  },
} = {}) {
  if (platform !== "linux") return false;
  if (env?.WSL_DISTRO_NAME || env?.WSL_INTEROP) return true;
  return /microsoft/i.test(String(readProcVersion() ?? ""));
}

/**
 * Convert a WSL `/mnt/<drive>/...` path into a Windows `<DRIVE>:\...` path.
 * Leaves already-Windows paths or non-`/mnt/<drive>` paths unchanged.
 */
export function toWindowsPath(p) {
  const s = String(p ?? "");
  const m = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(s);
  if (!m) return s;
  const drive = m[1].toUpperCase();
  const rest = (m[2] ?? "").replace(/\//g, "\\");
  return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
}

/**
 * Convert a Windows `<DRIVE>:\...` path into a WSL `/mnt/<drive>/...` path.
 * Leaves POSIX paths unchanged.
 */
export function fromWindowsPath(p) {
  const s = String(p ?? "");
  const m = /^([a-zA-Z]):[\\/](.*)$/.exec(s);
  if (!m) return s;
  const drive = m[1].toLowerCase();
  const rest = m[2].replace(/\\/g, "/");
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

const WSL_UNC_RE = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i;
const WIN_DRIVE_RE = /^([a-zA-Z]):[\\/](.*)$/;
const WSL_MNT_RE = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/;

/**
 * Translate a potentially cross-platform (Windows / WSL / POSIX) path into a
 * path usable by the current host runtime.
 *
 * Returns `{ path, reachable, converted, reason? }`.
 * - On Windows: `/mnt/<drive>/...` -> `<DRIVE>:\...`; `\\wsl.localhost\...` stays usable;
 *   bare POSIX paths like `/home/...` are marked unreachable rather than rewritten to `C:\home\...`.
 * - Inside WSL: `<DRIVE>:\...` -> `/mnt/<drive>/...`; `\\wsl.localhost\<currentDistro>\...` -> `/...`.
 * - On native Linux/macOS: Windows drive and WSL UNC paths are marked unreachable.
 */
export function resolveHostPath(
  rawPath,
  {
    platform = process.platform,
    env = process.env,
    isWsl = detectWsl({ platform, env }),
  } = {},
) {
  const s = String(rawPath ?? "").trim();
  if (!s) return { path: null, reachable: false, converted: false, reason: "empty" };

  if (platform === "win32") {
    if (WSL_MNT_RE.test(s)) {
      return { path: toWindowsPath(s), reachable: true, converted: true };
    }
    if (WSL_UNC_RE.test(s) || WIN_DRIVE_RE.test(s)) {
      return { path: s, reachable: true, converted: false };
    }
    if (s.startsWith("/")) {
      return { path: null, reachable: false, converted: false, reason: "posix-path-on-windows" };
    }
    return { path: s, reachable: true, converted: false };
  }

  if (platform === "linux" && isWsl) {
    if (WIN_DRIVE_RE.test(s)) {
      return { path: fromWindowsPath(s), reachable: true, converted: true };
    }
    const unc = WSL_UNC_RE.exec(s);
    if (unc) {
      const distro = unc[1];
      const rest = (unc[2] ?? "").replace(/\\/g, "/");
      const currentDistro = env?.WSL_DISTRO_NAME ? String(env.WSL_DISTRO_NAME).trim() : null;
      if (currentDistro && distro.toLowerCase() === currentDistro.toLowerCase()) {
        return { path: rest ? `/${rest}` : "/", reachable: true, converted: true };
      }
      return { path: null, reachable: false, converted: false, reason: "other-wsl-distro" };
    }
    return { path: s, reachable: true, converted: false };
  }

  // Native POSIX (macOS or non-WSL Linux)
  if (WIN_DRIVE_RE.test(s) || WSL_UNC_RE.test(s)) {
    return { path: null, reachable: false, converted: false, reason: "windows-path-on-posix" };
  }
  return { path: s, reachable: true, converted: false };
}

function defaultHasCommand(cmd) {
  const probe = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(probe, [cmd], { stdio: "ignore" });
  return res.status === 0;
}

/**
 * Resolve the concrete secret backend name for the current platform.
 */
export function resolveBackendName({
  configured = "auto",
  platform = process.platform,
  isWsl = detectWsl({ platform }),
  hasCommand = defaultHasCommand,
} = {}) {
  if (configured && configured !== "auto") return configured;
  if (platform === "win32") return "wincred";
  if (platform === "darwin") return "keychain";
  if (platform === "linux") {
    if (isWsl && hasCommand("powershell.exe")) return "wsl-wincred";
    if (hasCommand("secret-tool")) return "libsecret";
    return "file-enc";
  }
  return "file-enc";
}

/**
 * Instantiate the requested or auto-detected cross-platform vault backend.
 */
export function createVaultBackend(opts = {}) {
  const name = resolveBackendName(opts);
  switch (name) {
    case "wincred":
      return createWinCredBackend({ ...opts, name: "wincred", command: opts.command ?? "powershell" });
    case "wsl-wincred":
      return createWinCredBackend({ ...opts, name: "wsl-wincred", command: opts.command ?? "powershell.exe" });
    case "libsecret":
      return createLibsecretBackend(opts);
    case "keychain":
      return createKeychainBackend(opts);
    case "file-enc":
      return createFileEncBackend(opts);
    default:
      throw new Error(`Unsupported vault backend: ${name}`);
  }
}

/**
 * Create a lazy, cached credential lookup function backed by a single `batchGet`
 * prefetch across `candidateTargets` (falling back to `.get()` when a backend
 * lacks `batchGet` or when a target outside `candidateTargets` is requested).
 *
 * Security: credentials live only in the closure's ephemeral Map for the lifetime
 * of the calling operation and are never serialized or logged.
 */
export function createCredentialLookup(getBackend, candidateTargets = []) {
  const uniqueTargets = Array.from(
    new Set(Array.from(candidateTargets ?? [], (t) => String(t ?? "").trim()).filter(Boolean)),
  );
  let cache = null;

  function ensurePrefetched() {
    if (cache !== null) return cache;
    const next = new Map();
    if (uniqueTargets.length > 0) {
      const backend = typeof getBackend === "function" ? getBackend() : getBackend;
      if (typeof backend?.batchGet === "function") {
        const map = backend.batchGet(uniqueTargets) ?? {};
        for (const target of uniqueTargets) {
          const present =
            Object.prototype.hasOwnProperty.call(map, target) &&
            map[target] !== undefined &&
            map[target] !== null;
          next.set(target, present ? String(map[target]) : null);
        }
      } else if (typeof backend?.get === "function") {
        for (const target of uniqueTargets) {
          next.set(target, backend.get(target));
        }
      }
    }
    cache = next;
    return cache;
  }

  return function lookupCredential(target) {
    const key = String(target ?? "").trim();
    if (!key) return null;
    const map = ensurePrefetched();
    if (map.has(key)) return map.get(key);
    const backend = typeof getBackend === "function" ? getBackend() : getBackend;
    const val = typeof backend?.get === "function" ? backend.get(key) : null;
    map.set(key, val);
    return val;
  };
}
