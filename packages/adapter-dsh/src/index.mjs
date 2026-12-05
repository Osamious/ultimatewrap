// @uw/adapter-dsh — DeepSeek Harness + pi-ai adapter for UltimateWrap.
// Strictly isolated from any other harness adapter; depends only on @uw/core.
import {
  CORE_VERSION,
  loadConfig,
  loadInventory,
  readCompiledPolicy,
  loadHarnessPolicy,
  compilePolicy,
  writeCompiledPolicy,
  detectPolicyPreset,
  resolveUwHome,
  uwPaths,
} from "@uw/core";
import {
  DSH_POLICY_DEFAULTS,
  buildCatalogExport,
  saveCatalogExport,
  defaultCatalogExportFile,
} from "./catalog-export.mjs";
import { writeDshPolicyPatches } from "./policy-writer.mjs";
import { runDshDoctor } from "./doctor.mjs";

export const ADAPTER_ID = "dsh";
export const ADAPTER_DISPLAY_NAME = "DeepSeek Harness + pi-ai";
export const REQUIRES_CORE = CORE_VERSION;

export function describeAdapter() {
  return {
    id: ADAPTER_ID,
    name: ADAPTER_DISPLAY_NAME,
    requiresCore: REQUIRES_CORE,
    router: "pi-ai",
    implemented: true,
  };
}

/**
 * Standard adapter `sync` entrypoint invoked by `@uw/cli` (`uw sync` / `uw refresh`).
 * Syncs `catalog-export.json` and updates `cordis.patch.yml` across all explicit
 * or configured `dsh.profileDirs` (supporting Windows + WSL cross-platform targets).
 */
export async function syncDshAdapter({
  uwHome = resolveUwHome(),
  inventory = null,
  compiledPolicy = null,
  dshPolicyOwner = null,
  profileDir = null,
  profileDirs = null,
  dryRun = false,
  platform = process.platform,
  env = process.env,
  isWsl = undefined,
  now = () => new Date(),
} = {}) {
  const paths = uwPaths(uwHome);
  const inv = inventory ?? loadInventory(paths.inventoryFile);
  if (!inv) {
    return {
      adapter: ADAPTER_ID,
      ok: false,
      error: `Canonical inventory not found at ${paths.inventoryFile}`,
    };
  }

  let cfg = null;
  try {
    cfg = loadConfig(uwHome);
  } catch {
    cfg = null;
  }

  const pol = compiledPolicy ?? readCompiledPolicy(uwHome);
  const effectiveDshPolicy =
    dshPolicyOwner ??
    loadHarnessPolicy("dsh", uwHome, {
      fallback: DSH_POLICY_DEFAULTS,
      config: cfg,
    });
  const exportDoc = buildCatalogExport({
    inventory: inv,
    compiledPolicy: pol,
    dshPolicyOwner: effectiveDshPolicy,
    now,
  });
  const exportFile = defaultCatalogExportFile(uwHome);
  if (!dryRun) {
    saveCatalogExport(exportDoc, exportFile);
    const dshCompiled = compilePolicy({
      owner: effectiveDshPolicy,
      inventory: inv.models ?? [],
      now,
      allowEmpty: true,
    });
    writeCompiledPolicy(dshCompiled, uwHome, { harness: "dsh" });
  }

  let configProfileDirs = [];
  if (!profileDir && (!Array.isArray(profileDirs) || profileDirs.length === 0)) {
    configProfileDirs = Array.isArray(cfg?.dsh?.profileDirs) ? cfg.dsh.profileDirs : [];
  }

  const patchResults = writeDshPolicyPatches({
    profileDir,
    profileDirs,
    configProfileDirs,
    catalogExport: exportDoc,
    dryRun,
    platform,
    env,
    isWsl,
  });

  const policyPatches = patchResults.map((r) => ({
    raw: r.raw,
    profileDir: r.profileDir,
    patchFile: r.patchFile,
    allowedCount: r.allowedCount,
    defaultModel: r.defaultModel,
    written: r.written,
    skipped: r.skipped,
    reason: r.reason,
    converted: r.converted,
  }));

  const firstActive = policyPatches.find((r) => !r.skipped) ?? null;

  return {
    adapter: ADAPTER_ID,
    ok: true,
    dryRun,
    exportFile,
    summary: exportDoc.summary,
    dshPolicy: {
      owner: exportDoc.dshPolicyOwner ?? effectiveDshPolicy,
      preset: detectPolicyPreset(exportDoc.dshPolicyOwner ?? effectiveDshPolicy),
      eligible: exportDoc.summary.dshEligible,
    },
    policyPatch: firstActive
      ? {
          patchFile: firstActive.patchFile,
          allowedCount: firstActive.allowedCount,
          defaultModel: firstActive.defaultModel,
          written: firstActive.written,
        }
      : null,
    policyPatches,
  };
}

export const syncAdapter = syncDshAdapter;
export const doctorAdapter = runDshDoctor;

export * from "./catalog-export.mjs";
export * from "./observer.mjs";
export * from "./policy-writer.mjs";
export * from "./provider-bridge.mjs";
export * from "./launcher.mjs";
export * from "./doctor.mjs";
export * from "./tui-doctor.mjs";
