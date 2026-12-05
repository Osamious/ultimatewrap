// Dynamic optional adapter discovery and transport registry wiring.
// Adapters are ONLY imported when enabled in `$UW_HOME/config.json` (or when
// probing installed adapters for `uw --help` / `uw init`).
import {
  CORE_VERSION,
  createTransportRegistry,
  createDirectTransport,
  resolvePrimaryTransport,
} from "@uw/core";

export const ADAPTER_PACKAGES = Object.freeze({
  dsh: "@uw/adapter-dsh",
  ccr: "@uw/adapter-ccr",
});

export async function defaultAdapterImporter(pkgName) {
  return import(pkgName);
}

/**
 * Probe which optional harness adapter packages are installed in this environment.
 */
export async function detectInstalledAdapters({ importer = defaultAdapterImporter } = {}) {
  const found = [];
  for (const [id, pkg] of Object.entries(ADAPTER_PACKAGES)) {
    try {
      const mod = await importer(pkg);
      found.push({ id, pkg, info: mod.describeAdapter?.() ?? { id } });
    } catch {
      // Optional adapter is not installed.
    }
  }
  return { coreVersion: CORE_VERSION, adapters: found };
}

/**
 * Dynamically import ONLY the adapters enabled in `config.adapters`.
 */
export async function loadEnabledAdapters(
  config,
  { importer = defaultAdapterImporter, only = null } = {},
) {
  const enabled = Array.isArray(config?.adapters) ? config.adapters : [];
  const targets = only && only !== "all" ? enabled.filter((a) => a === only) : enabled;
  const loaded = new Map();
  const missing = [];

  for (const id of targets) {
    const pkg = ADAPTER_PACKAGES[id];
    if (!pkg) continue;
    try {
      const mod = await importer(pkg);
      loaded.set(id, mod);
    } catch (err) {
      missing.push({ id, pkg, message: err?.message ?? String(err) });
    }
  }

  return { loaded, missing };
}

/**
 * Build the `@uw/core` TransportRegistry for the active config:
 * always registers the built-in `direct` transport, and registers adapter
 * transports (such as `"ccr"`) ONLY when that adapter is enabled and loaded.
 */
export function buildTransportRegistry({
  config,
  loadedAdapters = new Map(),
  fetchImpl = globalThis.fetch,
  env = process.env,
} = {}) {
  const registry = createTransportRegistry([createDirectTransport({ fetchImpl })]);
  for (const [, mod] of loadedAdapters) {
    if (typeof mod?.registerTransports === "function") {
      mod.registerTransports(registry, { fetchImpl, env });
    }
  }
  const primaryName = resolvePrimaryTransport(config);
  return { registry, primaryName };
}
