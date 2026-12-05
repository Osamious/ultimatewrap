// `uw migrate` — Stage or execute a safe legacy-to-modular schema migration.
//
// Default behavior encourages a non-destructive parallel staging directory
// (`--to-uw-home <dir> --to-vault-dir <dir>`). In-place migration requires
// `--force` and creates a timestamped backup under `$UW_HOME/backups/` first.
import path from "node:path";
import {
  resolveUwHome,
  resolveVaultDir,
  migrateLegacyWorkspace,
} from "@uw/core";
import { toFlagList } from "../argv.mjs";

export async function cmdMigrate({ flags, ctx }) {
  const fromUwHome = flags["from-uw-home"]
    ? path.resolve(String(flags["from-uw-home"]).trim())
    : resolveUwHome({ env: ctx.env });
  const fromVaultDir = flags["from-vault-dir"]
    ? path.resolve(String(flags["from-vault-dir"]).trim())
    : resolveVaultDir({ env: ctx.env });

  const toUwHome = flags["to-uw-home"]
    ? path.resolve(String(flags["to-uw-home"]).trim())
    : ctx.uwHome;
  const toVaultDir = flags["to-vault-dir"]
    ? path.resolve(String(flags["to-vault-dir"]).trim())
    : flags["to-uw-home"] && !flags["vault-dir"] && !ctx.env?.UW_VAULT_DIR
      ? path.join(toUwHome, "vault")
      : ctx.vaultDir;

  const adapters = flags.adapters
    ? String(flags.adapters)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : ["dsh", "ccr"];

  const profileDirs = toFlagList(flags["profile-dir"]);
  const vaultBackend = flags.backend ? String(flags.backend).trim() : "auto";
  const benchTransport = flags["bench-transport"]
    ? String(flags["bench-transport"]).trim()
    : "ccr";
  const dryRun = Boolean(flags["dry-run"]);
  const force = Boolean(flags.force);

  const res = migrateLegacyWorkspace({
    fromUwHome,
    fromVaultDir,
    toUwHome,
    toVaultDir,
    adapters,
    vaultBackend,
    profileDirs,
    benchTransport,
    dryRun,
    force,
    now: ctx.now,
  });

  if (!res.ok) {
    return {
      exitCode: 1,
      data: res,
      text: `Migration refused: ${res.error}`,
    };
  }

  const c = res.counts;
  const lines = [
    `UltimateWrap Migration${dryRun ? " [dry-run]" : ""}${res.inPlace ? " [in-place]" : " [parallel]"}`,
    `  From UW Home:  ${res.from.uwHome}`,
    `  From Vault:    ${res.from.vaultDir}`,
    `  To UW Home:    ${res.to.uwHome}`,
    `  To Vault:      ${res.to.vaultDir}`,
    ...(res.backupDir ? [`  Backup:        ${res.backupDir} (${res.backedUpFiles.length} file(s))`] : []),
    `  Providers:     ${c.providers} migrated${c.providersSkipped ? `, ${c.providersSkipped} skipped` : ""}`,
    `  Keys:          ${c.keys} registry entry(s), ${c.keyChoices} key choice(s)${c.keyChoicesInferred ? ` (${c.keyChoicesInferred} inferred from snapshot)` : ""}`,
    `  Catalog:       ${c.catalogModels} public model(s)`,
    `  Discovered:    ${c.discoveredModels} model(s) across ${c.discoveredProviders} provider(s)`,
    `  Bench:         ${c.benchRecords} record(s) -> schemaVersion 2`,
    `  Fidelity:      ${c.fidelityRecords} record(s) -> schemaVersion 1`,
    `  Health:        ${c.healthProviders} provider(s), ${c.healthModels} model(s) -> schemaVersion 1`,
    `  Policy owner:  ${res.actions.find((a) => a.kind === "policy-owner")?.detail ?? ""}`,
  ];

  if (res.passthroughStateFiles.length > 0) {
    lines.push(`  Passthrough:   ${res.passthroughStateFiles.join(", ")}`);
  }

  if (res.ambiguousKeys.length > 0) {
    lines.push("", "  Ambiguous multi-key providers (choose an active key before `uw sync`):");
    for (const amb of res.ambiguousKeys) {
      lines.push(`    - ${amb.provider}: ${amb.ids.join(", ")}`);
      lines.push(`      -> uw --uw-home "${res.to.uwHome}" key choose --provider ${amb.provider} --id ${amb.ids[0]}`);
    }
  }

  if (res.skippedProviders.length > 0) {
    lines.push("", "  Skipped non-LLM / invalid providers:");
    for (const s of res.skippedProviders) {
      lines.push(`    - ${s.provider}: ${s.reason}`);
    }
  }

  if (res.warnings.length > 0) {
    lines.push("", "  Warnings:");
    for (const w of res.warnings) lines.push(`    - ${w}`);
  }

  return {
    exitCode: 0,
    data: res,
    text: lines.join("\n"),
  };
}
