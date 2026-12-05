// DeepSeek Harness TUI `/uwdoctor` slash command & Cordis plugin.
// Depends only on `@uw/core` and `./doctor.mjs` (zero coupling to other adapters or @uw/cli).
import fs from "node:fs";
import {
  loadConfig,
  resolveUwHome,
  resolveVaultDir,
  resolveBackendName,
  resolvePrimaryTransport,
  loadVaultMetadata,
  loadCatalog,
  loadInventory,
  readCompiledPolicy,
  loadExtensions,
  runHook,
  uwPaths,
} from "@uw/core";
import { runDshDoctor } from "./doctor.mjs";

export const UWDOCTOR_COMMAND_NAME = "uwdoctor";
export const UWDOCTOR_PLUGIN_NAME = "uw-dsh-tui-uwdoctor";

const VERDICT_RANK = Object.freeze({ green: 0, amber: 1, red: 2 });

function computeVerdict(checks) {
  return (checks ?? []).reduce((worst, c) => {
    const v = c.verdict ?? (c.ok ? "green" : c.severity === "error" ? "red" : "amber");
    return VERDICT_RANK[v] > VERDICT_RANK[worst] ? v : worst;
  }, "green");
}

/**
 * Run combined core + local extension + DSH adapter diagnostics for `/uwdoctor`.
 */
export async function runUwDoctorReport({
  uwHome = resolveUwHome(),
  vaultDir = null,
  profileDir = null,
  profileDirs = null,
  env = process.env,
  hasDshBin = undefined,
} = {}) {
  const paths = uwPaths(uwHome);
  const checks = [];

  // 1. Node.js version >= 22
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  checks.push({
    id: "core.node",
    ok: nodeMajor >= 22,
    severity: nodeMajor >= 22 ? "info" : "error",
    verdict: nodeMajor >= 22 ? "green" : "red",
    summary: `Node.js ${process.versions.node} (requires >= 22)`,
    remediation: nodeMajor >= 22 ? null : "Upgrade to Node.js 22 or newer.",
  });

  // 2. Config validation & transport resolution
  let cfg = null;
  try {
    cfg = loadConfig(uwHome);
    const transport = resolvePrimaryTransport(cfg);
    checks.push({
      id: "core.config",
      ok: true,
      severity: "info",
      verdict: "green",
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
      verdict: "red",
      summary: `Invalid config.json: ${err.message}`,
      remediation: "Fix `$UW_HOME/config.json` or run `uw init --force`.",
    });
  }

  // 3. Vault metadata & backend
  const effectiveVaultDir = resolveVaultDir({ env, vaultDir: vaultDir ?? cfg?.vault?.dir ?? null });
  const backendName = resolveBackendName({ configured: cfg?.vault?.backend ?? "auto", env });
  const meta = loadVaultMetadata(effectiveVaultDir);
  checks.push({
    id: "core.vault",
    ok: true,
    severity: "info",
    verdict: "green",
    summary: `Vault backend "${backendName}" (${Object.keys(meta.providers).length} provider(s), ${meta.keys.length} key(s))`,
    remediation: null,
  });

  // 4. Catalog, inventory, and policy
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
    verdict: catalog ? "green" : "amber",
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
    verdict: inv ? "green" : "amber",
    summary: inv
      ? `Canonical inventory valid (${inv.models.length} model(s))`
      : `Canonical inventory missing at ${paths.inventoryFile}`,
    remediation: inv ? null : "Run `uw sync` to build inventory.json.",
  });

  const pol = readCompiledPolicy(uwHome);
  checks.push({
    id: "core.policy",
    ok: Boolean(pol),
    severity: "info",
    verdict: "green",
    summary: pol
      ? `Compiled policy valid (${pol.counts?.eligible ?? Object.keys(pol.models ?? {}).length} eligible model(s))`
      : "Compiled policy not yet generated (run `uw policy compile` or `uw sync`)",
    remediation: null,
  });

  // 5. Local extensions & healthProbes
  if (cfg) {
    const extHost = await loadExtensions({ uwHome, config: cfg });
    if (extHost.errors.length > 0) {
      checks.push({
        id: "core.extensions",
        ok: false,
        severity: "warn",
        verdict: "amber",
        summary: `${extHost.errors.length} extension(s) failed to load: ${extHost.errors.map((e) => e.id).join(", ")}`,
        remediation: "Inspect manifests under `$UW_HOME/extensions/` or disable broken extensions.",
      });
    } else {
      checks.push({
        id: "core.extensions",
        ok: true,
        severity: "info",
        verdict: "green",
        summary: `${extHost.loaded.length} local extension(s) loaded cleanly`,
        remediation: null,
      });
    }

    const probeRes = await runHook(extHost, "healthProbes", { uwHome, config: cfg });
    for (const r of probeRes.results) {
      const val = r.value ?? {};
      const ok = val.ok !== false;
      checks.push({
        id: `ext.${r.extensionId}.${r.name ?? "probe"}`,
        ok,
        severity: ok ? "info" : "warn",
        verdict: ok ? "green" : "amber",
        summary: val.detail ?? (ok ? "Extension probe ok" : "Extension probe failed"),
        remediation: val.remediation ?? null,
      });
    }
    for (const e of probeRes.errors) {
      checks.push({
        id: `ext.${e.extensionId}.error`,
        ok: false,
        severity: "warn",
        verdict: "amber",
        summary: `Extension health probe threw: ${e.message}`,
        remediation: null,
      });
    }
  }

  // 6. DSH adapter checks
  const dshReport = await runDshDoctor({
    uwHome,
    profileDir,
    profileDirs,
    env,
    ...(hasDshBin ? { hasDshBin } : {}),
  });
  for (const c of dshReport.checks ?? []) {
    checks.push({
      ...c,
      verdict: c.verdict ?? (c.ok ? "green" : c.severity === "error" ? "red" : "amber"),
    });
  }

  const verdict = computeVerdict(checks);
  const hasHardFailure = checks.some((c) => !c.ok && c.severity === "error");
  const ok = checks.every((c) => c.ok || c.severity === "info");

  return {
    ok,
    hasHardFailure,
    verdict,
    checks,
    adapters: { dsh: dshReport },
  };
}

/**
 * Format a doctor report for terminal / DSH TUI display.
 */
export function formatDshDoctorReport(report) {
  const lines = (report?.checks ?? []).map((c) => {
    const tag = c.ok ? "OK  " : c.severity === "error" ? "FAIL" : "WARN";
    return `[${tag}] ${c.id}: ${c.summary}${c.remediation ? ` -> ${c.remediation}` : ""}`;
  });
  const verdict = String(report?.verdict ?? (report?.hasHardFailure ? "red" : report?.ok ? "green" : "amber")).toUpperCase();
  lines.push(`Verdict: ${verdict}`);
  return lines.join("\n");
}

/**
 * Parse `/uwdoctor` command arguments (`--json`, `--profile-dir <dir>`).
 */
export function parseUwDoctorArgs(input) {
  let tokens = [];
  if (Array.isArray(input)) {
    tokens = input.map(String);
  } else if (typeof input === "string") {
    tokens = input.trim() ? input.trim().split(/\s+/) : [];
  } else if (input && typeof input === "object") {
    const raw = input.args ?? input.rawArgs ?? "";
    if (Array.isArray(raw)) tokens = raw.map(String);
    else if (typeof raw === "string" && raw.trim()) tokens = raw.trim().split(/\s+/);
  }

  let json = false;
  const profileDirs = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === "--json") {
      json = true;
    } else if (t === "--profile-dir" && tokens[i + 1]) {
      profileDirs.push(tokens[i + 1]);
      i += 1;
    } else if (t.startsWith("--profile-dir=")) {
      const val = t.slice("--profile-dir=".length).trim();
      if (val) profileDirs.push(val);
    }
  }
  const profileDir = profileDirs.length > 0 ? profileDirs[0] : null;
  return profileDirs.length > 1 ? { json, profileDir, profileDirs } : { json, profileDir };
}

/**
 * Create the `/uwdoctor` DSH slash-command handler.
 */
export function createUwDoctorCommandHandler({
  uwHome = resolveUwHome(),
  vaultDir = null,
  profileDir = null,
  profileDirs = null,
  env = process.env,
  hasDshBin = undefined,
  onReport = null,
} = {}) {
  return async function uwDoctorCommandHandler(input) {
    const parsed = parseUwDoctorArgs(input);
    const report = await runUwDoctorReport({
      uwHome,
      vaultDir,
      profileDir: parsed.profileDir ?? profileDir,
      profileDirs: parsed.profileDirs ?? profileDirs,
      env,
      hasDshBin,
    });
    if (typeof onReport === "function") onReport(report);
    const message = parsed.json ? JSON.stringify(report, null, 2) : formatDshDoctorReport(report);
    return {
      kind: report.hasHardFailure ? "error" : "success",
      message,
      data: report,
    };
  };
}

/**
 * Create a standalone Cordis-compatible DSH TUI plugin registering `/uwdoctor`.
 */
export function createUwDoctorTuiPlugin({
  uwHome = resolveUwHome(),
  vaultDir = null,
  profileDir = null,
  env = process.env,
  hasDshBin = undefined,
  onReport = null,
} = {}) {
  return {
    name: UWDOCTOR_PLUGIN_NAME,
    inject: ["commands"],
    apply(ctx) {
      const handler = createUwDoctorCommandHandler({
        uwHome,
        vaultDir,
        profileDir,
        env,
        hasDshBin,
        onReport,
      });

      let disposeCommand = null;
      if (typeof ctx?.commands?.register === "function") {
        disposeCommand = ctx.commands.register({
          name: UWDOCTOR_COMMAND_NAME,
          description: "Run UltimateWrap diagnostics (/uwdoctor [--json] [--profile-dir <dir>])",
          recordInput: false,
          handler,
        });
      }

      const dispose = () => {
        if (typeof disposeCommand === "function") disposeCommand();
      };

      if (typeof ctx?.effect === "function") {
        ctx.effect(() => dispose, `${UWDOCTOR_PLUGIN_NAME}.command`);
      } else {
        ctx?.on?.("dispose", dispose);
      }

      return { command: UWDOCTOR_COMMAND_NAME, handler, dispose };
    },
  };
}
