// `uw status [--json]`
import fs from "node:fs";
import {
  loadConfig,
  resolveBackendName,
  resolvePrimaryTransport,
  loadVaultMetadata,
  loadCatalog,
  loadInventory,
  loadBenchStore,
  loadHealthStore,
  summarizeProviderHealth,
  buildLiveModelStatusIndex,
  readCompiledPolicy,
  loadAllHarnessPolicies,
  detectPolicyPreset,
  getPolicyPreset,
  loadExtensions,
  readJsonOr,
  uwPaths,
} from "@uw/core";

export async function cmdStatus({ ctx }) {
  const paths = uwPaths(ctx.uwHome);
  const hasConfig = fs.existsSync(paths.configFile);
  const cfg = loadConfig(ctx.uwHome);
  const backendName = resolveBackendName({ configured: cfg.vault.backend });
  let primaryTransport = null;
  try {
    primaryTransport = resolvePrimaryTransport(cfg);
  } catch (err) {
    primaryTransport = `error: ${err.message}`;
  }

  const meta = loadVaultMetadata(ctx.vaultDir);
  let catalog = null;
  try {
    if (fs.existsSync(paths.catalogModelsFile)) catalog = loadCatalog(paths.catalogModelsFile);
  } catch {
    catalog = null;
  }
  const inv = loadInventory(paths.inventoryFile);
  const bench = loadBenchStore(paths.benchFile);
  const health = loadHealthStore(paths.healthFile);
  const policy = readCompiledPolicy(ctx.uwHome);
  const allPolicies = loadAllHarnessPolicies(ctx.uwHome, { config: cfg });
  const dshCompiledPolicy = readCompiledPolicy(ctx.uwHome, { harness: "dsh" });
  const lastRefresh = readJsonOr(paths.refreshStateFile, null);
  const extHost = await loadExtensions({ uwHome: ctx.uwHome, config: cfg });

  const nowMs = ctx.now().getTime();
  const providerHealth = {};
  for (const name of Object.keys(meta.providers)) {
    providerHealth[name] = summarizeProviderHealth(health, name, { nowMs });
  }
  const modelHealth = buildLiveModelStatusIndex(health, { nowMs });
  const liveModelValues = Object.values(modelHealth);
  const liveSources = Array.from(
    new Set(liveModelValues.flatMap((m) => m.sources ?? [])),
  ).sort();
  const coolingModels = liveModelValues.filter((m) => m.cooldownUntil !== null).length;

  const data = {
    uwHome: ctx.uwHome,
    vaultDir: ctx.vaultDir,
    configured: hasConfig,
    adapters: cfg.adapters,
    dshProfileDirs: cfg.dsh?.profileDirs ?? [],
    vaultBackend: backendName,
    primaryTransport,
    providers: Object.keys(meta.providers).length,
    keys: meta.keys.length,
    catalogModels: catalog?.models?.length ?? 0,
    inventoryModels: inv?.models?.length ?? 0,
    benchRecords: Object.keys(bench?.records ?? {}).length,
    policyEligible: policy?.counts?.eligible ?? Object.keys(policy?.models ?? {}).length,
    dshPolicyEligible:
      dshCompiledPolicy?.counts?.eligible ?? Object.keys(dshCompiledPolicy?.models ?? {}).length,
    policies: {
      default: allPolicies.default,
      harnesses: allPolicies.harnesses,
      explicit: allPolicies.explicit,
    },
    schedule: cfg.schedule,
    extensions: {
      loaded: extHost.loaded.map((e) => e.id),
      errors: extHost.errors.length,
    },
    lastRefreshAt: lastRefresh?.finishedAt ?? null,
    providerHealth,
    liveModels: {
      observed: liveModelValues.length,
      coolingDown: coolingModels,
      sources: liveSources,
    },
    modelHealth,
  };

  const dshPol = allPolicies.harnesses.dsh;
  const dshPreset = getPolicyPreset(detectPolicyPreset(dshPol))?.label ?? "Custom";
  const lines = [
    `UltimateWrap Status`,
    `  UW Home:       ${data.uwHome}${hasConfig ? "" : " (using defaults — run `uw init`)"}`,
    `  Vault Dir:     ${data.vaultDir} (backend: ${data.vaultBackend})`,
    `  Adapters:      ${data.adapters.join(", ") || "(none)"} (primary transport: ${data.primaryTransport})`,
    ...(data.dshProfileDirs.length
      ? [`  DSH Profiles:  ${data.dshProfileDirs.join(", ")}`]
      : []),
    `  DSH Policy:    ${dshPreset} (${dshPol.mode} / ${dshPol.source} / ${dshPol.ctx})${allPolicies.explicit.dsh ? "" : " [default]"}`,
    `  Providers:     ${data.providers} provider(s), ${data.keys} key(s)`,
    `  Catalog:       ${data.catalogModels} public model(s), ${data.inventoryModels} inventory model(s)`,
    `  Bench/Policy:  ${data.benchRecords} bench record(s), ${data.policyEligible} policy-eligible model(s)`,
    `  Live health:   ${data.liveModels.observed} observed model(s), ${data.liveModels.coolingDown} cooling down${liveSources.length ? ` (sources: ${liveSources.join(", ")})` : ""}`,
    `  Extensions:    ${data.extensions.loaded.length} loaded${data.extensions.errors ? `, ${data.extensions.errors} error(s)` : ""}`,
    `  Schedule:      ${cfg.schedule.enabled ? `${cfg.schedule.dayOfWeek} ${String(cfg.schedule.hour).padStart(2, "0")}:${String(cfg.schedule.minute).padStart(2, "0")}` : "disabled"}${cfg.schedule.excludedKeys?.length ? ` (${cfg.schedule.excludedKeys.length} key(s) excluded)` : ""}`,
    `  Last refresh:  ${data.lastRefreshAt ?? "never"}`,
  ];

  return { exitCode: 0, data, text: lines.join("\n") };
}
