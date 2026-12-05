// `uw init` — Onboarding & runtime home initialization.
import fs from "node:fs";
import {
  defaultConfig,
  validateConfig,
  saveConfig,
  uwPaths,
  resolveBackendName,
} from "@uw/core";
import { toFlagList } from "../argv.mjs";

export async function cmdInit({ flags, ctx }) {
  const paths = uwPaths(ctx.uwHome);
  if (fs.existsSync(paths.configFile) && !flags.force) {
    return {
      exitCode: 0,
      data: {
        initialized: false,
        alreadyExists: true,
        configFile: paths.configFile,
      },
      text: `Already initialized at ${paths.configFile} (pass --force to overwrite).`,
    };
  }

  const base = defaultConfig();
  const adapters = flags.adapters
    ? String(flags.adapters)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : base.adapters;

  const backend = flags.backend ? String(flags.backend).trim() : base.vault.backend;
  const vaultDir = flags["vault-dir"] ? String(flags["vault-dir"]).trim() : base.vault.dir;
  const primaryTransport = flags.transport ? String(flags.transport).trim() : base.bench.primaryTransport;
  const profileDirs = toFlagList(flags["profile-dir"]);

  const cfg = validateConfig({
    ...base,
    adapters,
    vault: { backend, dir: vaultDir },
    bench: { ...base.bench, primaryTransport },
    dsh: { profileDirs },
  });

  // Ensure standard runtime directories exist
  for (const dir of [paths.root, paths.catalogDir, paths.stateDir, paths.extensionsDir, paths.logsDir, paths.backupsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  saveConfig(cfg, ctx.uwHome);

  const resolvedBackend = resolveBackendName({ configured: cfg.vault.backend });
  return {
    exitCode: 0,
    data: {
      initialized: true,
      configFile: paths.configFile,
      adapters: cfg.adapters,
      vaultBackend: resolvedBackend,
      config: cfg,
    },
    text: [
      `Initialized UltimateWrap at ${paths.root}`,
      `  Config:        ${paths.configFile}`,
      `  Adapters:      ${cfg.adapters.join(", ") || "(none)"}`,
      `  Vault backend: ${resolvedBackend}`,
      `Next: run \`uw provider templates\` and \`uw provider add --from-template <name>\`.`,
    ].join("\n"),
  };
}
