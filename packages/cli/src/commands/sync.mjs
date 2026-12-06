// `uw sync [--adapter dsh|ccr|all] [--dry-run] [--no-restart] [--profile-dir <dir>] [--json]`
// Builds canonical inventory, compiles owner policy, and invokes each enabled adapter's syncAdapter.
import fs from "node:fs";
import {
  loadConfig,
  loadExtensions,
  collectSyntheticProviders,
  mergeSyntheticProviders,
  loadVaultMetadata,
  filterRegistry,
  chooseKeys,
  AmbiguousKeysError,
  loadCatalog,
  loadDiscovered,
  loadBenchStore,
  loadHealthStore,
  buildInventory,
  saveInventory,
  loadExtraModels,
  loadOwnerPolicy,
  compilePolicy,
  writeCompiledPolicy,
  readJsonOr,
  uwPaths,
} from "@uw/core";
import { loadEnabledAdapters } from "../adapters.mjs";
import { toFlagList } from "../argv.mjs";

export async function rebuildCanonicalState(ctx, { dryRun = false } = {}) {
  const paths = uwPaths(ctx.uwHome);
  const cfg = loadConfig(ctx.uwHome);
  const meta = loadVaultMetadata(ctx.vaultDir);
  const filtered = filterRegistry(meta.keys, meta.providers);
  const vaultChosenKeys = chooseKeys(filtered, meta.keyChoices);
  const extHost = await loadExtensions({ uwHome: ctx.uwHome, config: cfg });
  const synth = await collectSyntheticProviders(extHost, {
    uwHome: ctx.uwHome,
    config: cfg,
    vaultDir: ctx.vaultDir,
    providers: meta.providers,
    chosenKeys: vaultChosenKeys,
  });
  const { providers, chosenKeys } = mergeSyntheticProviders({
    providers: meta.providers,
    chosenKeys: vaultChosenKeys,
    syntheticProviders: synth.providers,
  });

  let catalog = null;
  try {
    if (fs.existsSync(paths.catalogModelsFile)) catalog = loadCatalog(paths.catalogModelsFile);
  } catch {
    catalog = null;
  }
  const discovered = loadDiscovered(paths.discoveredFile);
  const benchStore = loadBenchStore(paths.benchFile);
  const fidelityStore = readJsonOr(paths.fidelityFile, null);
  const healthStore = loadHealthStore(paths.healthFile);
  const extraModels = loadExtraModels(paths.extraModelsFile);

  const inventory = buildInventory({
    providers,
    chosenKeys,
    catalog,
    discovered,
    benchStore,
    fidelityStore,
    healthStore,
    scheduleExcludedKeys: cfg.schedule?.excludedKeys ?? [],
    extraModels,
    now: ctx.now,
  });

  const owner = loadOwnerPolicy(ctx.uwHome);
  const compiledPolicy = compilePolicy({
    owner,
    inventory: inventory.models,
    now: ctx.now,
    allowEmpty: true,
  });

  if (!dryRun) {
    saveInventory(inventory, paths.inventoryFile);
    writeCompiledPolicy(compiledPolicy, ctx.uwHome);
  }

  return { inventory, compiledPolicy };
}

export async function cmdSync({ flags, ctx }) {
  const cfg = loadConfig(ctx.uwHome);
  const dryRun = Boolean(flags["dry-run"]);
  const noRestart = flags.restart ? false : true;
  const only = flags.adapter ? String(flags.adapter).trim() : "all";

  let inventory;
  let compiledPolicy;
  try {
    ({ inventory, compiledPolicy } = await rebuildCanonicalState(ctx, { dryRun }));
  } catch (err) {
    if (err instanceof AmbiguousKeysError) {
      const hints = err.ambiguous.map(
        (a) => `  - ${a.provider}: uw key choose --provider ${a.provider} --id ${a.ids[0]}  (options: ${a.ids.join(", ")})`,
      );
      return {
        exitCode: 1,
        data: { ok: false, code: err.code, error: err.message, ambiguous: err.ambiguous },
        text: [`${err.message}`, "", "Resolve ambiguous provider key choices and re-run `uw sync`:", ...hints].join("\n"),
      };
    }
    throw err;
  }
  const { loaded, missing } = await loadEnabledAdapters(cfg, {
    importer: ctx.adapterImporter,
    only,
  });

  const cliProfileDirs = toFlagList(flags["profile-dir"]);
  const effectiveProfileDirs =
    cliProfileDirs.length > 0 ? cliProfileDirs : (cfg.dsh?.profileDirs ?? []);

  const adapterResults = {};
  for (const [id, mod] of loaded) {
    if (typeof mod.syncAdapter !== "function") continue;
    adapterResults[id] = await mod.syncAdapter({
      uwHome: ctx.uwHome,
      inventory,
      compiledPolicy,
      dryRun,
      noRestart,
      profileDir: cliProfileDirs.length === 1 ? cliProfileDirs[0] : null,
      profileDirs: effectiveProfileDirs.length > 0 ? effectiveProfileDirs : null,
      configFile: flags["ccr-config"] ? String(flags["ccr-config"]).trim() : null,
      backend: ctx.backend ?? null,
      env: ctx.env,
      now: ctx.now,
    });
  }

  const allOk =
    missing.length === 0 && Object.values(adapterResults).every((r) => r?.ok !== false);

  const policyEligible = compiledPolicy.counts?.eligible ?? Object.keys(compiledPolicy.models ?? {}).length;
  const lines = [
    `Inventory: ${inventory.summary.modelCount} model(s) across ${inventory.summary.providerCount} provider(s)${dryRun ? " [dry-run]" : ""}`,
    `Policy:    ${policyEligible} eligible model(s)`,
  ];
  for (const [id, res] of Object.entries(adapterResults)) {
    const details = [];
    if (Array.isArray(res.policyPatches) && res.policyPatches.length > 0) {
      const syncedCount = res.policyPatches.filter((p) => !p.skipped).length;
      const skippedCount = res.policyPatches.length - syncedCount;
      details.push(`${syncedCount} profile(s) synced${skippedCount ? `, ${skippedCount} skipped` : ""}`);
    }
    if (res.dshPolicy) {
      details.push(`policy: ${res.dshPolicy.preset ?? res.dshPolicy.owner?.mode ?? "custom"}, ${res.dshPolicy.eligible ?? 0} eligible`);
    }
    const extra = details.length ? ` (${details.join("; ")})` : "";
    lines.push(`Adapter ${id}: ${res.ok ? `ok${extra}` : `error (${res.error})`}`);
  }
  for (const m of missing) {
    lines.push(`Adapter ${m.id}: missing package ${m.pkg}`);
  }

  return {
    exitCode: allOk ? 0 : 1,
    data: {
      ok: allOk,
      dryRun,
      inventorySummary: inventory.summary,
      policyEligible,
      adapters: adapterResults,
      missing,
    },
    text: lines.join("\n"),
  };
}
