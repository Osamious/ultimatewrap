import os from "node:os";
import path from "node:path";

const WIN_DRIVE_RE = /^([A-Za-z]):[\\/](.*)$/;
const WSL_MNT_RE = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/;

/**
 * Normalize cross-platform path strings when a shared Windows+WSL config.json
 * stores a host-specific path (e.g. `C:\Users\...` read from WSL, or `/mnt/c/...`
 * read from Windows).
 */
export function normalizeCrossPlatformPath(rawPath, { platform = process.platform } = {}) {
  const s = String(rawPath ?? "").trim();
  if (!s) return s;
  if (platform !== "win32") {
    const m = WIN_DRIVE_RE.exec(s);
    if (m) {
      const drive = m[1].toLowerCase();
      const rest = m[2].replace(/\\/g, "/");
      return `/mnt/${drive}/${rest}`;
    }
  } else {
    const m = WSL_MNT_RE.exec(s);
    if (m) {
      const drive = m[1].toUpperCase();
      const rest = (m[2] ?? "").replace(/\//g, "\\");
      return `${drive}:\\${rest}`;
    }
  }
  return s;
}

/**
 * Resolve the UW runtime home directory (`$UW_HOME`, default `~/.uw`).
 * Code never stores runtime state inside the repository directory.
 */
export function resolveUwHome({ env = process.env, homedir = os.homedir(), platform = process.platform } = {}) {
  const override = env?.UW_HOME && String(env.UW_HOME).trim();
  return override ? path.resolve(normalizeCrossPlatformPath(override, { platform })) : path.join(homedir, ".uw");
}

/**
 * Resolve the vault metadata directory (`$UW_VAULT_DIR`, default `~/.llmkeys` for
 * backward compatibility with existing setups or `<uwHome>/vault` when configured).
 */
export function resolveVaultDir({ env = process.env, homedir = os.homedir(), vaultDir = null, platform = process.platform } = {}) {
  if (vaultDir && String(vaultDir).trim()) {
    return path.resolve(normalizeCrossPlatformPath(vaultDir, { platform }));
  }
  const override = env?.UW_VAULT_DIR && String(env.UW_VAULT_DIR).trim();
  if (override) return path.resolve(normalizeCrossPlatformPath(override, { platform }));
  return path.join(homedir, ".llmkeys");
}

/**
 * Canonical paths inside `$UW_HOME`.
 */
export function uwPaths(uwHome = resolveUwHome()) {
  const root = path.resolve(uwHome);
  return {
    root,
    configFile: path.join(root, "config.json"),
    catalogDir: path.join(root, "catalog"),
    catalogModelsFile: path.join(root, "catalog", "models.json"),
    inventoryFile: path.join(root, "catalog", "inventory.json"),
    extraModelsFile: path.join(root, "catalog", "extra-models.json"),
    stateDir: path.join(root, "state"),
    discoveredFile: path.join(root, "state", "discovered.json"),
    benchFile: path.join(root, "state", "bench.json"),
    fidelityFile: path.join(root, "state", "fidelity.json"),
    healthFile: path.join(root, "state", "provider-health.json"),
    policyOwnerFile: path.join(root, "state", "policy-owner.json"),
    policyCompiledFile: path.join(root, "state", "policy.json"),
    refreshStateFile: path.join(root, "state", "weekly-refresh.json"),
    extensionsDir: path.join(root, "extensions"),
    logsDir: path.join(root, "logs"),
    backupsDir: path.join(root, "backups"),
  };
}
