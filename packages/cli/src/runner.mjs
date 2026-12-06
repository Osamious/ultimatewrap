// Main CLI dispatcher (`runCli`) supporting both human-readable and `--json` output.
import {
  CORE_VERSION,
  resolveUwHome,
  resolveVaultDir,
  loadConfig,
  createVaultBackend,
} from "@uw/core";
import { parseArgv } from "./argv.mjs";
import { detectInstalledAdapters, defaultAdapterImporter } from "./adapters.mjs";
import { cmdInit } from "./commands/init.mjs";
import { cmdProvider } from "./commands/provider.mjs";
import { cmdKey } from "./commands/key.mjs";
import { cmdDiscover } from "./commands/discover.mjs";
import { cmdBench, cmdFidelity } from "./commands/bench.mjs";
import { cmdPolicy } from "./commands/policy.mjs";
import { cmdSync } from "./commands/sync.mjs";
import { cmdRefresh } from "./commands/refresh.mjs";
import { cmdStatus } from "./commands/status.mjs";
import { cmdDoctor } from "./commands/doctor.mjs";
import { cmdSchedule } from "./commands/schedule.mjs";
import { cmdMigrate } from "./commands/migrate.mjs";
import { cmdExtraModels } from "./commands/extra-models.mjs";

export const CLI_VERSION = "0.1.0";

const COMMANDS = Object.freeze({
  init: cmdInit,
  provider: cmdProvider,
  key: cmdKey,
  discover: cmdDiscover,
  bench: cmdBench,
  fidelity: cmdFidelity,
  policy: cmdPolicy,
  sync: cmdSync,
  refresh: cmdRefresh,
  status: cmdStatus,
  doctor: cmdDoctor,
  schedule: cmdSchedule,
  migrate: cmdMigrate,
  "extra-models": cmdExtraModels,
});

export function formatHelp(installedAdapters = []) {
  const adaptersStr = installedAdapters.length
    ? installedAdapters.map((a) => a.id).join(", ")
    : "none";
  return [
    `UltimateWrap (uw) ${CLI_VERSION} — core ${CORE_VERSION}`,
    `Installed adapters: ${adaptersStr}`,
    "",
    "Usage: uw <command> [subcommand] [options]",
    "",
    "Commands:",
    "  init        Initialize $UW_HOME/config.json and runtime directories",
    "  provider    Manage providers (templates | list | add | remove)",
    "  key         Manage OS vault API keys (list | add | remove | choose | check)",
    "  discover    Discover live models directly from configured providers",
    "  bench       Run streaming chat benchmark sweep over canonical inventory",
    "  fidelity    Run structured tool-calling fidelity probes",
    "  policy      Manage subagent policies (show | set | preset | reset | compile | pane)",
    "  sync        Rebuild inventory & policy and sync enabled harness adapters",
    "  refresh     Run full lock-protected catalog -> discover -> bench -> sync pipeline",
    "  status      Show config, vault, catalog, health, and extension status",
    "  doctor      Run core, extension, and enabled adapter diagnostics (alias: uwdoctor)",
    "  schedule    Manage weekly refresh schedule (show | enable | disable | keys | add | remove | render)",
    "  extra-models  Models a provider serves but does not list (list | add | remove | mine)",
    "  migrate     Migrate legacy ~/.uw + ~/.llmkeys schemas (supports parallel staging)",
    "",
    "Doctor / Sync options:",
    "  --accept-fingerprint  Pin current Claude Code version/commit in capabilities.json",
    "  --profile-dir <dir>   Target DSH profile dir (repeatable; defaults to config.dsh.profileDirs)",
    "",
    "Global options:",
    "  --uw-home <dir>   Override $UW_HOME",
    "  --vault-dir <dir> Override $UW_VAULT_DIR",
    "  --json            Emit machine-readable JSON output",
    "  -v, --version     Print version",
    "  -h, --help        Print help",
  ].join("\n");
}

/**
 * Execute a CLI command programmatically (with injectable IO, env, fetch, vault backend).
 */
export async function runCli(
  argv = [],
  {
    env = process.env,
    uwHome = null,
    vaultDir = null,
    backend = null,
    fetchImpl = globalThis.fetch,
    adapterImporter = defaultAdapterImporter,
    stdin = process.stdin,
    readSecret = null,
    hasDshBin = null,
    readClaudeFingerprint = null,
    ccrInstallDir = null,
    claudeConfigDir = null,
    onLog = null,
    now = () => new Date(),
  } = {},
) {
  const { positionals, flags } = parseArgv(argv);
  const cmdName = positionals[0] ?? null;

  if (flags.version && !cmdName) {
    return { exitCode: 0, data: { version: CLI_VERSION, coreVersion: CORE_VERSION }, text: `uw ${CLI_VERSION}` };
  }

  if (!cmdName || flags.help) {
    const { adapters } = await detectInstalledAdapters({ importer: adapterImporter });
    return {
      exitCode: 0,
      data: { version: CLI_VERSION, coreVersion: CORE_VERSION, installedAdapters: adapters },
      text: formatHelp(adapters),
    };
  }

  const handler = COMMANDS[cmdName];
  if (!handler) {
    return {
      exitCode: 1,
      data: { ok: false, error: `Unknown command "${cmdName}"` },
      text: `Unknown command "${cmdName}". Run \`uw --help\` for available commands.`,
    };
  }

  const resolvedUwHome = resolveUwHome({
    env: flags["uw-home"] ? { ...env, UW_HOME: flags["uw-home"] } : env,
  });
  const effectiveUwHome = uwHome ?? resolvedUwHome;

  let cfgForVault = null;
  try {
    cfgForVault = loadConfig(effectiveUwHome);
  } catch {
    // Allow `init` / `doctor` to handle invalid config gracefully
  }

  const effectiveVaultDir = resolveVaultDir({
    env,
    vaultDir: vaultDir ?? (flags["vault-dir"] ? String(flags["vault-dir"]) : cfgForVault?.vault?.dir ?? null),
  });

  let cachedBackend = backend;
  const getBackend = () => {
    if (!cachedBackend) {
      cachedBackend = createVaultBackend({
        configured: cfgForVault?.vault?.backend ?? "auto",
        vaultDir: effectiveVaultDir,
        env,
      });
    }
    return cachedBackend;
  };

  const ctx = {
    uwHome: effectiveUwHome,
    vaultDir: effectiveVaultDir,
    env,
    backend,
    getBackend,
    fetchImpl,
    adapterImporter,
    stdin,
    readSecret,
    hasDshBin,
    readClaudeFingerprint,
    ccrInstallDir,
    claudeConfigDir,
    onLog,
    now,
  };

  try {
    const res = await handler({ positionals: positionals.slice(1), flags, ctx });
    const output = flags.json ? JSON.stringify(res.data ?? {}, null, 2) : (res.text ?? "");
    return { ...res, output };
  } catch (err) {
    const msg = err?.message ?? String(err);
    const data = { ok: false, error: msg, code: err?.code ?? null };
    return {
      exitCode: 1,
      data,
      text: `Error: ${msg}`,
      output: flags.json ? JSON.stringify(data, null, 2) : `Error: ${msg}`,
    };
  }
}
