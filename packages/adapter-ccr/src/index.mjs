// @uw/adapter-ccr — Optional Claude Code + CCR adapter for UltimateWrap.
// Loaded ONLY when `"ccr"` is enabled in `$UW_HOME/config.json`.
// Strictly isolated from any other harness adapter; depends only on @uw/core.
import {
  CORE_VERSION,
  loadInventory,
  loadConfig,
  createVaultBackend,
  resolveUwHome,
  resolveVaultDir,
  uwPaths,
} from "@uw/core";
import { applyCcrConfig } from "./apply.mjs";
import { runCcrDoctor } from "./doctor.mjs";
import { registerCcrTransport } from "./transport.mjs";

export const ADAPTER_ID = "ccr";
export const ADAPTER_DISPLAY_NAME = "Claude Code + CCR";
export const REQUIRES_CORE = CORE_VERSION;

export function describeAdapter() {
  return {
    id: ADAPTER_ID,
    name: ADAPTER_DISPLAY_NAME,
    requiresCore: REQUIRES_CORE,
    router: "claude-code-router",
    implemented: true,
  };
}

/**
 * Standard adapter `sync` entrypoint invoked by `@uw/cli` (`uw sync` / `uw refresh`).
 */
export async function syncCcrAdapter({
  uwHome = resolveUwHome(),
  inventory = null,
  configFile = null,
  backend = null,
  dryRun = false,
  noRestart = true,
  env = process.env,
  rpcImpl = undefined,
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

  let resolveSecret = () => null;
  if (!dryRun) {
    const cfg = loadConfig(uwHome);
    const vaultDir = resolveVaultDir({ env, vaultDir: cfg.vault?.dir });
    const vaultBackend =
      backend ??
      createVaultBackend({
        configured: cfg.vault?.backend ?? "auto",
        vaultDir,
        env,
      });
    resolveSecret = (target) => (target ? vaultBackend.get(target) : null);
  }

  const res = await applyCcrConfig({
    inventory: inv,
    uwHome,
    configFile,
    resolveSecret,
    dryRun,
    noRestart,
    ...(rpcImpl ? { rpcImpl } : {}),
    env,
    now,
  });

  return {
    adapter: ADAPTER_ID,
    ...res,
  };
}

export const syncAdapter = syncCcrAdapter;
export const doctorAdapter = runCcrDoctor;
export const registerTransports = registerCcrTransport;

export * from "./client.mjs";
export * from "./cc-contract.mjs";
export * from "./ccr-patches.mjs";
export * from "./apply.mjs";
export * from "./health-watch.mjs";
export * from "./transport.mjs";
export * from "./picker.mjs";
export * from "./doctor.mjs";
