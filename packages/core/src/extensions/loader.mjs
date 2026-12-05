// Isolated local extension plugin host for `$UW_HOME/extensions/*`.
//
// Each extension directory contains either:
//   - `uw-extension.json` (manifest, optionally referencing a relative `entry` `.mjs` file)
//   - `uw-extension.mjs` (ESM manifest exporting `default` or named hook exports)
//
// Supported hooks:
//   - `healthProbes`: extra service health checks
//   - `credentialProviders`: synthetic/external credential providers for local relays
//   - `beforeRefresh`: lifecycle hooks invoked before a refresh pass
//   - `afterRefresh`: lifecycle hooks invoked after a refresh pass
//   - `trayItems`: extra status/tray items
//
// Isolation guarantee: a malformed, unreadable, throwing, or path-escaping extension
// is recorded in `errors` and never crashes core or blocks other extensions.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readJsonStrict } from "../util/atomic.mjs";
import { resolveUwHome, uwPaths } from "../config/paths.mjs";

export const SUPPORTED_HOOKS = Object.freeze([
  "healthProbes",
  "credentialProviders",
  "beforeRefresh",
  "afterRefresh",
  "trayItems",
]);

export const EXTENSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const JSON_MANIFEST = "uw-extension.json";
const MJS_MANIFEST = "uw-extension.mjs";

function emptyHooks() {
  return {
    healthProbes: [],
    credentialProviders: [],
    beforeRefresh: [],
    afterRefresh: [],
    trayItems: [],
  };
}

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function isInsideDir(baseDir, targetPath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function validateHookValue(hookName, raw) {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const item of items) {
    if (hookName === "beforeRefresh" || hookName === "afterRefresh") {
      if (typeof item !== "function") {
        throw new Error(`hook "${hookName}" entries must be functions`);
      }
      out.push(item);
    } else if (hookName === "healthProbes") {
      if (
        typeof item !== "function" &&
        !(isPlainObject(item) && (typeof item.probe === "function" || typeof item.url === "string"))
      ) {
        throw new Error(
          'hook "healthProbes" entries must be functions or objects with a `probe` function or `url` string',
        );
      }
      out.push(item);
    } else if (hookName === "credentialProviders") {
      if (
        typeof item !== "function" &&
        !(isPlainObject(item) && typeof item.resolve === "function")
      ) {
        throw new Error(
          'hook "credentialProviders" entries must be functions or objects with a `resolve` function',
        );
      }
      out.push(item);
    } else if (hookName === "trayItems") {
      if (typeof item !== "function" && !isPlainObject(item)) {
        throw new Error('hook "trayItems" entries must be functions or plain objects');
      }
      out.push(item);
    }
  }
  return out;
}

function extractHooks(source) {
  const hooks = emptyHooks();
  if (!isPlainObject(source)) return hooks;

  // Accept hooks either nested under `source.hooks` or at the top level of the manifest/module.
  const nested = source.hooks;
  if (nested !== undefined && !isPlainObject(nested)) {
    throw new Error("manifest `hooks` field must be an object");
  }
  if (nested) {
    for (const key of Object.keys(nested)) {
      if (!SUPPORTED_HOOKS.includes(key)) {
        throw new Error(`unsupported hook "${key}"; supported: ${SUPPORTED_HOOKS.join(", ")}`);
      }
    }
  }
  for (const hookName of SUPPORTED_HOOKS) {
    const fromTop = validateHookValue(hookName, source[hookName]);
    const fromNested = nested ? validateHookValue(hookName, nested[hookName]) : [];
    hooks[hookName] = [...fromTop, ...fromNested];
  }
  return hooks;
}

async function importExtensionModule(filePath, { cacheBust = false } = {}) {
  const url = pathToFileURL(filePath).href;
  const spec = cacheBust ? `${url}?t=${Date.now()}-${Math.random().toString(36).slice(2)}` : url;
  return import(spec);
}

/**
 * Discover and load local UW extensions from `$UW_HOME/extensions/*`.
 *
 * Options:
 *   - `uwHome`: override `$UW_HOME`
 *   - `extensionsDir`: explicit extensions root directory (overrides `uwPaths(uwHome).extensionsDir`)
 *   - `config`: full UW config object (reads `config.extensions.{enabled, allow}`)
 *   - `cacheBust`: append a query nonce when importing `.mjs` files (useful in tests/reloads)
 *
 * Returns `{ loaded, errors, hooks }`.
 */
export async function loadExtensions({
  uwHome = resolveUwHome(),
  extensionsDir = null,
  config = null,
  cacheBust = false,
} = {}) {
  const extCfg = config?.extensions ?? { enabled: true, allow: [] };
  const hooks = emptyHooks();

  if (extCfg.enabled === false) {
    return { loaded: [], errors: [], hooks };
  }

  const allowList = Array.isArray(extCfg.allow) ? extCfg.allow : [];
  const allowSet = allowList.length > 0 ? new Set(allowList) : null;

  const rootDir = extensionsDir ? path.resolve(extensionsDir) : uwPaths(uwHome).extensionsDir;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return { loaded: [], errors: [], hooks };
    return {
      loaded: [],
      errors: [{ id: null, dir: rootDir, error: `Cannot read extensions directory: ${err?.message ?? String(err)}` }],
      hooks,
    };
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  const loaded = [];
  const errors = [];
  const seenIds = new Set();

  for (const dirent of entries) {
    const extDir = path.join(rootDir, dirent.name);
    let isDir = dirent.isDirectory();
    if (!isDir && dirent.isSymbolicLink()) {
      try {
        isDir = fs.statSync(extDir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;

    const jsonManifestPath = path.join(extDir, JSON_MANIFEST);
    const mjsManifestPath = path.join(extDir, MJS_MANIFEST);
    const hasJson = fs.existsSync(jsonManifestPath);
    const hasMjs = !hasJson && fs.existsSync(mjsManifestPath);
    if (!hasJson && !hasMjs) continue;

    let candidateId = dirent.name;
    try {
      let manifest = null;
      let manifestPath = hasJson ? jsonManifestPath : mjsManifestPath;

      if (hasJson) {
        const raw = readJsonStrict(jsonManifestPath);
        if (!isPlainObject(raw)) {
          throw new Error(`${JSON_MANIFEST} must contain a JSON object`);
        }
        candidateId = raw.id !== undefined ? String(raw.id) : dirent.name;
        if (!EXTENSION_ID_RE.test(candidateId)) {
          throw new Error(`invalid extension id ${JSON.stringify(candidateId)}`);
        }
        // Check allowlist BEFORE executing any extension code (`entry`).
        if (allowSet && !allowSet.has(candidateId)) continue;

        let entryExports = {};
        if (raw.entry !== undefined && raw.entry !== null) {
          if (typeof raw.entry !== "string" || raw.entry.trim() === "") {
            throw new Error("manifest `entry` must be a non-empty relative path string");
          }
          const resolvedEntry = path.resolve(extDir, raw.entry);
          if (!isInsideDir(extDir, resolvedEntry)) {
            throw new Error(`manifest entry escapes extension directory: ${raw.entry}`);
          }
          if (!fs.existsSync(resolvedEntry)) {
            throw new Error(`manifest entry file not found: ${raw.entry}`);
          }
          const mod = await importExtensionModule(resolvedEntry, { cacheBust });
          entryExports = isPlainObject(mod?.default) ? { ...mod, ...mod.default } : { ...mod };
        }

        manifest = {
          ...entryExports,
          ...raw,
          hooks: isPlainObject(entryExports.hooks) || isPlainObject(raw.hooks)
            ? { ...(isPlainObject(entryExports.hooks) ? entryExports.hooks : {}), ...(isPlainObject(raw.hooks) ? raw.hooks : {}) }
            : undefined,
        };
      } else {
        // For `.mjs`-only manifests, enforce allowlist on directory name before importing
        // so non-allowlisted extension code is never executed.
        if (allowSet && !allowSet.has(dirent.name)) continue;

        const mod = await importExtensionModule(mjsManifestPath, { cacheBust });
        const exported = isPlainObject(mod?.default) ? { ...mod, ...mod.default } : { ...mod };
        candidateId = exported.id !== undefined ? String(exported.id) : dirent.name;
        if (!EXTENSION_ID_RE.test(candidateId)) {
          throw new Error(`invalid extension id ${JSON.stringify(candidateId)}`);
        }
        if (allowSet && !allowSet.has(candidateId)) continue;
        manifest = exported;
      }

      if (seenIds.has(candidateId)) {
        throw new Error(`duplicate extension id ${JSON.stringify(candidateId)}`);
      }

      const extHooks = extractHooks(manifest);
      const record = {
        id: candidateId,
        name: typeof manifest.name === "string" && manifest.name.trim() ? manifest.name : candidateId,
        version: typeof manifest.version === "string" ? manifest.version : "0.0.0",
        description: typeof manifest.description === "string" ? manifest.description : "",
        dir: extDir,
        manifestPath,
        hooks: extHooks,
      };

      seenIds.add(candidateId);
      loaded.push(record);
      for (const hookName of SUPPORTED_HOOKS) {
        for (const item of extHooks[hookName]) {
          hooks[hookName].push({ extensionId: candidateId, item });
        }
      }
    } catch (err) {
      errors.push({
        id: candidateId,
        dir: extDir,
        error: err?.message ?? String(err),
      });
    }
  }

  return { loaded, errors, hooks };
}

/**
 * Safely invoke all registered entries for `hookName` on a loaded extension host.
 * Sync throws and async rejections from any extension are caught and returned in
 * `errors` so a misbehaving extension never crashes core.
 */
export async function runHook(host, hookName, context = {}) {
  if (!SUPPORTED_HOOKS.includes(hookName)) {
    throw new Error(`Unsupported hook "${hookName}"`);
  }
  const entries = host?.hooks?.[hookName] ?? [];
  const results = [];
  const errors = [];

  for (const { extensionId, item } of entries) {
    try {
      let value;
      if (typeof item === "function") {
        value = await item(context);
      } else if (hookName === "healthProbes" && typeof item.probe === "function") {
        value = await item.probe(context);
      } else if (hookName === "credentialProviders" && typeof item.resolve === "function") {
        value = await item.resolve(context);
      } else {
        value = item;
      }
      results.push({ extensionId, value });
    } catch (err) {
      errors.push({ extensionId, error: err?.message ?? String(err) });
    }
  }

  return { results, errors };
}
