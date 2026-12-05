// Cross-platform Claude Code Router (CCR) path resolver and loopback RPC client.
// Completely isolated inside @uw/adapter-ccr; zero hardcoded machine paths.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { readJsonOr, redactClip } from "@uw/core";

export const CCR_CONTRACT = Object.freeze({
  product: "claude-code-router",
  verifiedVersion: "3.1.5",
  rpcPath: "/api/ccr/rpc",
  authHeader: "x-ccr-web-auth",
  tokenParam: "ccr_web_token",
  rpcMethods: Object.freeze(["getAppInfo", "getConfig", "probeProvider"]),
});

const envVal = (env, key) => {
  const v = env?.[key];
  return typeof v === "string" && v.trim() ? v.trim() : null;
};

/**
 * Resolve CCR's installed package directory without any hardcoded machine paths.
 * Precedence: explicit `installDir` > `UW_CCR_INSTALL_DIR` > `require.resolve` (when running in host env).
 */
export function resolveCcrInstallDir({
  env = process.env,
  installDir = null,
  allowNodeResolve = env === process.env,
} = {}) {
  if (installDir && String(installDir).trim()) return path.resolve(String(installDir).trim());
  const fromEnv = envVal(env, "UW_CCR_INSTALL_DIR");
  if (fromEnv) return path.resolve(fromEnv);
  if (!allowNodeResolve) return null;
  try {
    const req = createRequire(import.meta.url);
    return path.dirname(req.resolve("@musistudio/claude-code-router/package.json"));
  } catch {
    return null;
  }
}

/**
 * Resolve CCR's bundled gateway files relative to `installDir`.
 * Handles both nested (`node_modules/@the-next-ai/ai-gateway`) and hoisted layouts.
 */
export function resolveCcrBundlePaths(installDir) {
  if (!installDir) return null;
  const root = path.resolve(installDir);
  const nestedLib = path.join(root, "node_modules", "@the-next-ai", "ai-gateway");
  const hoistedLib = path.join(path.dirname(path.dirname(root)), "@the-next-ai", "ai-gateway");
  const gatewayLibDir = fs.existsSync(nestedLib)
    ? nestedLib
    : fs.existsSync(hoistedLib)
      ? hoistedLib
      : nestedLib;
  return {
    installDir: root,
    gatewayBundle: path.join(root, "dist", "main", "cli.js"),
    gatewayEntryBundle: path.join(root, "dist", "main", "next-ai-gateway.js"),
    gatewayLibDir,
    gatewayLibBundle: path.join(gatewayLibDir, "dist", "index.js"),
  };
}

export function readCcrInstalledVersion(installDir) {
  if (!installDir) return null;
  const pkg = readJsonOr(path.join(installDir, "package.json"), null);
  return typeof pkg?.version === "string" ? pkg.version : null;
}

export function readCcrGatewayLibVersion(gatewayLibDir) {
  if (!gatewayLibDir) return null;
  const pkg = readJsonOr(path.join(gatewayLibDir, "package.json"), null);
  return typeof pkg?.version === "string" ? pkg.version : null;
}

/**
 * Resolve CCR's configuration directory across Windows, macOS, and Linux.
 */
export function resolveCcrConfigDir({
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
} = {}) {
  const explicit = envVal(env, "CCR_INTERNAL_APP_DATA_DIR");
  if (explicit) return path.join(explicit, "claude-code-router");

  if (platform === "win32") {
    const base =
      envVal(env, "APPDATA") ??
      envVal(env, "LOCALAPPDATA") ??
      path.join(homedir, "AppData", "Roaming");
    return path.join(base, "claude-code-router");
  }
  if (platform === "darwin") {
    return path.join(homedir, "Library", "Application Support", "claude-code-router");
  }
  const xdg = envVal(env, "XDG_CONFIG_HOME") ?? path.join(homedir, ".config");
  return path.join(xdg, "claude-code-router");
}

/**
 * Resolve CCR's data directory (usage.sqlite, request-logs.sqlite).
 * Precedence: UW_CCR_DATA_DIR > CCR_INTERNAL_USER_DATA_DIR > configDir.
 */
export function resolveCcrDataDir(opts = {}) {
  const env = opts.env ?? process.env;
  const override = envVal(env, "UW_CCR_DATA_DIR") ?? envVal(env, "CCR_INTERNAL_USER_DATA_DIR");
  if (override) return path.resolve(override);
  return resolveCcrConfigDir(opts);
}

export function resolveCcrPaths(opts = {}) {
  const configDir = resolveCcrConfigDir(opts);
  const dataDir = resolveCcrDataDir(opts);
  return {
    configDir,
    dataDir,
    serviceFile: path.join(configDir, "service.json"),
    configFile: path.join(configDir, "config.json"),
    usageDb: path.join(dataDir, "usage.sqlite"),
    requestLogsDb: path.join(dataDir, "request-logs.sqlite"),
  };
}

/**
 * Parse `service.json` and extract loopback origin + auth token (never returned in logs).
 */
export function readCcrService(opts = {}) {
  const serviceFile = opts.serviceFile ?? resolveCcrPaths(opts).serviceFile;
  const doc = readJsonOr(serviceFile, null);
  if (!doc || typeof doc.url !== "string" || !doc.url.trim()) return null;
  try {
    const parsed = new URL(doc.url);
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
    if (!isLoopback) {
      throw new Error(`Refusing non-loopback CCR service URL host: ${host}`);
    }
    const token = parsed.searchParams.get("ccr_web_token") ?? doc.token ?? null;
    return {
      origin: parsed.origin,
      token,
      pid: Number.isInteger(doc.pid) ? doc.pid : null,
      serviceFile,
    };
  } catch (err) {
    throw new Error(`Invalid CCR service.json at ${serviceFile}: ${err.message}`);
  }
}

/**
 * Invoke CCR's loopback RPC endpoint (`POST {origin}/api/ccr/rpc`).
 */
export async function ccrRpc(
  method,
  params = {},
  { service = null, fetchImpl = globalThis.fetch, timeoutMs = 10_000, ...pathOpts } = {},
) {
  const svc = service ?? readCcrService(pathOpts);
  if (!svc) {
    throw new Error("CCR service.json not found — is Claude Code Router running?");
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("CCR RPC timeout")), timeoutMs);
  timer.unref?.();

  try {
    const headers = { "content-type": "application/json" };
    if (svc.token) headers["x-ccr-web-auth"] = svc.token;

    const res = await fetchImpl(`${svc.origin}/api/ccr/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({ method, params }),
      signal: ac.signal,
    });
    if (!res.ok) {
      const txt = redactClip(await res.text().catch(() => ""), 180);
      throw new Error(`CCR RPC '${method}' failed with HTTP ${res.status}: ${txt}`);
    }
    const json = await res.json();
    return Object.hasOwn(json ?? {}, "value") ? json.value : json;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lightweight reachability check against the local CCR gateway.
 */
export async function checkCcrHealth({
  service = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 3000,
  ...pathOpts
} = {}) {
  let svc;
  try {
    svc = service ?? readCcrService(pathOpts);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  if (!svc) {
    return { ok: false, reason: "CCR service.json not found" };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("health timeout")), timeoutMs);
  timer.unref?.();
  try {
    const headers = {};
    if (svc.token) headers["x-ccr-web-auth"] = svc.token;
    const res = await fetchImpl(`${svc.origin}/health`, { method: "GET", headers, signal: ac.signal });
    if (res.ok) return { ok: true, origin: svc.origin };
    // Fallback: some CCR builds answer 404 on /health but respond to /api/ccr/rpc
    if (res.status === 404) {
      const rpcRes = await fetchImpl(`${svc.origin}/api/ccr/rpc`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ method: "health", params: {} }),
        signal: ac.signal,
      });
      if (rpcRes.ok) return { ok: true, origin: svc.origin };
    }
    return { ok: false, origin: svc.origin, reason: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, origin: svc.origin, reason: redactClip(err?.message ?? String(err), 140) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe a single CCR RPC method while preserving the exact failure class:
 *   `ok`, `error` (method resolved and returned ok:false), `auth` (401/403),
 *   `timeout`, `refused`, `bad-body`, or `no-service`.
 */
export async function rpcProbe(
  method,
  args = [],
  { service = null, fetchImpl = globalThis.fetch, timeoutMs = 15_000, ...pathOpts } = {},
) {
  let svc = service;
  if (!svc) {
    try {
      svc = readCcrService(pathOpts);
    } catch {
      svc = null;
    }
  }
  if (!svc) return { ok: false, state: "no-service" };

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("CCR RPC probe timeout")), timeoutMs);
  timer.unref?.();

  let res;
  try {
    const headers = { "content-type": "application/json" };
    if (svc.token) headers[CCR_CONTRACT.authHeader] = svc.token;
    res = await fetchImpl(`${svc.origin}${CCR_CONTRACT.rpcPath}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ method, args }),
      signal: ac.signal,
    });
  } catch (err) {
    const name = String(err?.name ?? "");
    const timedOut = name === "TimeoutError" || name === "AbortError" || ac.signal.aborted;
    return {
      ok: false,
      state: timedOut ? "timeout" : "refused",
      detail: redactClip(err?.message ?? String(err), 100),
    };
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 401 || res.status === 403) {
    return { ok: false, state: "auth", status: res.status };
  }
  if (typeof res.json !== "function") {
    return res.ok
      ? { ok: true, state: "ok", status: res.status, value: null }
      : { ok: false, state: "bad-body", status: res.status };
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    return { ok: false, state: "bad-body", status: res.status };
  }
  if (body && body.ok === false) {
    return { ok: false, state: "error", status: res.status };
  }
  return { ok: true, state: "ok", status: res.status, value: body?.value ?? null };
}

/**
 * Probe CCR's required RPC method surface and compare running vs installed version.
 */
export async function probeCcrRpcSurface({
  service = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  installDir = null,
  env = process.env,
  ...pathOpts
} = {}) {
  let svc = service;
  if (!svc) {
    try {
      svc = readCcrService({ env, ...pathOpts });
    } catch {
      svc = null;
    }
  }
  if (!svc) return null;

  const methods = {};
  const states = {};
  let runningVersion = null;

  for (const m of CCR_CONTRACT.rpcMethods) {
    const r = await rpcProbe(m, m === "probeProvider" ? [null] : [], {
      service: svc,
      fetchImpl,
      timeoutMs,
    });
    states[m] = r.state;
    // `error` means the gateway ran the method and rejected the probe argument -> method exists.
    methods[m] = r.state === "ok" || r.state === "error";
    if (m === "getAppInfo" && r.ok && r.value && typeof r.value === "object") {
      runningVersion = typeof r.value.version === "string" ? r.value.version : null;
    }
  }

  const resolvedInstall = resolveCcrInstallDir({ env, installDir });
  return {
    methods,
    states,
    runningVersion,
    installedVersion: readCcrInstalledVersion(resolvedInstall),
  };
}
