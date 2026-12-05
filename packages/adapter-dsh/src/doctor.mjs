// DeepSeek Harness adapter diagnostics (`uw doctor` / `/uwdoctor`).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resolveUwHome, uwPaths, loadConfig, loadHealthStore } from "@uw/core";
import {
  defaultCatalogExportFile,
  loadCatalogExport,
  checkCatalogExportFreshness,
} from "./catalog-export.mjs";
import {
  profileHasDshTui,
  extractManagedPolicyBlock,
  resolveDshProfileTargets,
} from "./policy-writer.mjs";
import { resolveDshProfileDir } from "./provider-bridge.mjs";

function defaultHasDshBin() {
  const probe = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(probe, ["dsh"], { stdio: "ignore" });
  return res.status === 0;
}

/**
 * Run structured diagnostics for the DeepSeek Harness (`dsh`) adapter.
 */
export async function runDshDoctor({
  uwHome = resolveUwHome(),
  profileDir = null,
  profileDirs = null,
  platform = process.platform,
  env = process.env,
  isWsl = undefined,
  hasDshBin = defaultHasDshBin,
} = {}) {
  const checks = [];

  // 1. `dsh` binary availability
  const binOk = Boolean(await hasDshBin());
  checks.push({
    id: "dsh.binary",
    ok: binOk,
    severity: binOk ? "info" : "warn",
    summary: binOk ? "`dsh` binary found on PATH" : "`dsh` binary not found on PATH",
    remediation: binOk ? null : "Install DeepSeek Harness (`dsh`) and ensure it is on PATH.",
  });

  // 2. `catalog-export.json` presence & schema
  const exportFile = defaultCatalogExportFile(uwHome);
  const expDoc = loadCatalogExport(exportFile);
  checks.push({
    id: "dsh.catalog-export",
    ok: Boolean(expDoc),
    severity: expDoc ? "info" : "warn",
    summary: expDoc
      ? `catalog-export.json valid (${expDoc.records.length} models across ${expDoc.summary?.providers ?? 0} providers)`
      : `catalog-export.json missing or invalid at ${exportFile}`,
    remediation: expDoc ? null : "Run `uw sync --adapter dsh` to generate catalog-export.json.",
  });

  // 3. Export freshness vs inventory.json
  const freshness = checkCatalogExportFreshness({ uwHome, exportFile });
  checks.push({
    id: "dsh.catalog-freshness",
    ok: freshness.fresh,
    severity: freshness.fresh ? "info" : "warn",
    summary: freshness.fresh
      ? `catalog-export.json is up to date (${freshness.reason})`
      : `catalog-export.json is not fresh (${freshness.reason})`,
    remediation: freshness.fresh ? null : "Run `uw sync --adapter dsh` to refresh catalog-export.json.",
  });

  // 4. Profile directory & cordis.patch.yml check (single or multi-profile Windows + WSL)
  let configProfileDirs = [];
  if (!profileDir && (!Array.isArray(profileDirs) || profileDirs.length === 0)) {
    try {
      const cfg = loadConfig(uwHome);
      configProfileDirs = Array.isArray(cfg?.dsh?.profileDirs) ? cfg.dsh.profileDirs : [];
    } catch {
      configProfileDirs = [];
    }
  }

  let targets = resolveDshProfileTargets({
    profileDir,
    profileDirs,
    configProfileDirs,
    platform,
    env,
    isWsl,
  });
  if (targets.length === 0) {
    const fallback = resolveDshProfileDir({ env });
    targets = [{ raw: fallback, resolved: fallback, reachable: true, converted: false, reason: null, explicit: false }];
  }

  const managedBlocks = [];
  const presentSummaries = [];
  const missingSummaries = [];
  const unreachableSummaries = [];

  for (const t of targets) {
    if (!t.reachable || !t.resolved) {
      unreachableSummaries.push(`${t.raw} (${t.reason ?? "unreachable"})`);
      continue;
    }
    const patchFile = path.join(t.resolved, "cordis.patch.yml");
    if (fs.existsSync(patchFile)) {
      const isTui = profileHasDshTui(t.resolved);
      presentSummaries.push(`${patchFile}${isTui ? " (dsh-TUI)" : ""}`);
      try {
        const block = extractManagedPolicyBlock(fs.readFileSync(patchFile, "utf8"));
        managedBlocks.push({ patchFile, block });
      } catch {
        managedBlocks.push({ patchFile, block: null });
      }
    } else {
      missingSummaries.push(patchFile);
    }
  }

  if (targets.length === 1) {
    const only = targets[0];
    const hasPatch = presentSummaries.length === 1;
    const targetPath = only.resolved ? path.join(only.resolved, "cordis.patch.yml") : only.raw;
    checks.push({
      id: "dsh.profile-policy",
      ok: hasPatch,
      severity: "info",
      summary: !only.reachable
        ? `Configured profile target unreachable on this host: ${only.raw} (${only.reason ?? "unreachable"})`
        : hasPatch
          ? `Profile cordis.patch.yml present at ${presentSummaries[0]}`
          : `No cordis.patch.yml at ${targetPath} (optional until synced with --profile-dir)`,
      remediation: hasPatch || !only.reachable
        ? null
        : `Run \`uw sync --adapter dsh --profile-dir "${only.resolved}"\` to write subagent policy.`,
    });
  } else {
    const allReachablePresent = missingSummaries.length === 0 && presentSummaries.length > 0;
    const parts = [
      `${presentSummaries.length}/${targets.length} profile(s) have cordis.patch.yml`,
    ];
    if (missingSummaries.length > 0) parts.push(`missing: ${missingSummaries.join(", ")}`);
    if (unreachableSummaries.length > 0) parts.push(`unreachable on this host: ${unreachableSummaries.join(", ")}`);
    checks.push({
      id: "dsh.profile-policy",
      ok: allReachablePresent,
      severity: missingSummaries.length > 0 ? "warn" : "info",
      summary: parts.join("; "),
      remediation:
        missingSummaries.length > 0
          ? "Run `uw sync --adapter dsh` to write the UW-managed subagent policy to all configured profileDirs."
          : null,
    });
  }

  // 4b. Multi-profile policy drift detection (e.g. Windows vs WSL DSH profiles)
  if (managedBlocks.length >= 2) {
    const uniqueBlocks = new Set(managedBlocks.map((m) => m.block ?? "__MISSING_UW_BLOCK__"));
    const allHaveBlock = managedBlocks.every((m) => m.block !== null);
    const synced = uniqueBlocks.size === 1 && allHaveBlock;
    checks.push({
      id: "dsh.profile-drift",
      ok: synced,
      severity: synced ? "info" : "warn",
      summary: synced
        ? `All ${managedBlocks.length} DSH profiles share an identical UW-managed subagent policy`
        : !allHaveBlock
          ? `One or more DSH profiles lack a UW-managed subagent policy block (${managedBlocks.filter((m) => m.block === null).map((m) => m.patchFile).join(", ")})`
          : `DSH profile policy drift detected across ${managedBlocks.length} profiles (${managedBlocks.map((m) => m.patchFile).join(" vs ")})`,
      remediation: synced
        ? null
        : "Run `uw sync --adapter dsh` to align UW-managed subagent policy across all configured profileDirs.",
    });
  }

  // 5. DSH & unified cross-harness health observer activity
  const health = loadHealthStore(uwPaths(uwHome).healthFile);
  const dshProviders = Object.entries(health.providers ?? {}).filter(([, bucket]) =>
    (bucket.events ?? []).some((e) => e.source === "dsh"),
  );
  const modelEntries = Object.values(health.models ?? {});
  const allSources = new Set();
  for (const b of modelEntries) {
    if (b?.lastSource) allSources.add(b.lastSource);
    for (const s of Object.keys(b?.bySource ?? {})) allSources.add(s);
  }
  const sourceList = Array.from(allSources).sort();
  checks.push({
    id: "dsh.health-observer",
    ok: true,
    severity: "info",
    summary: `Core health store tracks ${dshProviders.length} DSH provider(s) and ${modelEntries.length} live model(s)${sourceList.length ? ` (sources: ${sourceList.join(", ")})` : ""}`,
    remediation: null,
  });

  return {
    adapter: "dsh",
    ok: checks.every((c) => c.ok || c.severity === "info"),
    checks,
  };
}
