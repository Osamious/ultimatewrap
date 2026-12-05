// DeepSeek Harness + pi-ai provider bridge.
//
// Translates `catalog-export.json` into `uw-<provider>` route descriptors and
// resolves API keys strictly on demand via @uw/core's cross-platform vault
// backend (`wincred`, `wsl-wincred`, `libsecret`, `keychain`, `file-enc`) or
// user-installed extension `credentialProviders` hooks.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createVaultBackend,
  loadConfig,
  loadHealthStore,
  summarizeProviderHealth,
  summarizeModelHealth,
  resolveUwHome,
  resolveVaultDir,
  validateExtraFields,
  uwPaths,
} from "@uw/core";
import { loadCatalogExport, defaultCatalogExportFile } from "./catalog-export.mjs";
import { UWDOCTOR_COMMAND_NAME, createUwDoctorCommandHandler } from "./tui-doctor.mjs";

export const PLUGIN_NAME = "uw-dsh-provider";

/** Map DSH catalog-export wire names to pi-ai API module identifiers. */
export const DSH_WIRE_TO_PI_AI = Object.freeze({
  openai: "openai-completions",
  responses: "openai-responses",
  anthropic: "anthropic-messages",
  gemini: "google-generative-ai",
});

/**
 * Resolve the DSH profiles directory (cross-platform, env-overridable via `DSH_HOME`).
 */
export function resolveDshProfileDir({
  profile = "tui",
  env = process.env,
  homedir = os.homedir(),
} = {}) {
  const base = env?.DSH_HOME && String(env.DSH_HOME).trim()
    ? path.resolve(String(env.DSH_HOME).trim())
    : path.join(homedir, ".dsh");
  return path.join(base, "profiles", profile);
}

/**
 * Group `catalog-export.json` records into `uw-<provider>` DSH route definitions,
 * optionally overlaying live cross-harness provider & model health from
 * `@uw/core`'s shared `provider-health.json`.
 */
export function buildDshProviderRoutes(
  catalogExport,
  { healthStore = null, nowMs = Date.now() } = {},
) {
  const records = Array.isArray(catalogExport?.records) ? catalogExport.records : [];
  const grouped = new Map();
  const providerHealthCache = new Map();

  for (const rec of records) {
    if (!rec?.provider || !rec?.model) continue;
    const routeId = `uw-${rec.provider}`;
    let entry = grouped.get(routeId);
    if (!entry) {
      validateExtraFields({
        provider: rec.provider,
        extraHeaders: rec.extraHeaders,
        extraBody: rec.extraBody,
        maxTokensParam: rec.maxTokensParam,
      });
      entry = {
        routeId,
        provider: rec.provider,
        wire: rec.wire,
        piAiApi: DSH_WIRE_TO_PI_AI[rec.wire] ?? "openai-completions",
        baseUrl: rec.baseUrl,
        credentialTarget: rec.credentialTarget,
        extraHeaders: rec.extraHeaders ?? null,
        extraBody: rec.extraBody ?? null,
        maxTokensParam: rec.maxTokensParam ?? "max_tokens",
        models: [],
      };
      grouped.set(routeId, entry);
    }

    let providerStatus = rec.providerStatus ?? "ok";
    let modelStatus = rec.modelStatus ?? "unknown";
    let liveSource = rec.liveSource ?? null;
    let liveSources = Array.isArray(rec.liveSources) ? [...rec.liveSources] : [];
    let liveAt = rec.liveAt ?? null;
    let ttftMs = rec.liveTtftMs ?? null;
    let tokPerSec = rec.liveTokPerSec ?? null;

    if (healthStore) {
      if (!providerHealthCache.has(rec.provider)) {
        providerHealthCache.set(
          rec.provider,
          summarizeProviderHealth(healthStore, rec.provider, { nowMs }),
        );
      }
      const ph = providerHealthCache.get(rec.provider);
      if (ph?.lastOutcome !== null) providerStatus = ph.providerStatus;

      const mh = summarizeModelHealth(healthStore, rec.provider, rec.model, { nowMs });
      if (mh.status !== "unknown") {
        modelStatus = mh.status;
        liveSource = mh.lastSource;
        liveSources = mh.sources;
        liveAt = mh.lastAt;
        if (mh.ttftMs !== null) ttftMs = mh.ttftMs;
        if (mh.tokPerSec !== null) tokPerSec = mh.tokPerSec;
      }
    }

    const effectiveStatus =
      modelStatus && modelStatus !== "unknown"
        ? modelStatus
        : rec.benchStatus ?? providerStatus ?? "ok";

    entry.models.push({
      id: rec.model,
      contextWindow: rec.contextWindow,
      maxOutputTokens: rec.maxOutputTokens,
      reasoning: rec.reasoning,
      toolTier: rec.toolTier,
      free: Boolean(rec.free),
      benchStatus: rec.benchStatus,
      providerStatus,
      modelStatus,
      effectiveStatus,
      liveSource,
      liveSources,
      liveAt,
      ttftMs,
      tokPerSec,
      display: rec.display ?? null,
    });
  }

  return Array.from(grouped.values()).sort((a, b) => a.routeId.localeCompare(b.routeId));
}

/**
 * Build a lazy, secret-safe credential resolver backed by `@uw/core`'s OS vault
 * backend plus optional local extension `credentialProviders` hooks.
 */
export function createVaultCredentialResolver({
  uwHome = resolveUwHome(),
  vaultDir = null,
  backend = null,
  extensionHost = null,
  env = process.env,
} = {}) {
  const cfg = loadConfig(uwHome);
  const resolvedVaultDir = resolveVaultDir({ env, vaultDir: vaultDir ?? cfg.vault?.dir });
  const vaultBackend =
    backend ??
    createVaultBackend({
      configured: cfg.vault?.backend ?? "auto",
      vaultDir: resolvedVaultDir,
      env,
    });

  const extProviders = new Map();
  for (const ext of extensionHost?.loaded ?? []) {
    for (const cp of ext.hooks?.credentialProviders ?? []) {
      if (cp?.provider && typeof cp.getCredential === "function") {
        extProviders.set(cp.provider, cp.getCredential);
      }
    }
  }

  return {
    backendName: vaultBackend.name,
    async resolve(route) {
      const extFn = extProviders.get(route.provider);
      if (extFn) {
        const res = await extFn({
          provider: route.provider,
          credentialTarget: route.credentialTarget,
          baseUrl: route.baseUrl,
        });
        if (res && typeof res.apiKey === "string") return res;
      }
      if (!route.credentialTarget) return null;
      const secret = vaultBackend.get(route.credentialTarget);
      if (secret === null || secret === "") return null;
      return {
        apiKey: secret,
        baseUrl: route.baseUrl,
        extraHeaders: route.extraHeaders ?? undefined,
      };
    },
    batchHas(targets) {
      const map = vaultBackend.batchGet(targets);
      const out = new Set();
      for (const [k, v] of Object.entries(map ?? {})) {
        if (typeof v === "string" && v.length > 0) out.add(k);
      }
      return out;
    },
  };
}

/**
 * Watch `catalog-export.json` and notify listeners on atomic replacement.
 */
export function watchCatalogExport(
  onReload,
  { exportFile = defaultCatalogExportFile(), healthFile = null, debounceMs = 150 } = {},
) {
  const dir = path.dirname(path.resolve(exportFile));
  const base = path.basename(path.resolve(exportFile));
  if (!fs.existsSync(dir)) return { close() {} };

  let timer = null;
  const watcher = fs.watch(dir, (_eventType, filename) => {
    if (filename && filename !== base) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const doc = loadCatalogExport(exportFile);
      if (doc) {
        const healthStore = healthFile ? loadHealthStore(healthFile) : null;
        onReload(buildDshProviderRoutes(doc, { healthStore }), doc);
      }
    }, debounceMs);
    timer.unref?.();
  });

  return {
    close() {
      if (timer) clearTimeout(timer);
      watcher.close();
    },
  };
}

/**
 * Cordis-compatible plugin descriptor for DSH registration without requiring
 * `@deepseek-ai/*` packages at install time.
 */
export function createCordisPlugin({
  uwHome = resolveUwHome(),
  exportFile = defaultCatalogExportFile(uwHome),
  healthFile = uwPaths(uwHome).healthFile,
  backend = null,
  extensionHost = null,
  observer = null,
  registerDoctorCommand = true,
  hasDshBin = undefined,
} = {}) {
  return {
    name: PLUGIN_NAME,
    apply(ctx) {
      const doc = loadCatalogExport(exportFile);
      const healthStore = healthFile ? loadHealthStore(healthFile) : null;
      const routes = doc ? buildDshProviderRoutes(doc, { healthStore }) : [];
      const credentials = createVaultCredentialResolver({ uwHome, backend, extensionHost });

      if (typeof ctx?.llm?.registerUwRoutes === "function") {
        ctx.llm.registerUwRoutes(routes, { credentials, observer });
      }

      let disposeDoctorCommand = null;
      if (registerDoctorCommand && typeof ctx?.commands?.register === "function") {
        disposeDoctorCommand = ctx.commands.register({
          name: UWDOCTOR_COMMAND_NAME,
          description: "Run UltimateWrap diagnostics (/uwdoctor [--json] [--profile-dir <dir>])",
          recordInput: false,
          handler: createUwDoctorCommandHandler({ uwHome, hasDshBin }),
        });
      }

      const watcher = watchCatalogExport((nextRoutes) => {
        if (typeof ctx?.llm?.updateUwRoutes === "function") {
          ctx.llm.updateUwRoutes(nextRoutes);
        }
      }, { exportFile, healthFile });

      const dispose = () => {
        watcher.close();
        observer?.dispose?.();
        if (typeof disposeDoctorCommand === "function") disposeDoctorCommand();
      };

      ctx?.on?.("dispose", dispose);

      return { routes, credentials, dispose };
    },
  };
}
