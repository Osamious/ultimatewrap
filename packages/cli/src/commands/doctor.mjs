// `uw doctor [--json]` — Core diagnostics + extension healthProbes + enabled adapter doctors.
import fs from "node:fs";
import {
  loadConfig,
  resolveBackendName,
  resolvePrimaryTransport,
  loadVaultMetadata,
  loadCatalog,
  loadInventory,
  readCompiledPolicy,
  loadExtensions,
  runHook,
  detectLegacySchemas,
  uwPaths,
} from "@uw/core";
import { loadEnabledAdapters } from "../adapters.mjs";
import { toFlagList } from "../argv.mjs";

export async function cmdDoctor({ flags, ctx }) {
  const paths = uwPaths(ctx.uwHome);
  const checks = [];

  // 1. Node.js version >= 22
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  checks.push({
    id: "core.node",
    ok: nodeMajor >= 22,
    severity: nodeMajor >= 22 ? "info" : "error",
    summary: `Node.js ${process.versions.node} (requires >= 22)`,
    remediation: nodeMajor >= 22 ? null : "Upgrade to Node.js 22 or newer.",
  });

  // 2. Config validation & transport resolution
  let cfg;
  try {
    cfg = loadConfig(ctx.uwHome);
    const transport = resolvePrimaryTransport(cfg);
    checks.push({
      id: "core.config",
      ok: true,
      severity: "info",
      summary: fs.existsSync(paths.configFile)
        ? `config.json valid (adapters: ${cfg.adapters.join(", ") || "none"}, transport: ${transport})`
        : `config.json absent (defaults valid; adapters: ${cfg.adapters.join(", ")})`,
      remediation: null,
    });
  } catch (err) {
    checks.push({
      id: "core.config",
      ok: false,
      severity: "error",
      summary: `Invalid config.json: ${err.message}`,
      remediation: "Fix `$UW_HOME/config.json` or run `uw init --force`.",
    });
    return {
      exitCode: 1,
      data: { ok: false, checks, adapters: {} },
      text: checks.map((c) => `[${c.ok ? "OK" : "FAIL"}] ${c.id}: ${c.summary}`).join("\n"),
    };
  }

  // 3. Vault backend & metadata
  const backendName = resolveBackendName({ configured: cfg.vault.backend });
  const meta = loadVaultMetadata(ctx.vaultDir);
  checks.push({
    id: "core.vault",
    ok: true,
    severity: "info",
    summary: `Vault backend "${backendName}" (${Object.keys(meta.providers).length} provider(s), ${meta.keys.length} key(s))`,
    remediation: null,
  });

  // 3b. Legacy schema detection (warns if unmigrated legacy files remain)
  const legacy = detectLegacySchemas({ uwHome: ctx.uwHome, vaultDir: ctx.vaultDir });
  if (legacy.hasLegacy) {
    checks.push({
      id: "core.legacy-schema",
      ok: false,
      severity: "warn",
      summary: `${legacy.findings.length} unmigrated legacy schema file(s): ${legacy.findings.map((f) => f.id).join(", ")}`,
      remediation: "Run `uw migrate --to-uw-home <staging-dir>` to stage a parallel dry-run, or `uw migrate --force` for a backup-protected in-place cutover.",
    });
  }

  // 4. Public catalog, inventory, and policy integrity
  let catalog = null;
  try {
    if (fs.existsSync(paths.catalogModelsFile)) catalog = loadCatalog(paths.catalogModelsFile);
  } catch {
    catalog = null;
  }
  checks.push({
    id: "core.catalog",
    ok: Boolean(catalog),
    severity: catalog ? "info" : "warn",
    summary: catalog
      ? `Public catalog loaded (${catalog.models.length} model(s))`
      : `Public catalog not yet fetched at ${paths.catalogModelsFile}`,
    remediation: catalog ? null : "Run `uw refresh` to fetch the 3-feed public catalog.",
  });

  const inv = loadInventory(paths.inventoryFile);
  checks.push({
    id: "core.inventory",
    ok: Boolean(inv),
    severity: inv ? "info" : "warn",
    summary: inv
      ? `Canonical inventory valid (${inv.models.length} model(s))`
      : `Canonical inventory missing at ${paths.inventoryFile}`,
    remediation: inv ? null : "Run `uw sync` to build inventory.json.",
  });

  const pol = readCompiledPolicy(ctx.uwHome);
  checks.push({
    id: "core.policy",
    ok: Boolean(pol),
    severity: pol ? "info" : "info",
    summary: pol
      ? `Compiled policy valid (${pol.counts?.eligible ?? Object.keys(pol.models ?? {}).length} eligible model(s))`
      : "Compiled policy not yet generated (run `uw policy compile` or `uw sync`)",
    remediation: null,
  });

  // 5. Local extensions & custom healthProbes
  const extHost = await loadExtensions({ uwHome: ctx.uwHome, config: cfg });
  if (extHost.errors.length > 0) {
    checks.push({
      id: "core.extensions",
      ok: false,
      severity: "warn",
      summary: `${extHost.errors.length} extension(s) failed to load: ${extHost.errors.map((e) => e.id).join(", ")}`,
      remediation: "Inspect manifests under `$UW_HOME/extensions/` or disable broken extensions in config.json.",
    });
  } else {
    checks.push({
      id: "core.extensions",
      ok: true,
      severity: "info",
      summary: `${extHost.loaded.length} local extension(s) loaded cleanly`,
      remediation: null,
    });
  }

  const probeRes = await runHook(extHost, "healthProbes", { uwHome: ctx.uwHome, config: cfg });
  for (const r of probeRes.results) {
    const val = r.value ?? {};
    checks.push({
      id: `ext.${r.extensionId}.${r.name ?? "probe"}`,
      ok: val.ok !== false,
      severity: val.ok === false ? "warn" : "info",
      summary: val.detail ?? (val.ok === false ? "Extension probe failed" : "Extension probe ok"),
      remediation: val.remediation ?? null,
    });
  }
  for (const e of probeRes.errors) {
    checks.push({
      id: `ext.${e.extensionId}.error`,
      ok: false,
      severity: "warn",
      summary: `Extension health probe threw: ${e.message}`,
      remediation: null,
    });
  }

  // 6. Enabled adapter doctors (only loads adapters enabled in config.json)
  const { loaded, missing } = await loadEnabledAdapters(cfg, { importer: ctx.adapterImporter });
  const adapterReports = {};

  for (const m of missing) {
    checks.push({
      id: `adapter.${m.id}.installed`,
      ok: false,
      severity: "error",
      summary: `Enabled adapter "${m.id}" package ${m.pkg} is not installed`,
      remediation: `Install ${m.pkg} or remove "${m.id}" from config.json adapters.`,
    });
  }

  const acceptFingerprint = Boolean(flags["accept-fingerprint"]);
  const cliProfileDirs = toFlagList(flags["profile-dir"]);
  const effectiveProfileDirs =
    cliProfileDirs.length > 0 ? cliProfileDirs : (cfg.dsh?.profileDirs ?? []);
  let fingerprintPinned = null;
  let needsFingerprintAccept = false;

  for (const [id, mod] of loaded) {
    if (typeof mod.doctorAdapter !== "function") continue;
    const report = await mod.doctorAdapter({
      uwHome: ctx.uwHome,
      profileDir: cliProfileDirs.length === 1 ? cliProfileDirs[0] : null,
      profileDirs: effectiveProfileDirs.length > 0 ? effectiveProfileDirs : null,
      env: ctx.env,
      fetchImpl: ctx.fetchImpl,
      acceptFingerprint,
      now: ctx.now,
      ...(ctx.hasDshBin ? { hasDshBin: ctx.hasDshBin } : {}),
      ...(ctx.readClaudeFingerprint ? { readClaudeFingerprintImpl: ctx.readClaudeFingerprint } : {}),
      ...(ctx.ccrInstallDir ? { installDir: ctx.ccrInstallDir } : {}),
      ...(ctx.claudeConfigDir ? { claudeConfigDir: ctx.claudeConfigDir } : {}),
    });
    adapterReports[id] = report;
    if (report.fingerprintPinned) fingerprintPinned = report.fingerprintPinned;
    if (report.needsFingerprintAccept) needsFingerprintAccept = true;
    for (const c of report.checks ?? []) checks.push(c);
  }

  const hasHardFailure = checks.some((c) => !c.ok && c.severity === "error");
  const allOk = checks.every((c) => c.ok || c.severity === "info");
  const verdict = hasHardFailure ? "red" : allOk ? "green" : "amber";
  const pinFailed = Boolean(acceptFingerprint && fingerprintPinned && !fingerprintPinned.ok);

  const lines = checks.map((c) => {
    const tag = c.ok ? "OK  " : c.severity === "error" ? "FAIL" : "WARN";
    return `[${tag}] ${c.id}: ${c.summary}${c.remediation ? ` -> ${c.remediation}` : ""}`;
  });
  lines.push(`Verdict: ${verdict.toUpperCase()}`);
  if (fingerprintPinned?.ok) {
    lines.push(
      `Pinned Claude Code fingerprint: ${fingerprintPinned.ccVersion} (${fingerprintPinned.ccCommit ?? "no commit"})`,
    );
  } else if (needsFingerprintAccept) {
    lines.push("Hint: run `uw doctor --accept-fingerprint` after confirming the picker/CCR handoff works.");
  }

  return {
    exitCode: hasHardFailure || pinFailed ? 1 : 0,
    data: {
      ok: allOk && !pinFailed,
      hasHardFailure: hasHardFailure || pinFailed,
      verdict,
      fingerprintPinned,
      needsFingerprintAccept,
      checks,
      adapters: adapterReports,
    },
    text: lines.join("\n"),
  };
}
