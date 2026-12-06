// Schema, validator, loader, and atomic saver for `$UW_HOME/config.json`.
import fs from "node:fs";
import { writeJsonAtomic, readJsonStrict } from "../util/atomic.mjs";
import { resolveUwHome, uwPaths } from "./paths.mjs";
import { HARNESS_POLICY_DEFAULTS, validateOwner } from "../policy/compiler.mjs";

export const SCHEMA_VERSION = 1;

export const VALID_ADAPTERS = Object.freeze(["dsh", "ccr"]);
export const VALID_VAULT_BACKENDS = Object.freeze([
  "auto",
  "wincred",
  "wsl-wincred",
  "libsecret",
  "keychain",
  "file-enc",
]);
export const VALID_TRANSPORTS = Object.freeze(["auto", "direct", "ccr"]);
export const VALID_CATALOG_SOURCES = Object.freeze([
  "models.dev",
  "litellm",
  "openrouter",
]);
export const VALID_DAYS = Object.freeze([
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
]);

export class ConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
  }
}

/**
 * Return a fresh copy of the default UltimateWrap configuration.
 */
export function defaultConfig() {
  return {
    schemaVersion: SCHEMA_VERSION,
    adapters: ["dsh"],
    vault: {
      backend: "auto",
      dir: null,
    },
    bench: {
      primaryTransport: "auto",
      maxSpendUsd: 5.0,
      maxRowCostUsd: 0.1,
      sliceMinutes: 150,
      maxSlices: 4,
      ttlDays: 6,
    },
    catalog: {
      sources: ["models.dev", "litellm", "openrouter"],
      refreshIntervalDays: 7,
    },
    schedule: {
      enabled: false,
      dayOfWeek: "sunday",
      hour: 3,
      minute: 0,
      excludedKeys: [],
    },
    extensions: {
      enabled: true,
      allow: [],
    },
    dsh: {
      profileDirs: [],
      policy: null,
    },
  };
}

const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

function fail(msg) {
  throw new ConfigError("E_CONFIG_INVALID", `Invalid config: ${msg}`);
}

function assertFiniteNonNeg(val, field) {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    fail(`${field} must be a non-negative finite number`);
  }
  return val;
}

function assertIntRange(val, min, max, field) {
  if (!Number.isInteger(val) || val < min || val > max) {
    fail(`${field} must be an integer between ${min} and ${max}`);
  }
  return val;
}

/**
 * Validate and normalize a raw configuration object against schema version 1.
 * Missing optional subsections are populated from `defaultConfig()`.
 * Throws `ConfigError` on any invalid field or unsupported schema version.
 */
export function validateConfig(raw) {
  if (!isPlainObject(raw)) fail("root value must be a JSON object");
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    fail(`schemaVersion must be ${SCHEMA_VERSION}, got ${JSON.stringify(raw.schemaVersion)}`);
  }

  const def = defaultConfig();

  // adapters
  let adapters = def.adapters;
  if (raw.adapters !== undefined) {
    if (!Array.isArray(raw.adapters)) fail("adapters must be an array");
    const seen = new Set();
    adapters = [];
    for (const item of raw.adapters) {
      if (typeof item !== "string" || !VALID_ADAPTERS.includes(item)) {
        fail(`adapters contains invalid entry ${JSON.stringify(item)}; valid: ${VALID_ADAPTERS.join(", ")}`);
      }
      if (seen.has(item)) fail(`adapters contains duplicate entry ${JSON.stringify(item)}`);
      seen.add(item);
      adapters.push(item);
    }
  }

  // vault
  let vault = def.vault;
  if (raw.vault !== undefined) {
    if (!isPlainObject(raw.vault)) fail("vault must be an object");
    const backend = raw.vault.backend ?? def.vault.backend;
    if (typeof backend !== "string" || !VALID_VAULT_BACKENDS.includes(backend)) {
      fail(`vault.backend must be one of ${VALID_VAULT_BACKENDS.join(", ")}`);
    }
    const dir = raw.vault.dir === undefined ? def.vault.dir : raw.vault.dir;
    if (dir !== null && (typeof dir !== "string" || dir.trim() === "")) {
      fail("vault.dir must be null or a non-empty string");
    }
    vault = { backend, dir };
  }

  // bench
  let bench = def.bench;
  if (raw.bench !== undefined) {
    if (!isPlainObject(raw.bench)) fail("bench must be an object");
    const primaryTransport = raw.bench.primaryTransport ?? def.bench.primaryTransport;
    if (typeof primaryTransport !== "string" || !VALID_TRANSPORTS.includes(primaryTransport)) {
      fail(`bench.primaryTransport must be one of ${VALID_TRANSPORTS.join(", ")}`);
    }
    const maxSpendUsd = assertFiniteNonNeg(
      raw.bench.maxSpendUsd ?? def.bench.maxSpendUsd,
      "bench.maxSpendUsd",
    );
    const maxRowCostUsd = assertFiniteNonNeg(
      raw.bench.maxRowCostUsd ?? def.bench.maxRowCostUsd,
      "bench.maxRowCostUsd",
    );
    const sliceMinutes = assertIntRange(
      raw.bench.sliceMinutes ?? def.bench.sliceMinutes,
      1,
      10080,
      "bench.sliceMinutes",
    );
    const maxSlices = assertIntRange(
      raw.bench.maxSlices ?? def.bench.maxSlices,
      1,
      1000,
      "bench.maxSlices",
    );
    const ttlDays = assertIntRange(
      raw.bench.ttlDays ?? def.bench.ttlDays,
      1,
      365,
      "bench.ttlDays",
    );
    bench = { primaryTransport, maxSpendUsd, maxRowCostUsd, sliceMinutes, maxSlices, ttlDays };
  }

  // catalog
  let catalog = def.catalog;
  if (raw.catalog !== undefined) {
    if (!isPlainObject(raw.catalog)) fail("catalog must be an object");
    let sources = def.catalog.sources;
    if (raw.catalog.sources !== undefined) {
      if (!Array.isArray(raw.catalog.sources)) fail("catalog.sources must be an array");
      const seen = new Set();
      sources = [];
      for (const s of raw.catalog.sources) {
        if (typeof s !== "string" || !VALID_CATALOG_SOURCES.includes(s)) {
          fail(`catalog.sources contains invalid entry ${JSON.stringify(s)}; valid: ${VALID_CATALOG_SOURCES.join(", ")}`);
        }
        if (seen.has(s)) fail(`catalog.sources contains duplicate entry ${JSON.stringify(s)}`);
        seen.add(s);
        sources.push(s);
      }
    }
    const refreshIntervalDays = assertIntRange(
      raw.catalog.refreshIntervalDays ?? def.catalog.refreshIntervalDays,
      1,
      365,
      "catalog.refreshIntervalDays",
    );
    catalog = { sources, refreshIntervalDays };
  }

  // schedule
  let schedule = def.schedule;
  if (raw.schedule !== undefined) {
    if (!isPlainObject(raw.schedule)) fail("schedule must be an object");
    const enabled = raw.schedule.enabled ?? def.schedule.enabled;
    if (typeof enabled !== "boolean") fail("schedule.enabled must be a boolean");
    const rawDay = raw.schedule.dayOfWeek ?? def.schedule.dayOfWeek;
    if (typeof rawDay !== "string" || !VALID_DAYS.includes(rawDay.toLowerCase())) {
      fail(`schedule.dayOfWeek must be one of ${VALID_DAYS.join(", ")}`);
    }
    const dayOfWeek = rawDay.toLowerCase();
    const hour = assertIntRange(raw.schedule.hour ?? def.schedule.hour, 0, 23, "schedule.hour");
    const minute = assertIntRange(raw.schedule.minute ?? def.schedule.minute, 0, 59, "schedule.minute");
    let excludedKeys = def.schedule.excludedKeys;
    if (raw.schedule.excludedKeys !== undefined) {
      if (!Array.isArray(raw.schedule.excludedKeys)) fail("schedule.excludedKeys must be an array");
      excludedKeys = [];
      for (const id of raw.schedule.excludedKeys) {
        if (typeof id !== "string" || id.trim() === "") {
          fail("schedule.excludedKeys entries must be non-empty strings");
        }
        const normalized = id.trim().replace(/^LLMKEY:/, "");
        if (normalized && !excludedKeys.includes(normalized)) excludedKeys.push(normalized);
      }
    }
    schedule = { enabled, dayOfWeek, hour, minute, excludedKeys };
  }

  // extensions
  let extensions = def.extensions;
  if (raw.extensions !== undefined) {
    if (!isPlainObject(raw.extensions)) fail("extensions must be an object");
    const enabled = raw.extensions.enabled ?? def.extensions.enabled;
    if (typeof enabled !== "boolean") fail("extensions.enabled must be a boolean");
    let allow = def.extensions.allow;
    if (raw.extensions.allow !== undefined) {
      if (!Array.isArray(raw.extensions.allow)) fail("extensions.allow must be an array");
      allow = [];
      for (const id of raw.extensions.allow) {
        if (typeof id !== "string" || id.trim() === "") {
          fail("extensions.allow entries must be non-empty strings");
        }
        if (!allow.includes(id)) allow.push(id);
      }
    }
    extensions = { enabled, allow };
  }

  // dsh (multi-profile / cross-platform Windows+WSL profile sync targets + optional policy override)
  let dsh = def.dsh;
  if (raw.dsh !== undefined) {
    if (!isPlainObject(raw.dsh)) fail("dsh must be an object");
    let profileDirs = def.dsh.profileDirs;
    if (raw.dsh.profileDirs !== undefined) {
      if (!Array.isArray(raw.dsh.profileDirs)) fail("dsh.profileDirs must be an array");
      profileDirs = [];
      for (const p of raw.dsh.profileDirs) {
        if (typeof p !== "string" || p.trim() === "") {
          fail("dsh.profileDirs entries must be non-empty strings");
        }
        const trimmed = p.trim();
        if (!profileDirs.includes(trimmed)) profileDirs.push(trimmed);
      }
    }
    let policy = def.dsh.policy;
    if (raw.dsh.policy !== undefined && raw.dsh.policy !== null) {
      if (!isPlainObject(raw.dsh.policy)) fail("dsh.policy must be null or an object");
      try {
        policy = validateOwner(
          { ...HARNESS_POLICY_DEFAULTS.dsh, ...raw.dsh.policy },
          { allowHarnesses: false },
        );
      } catch (err) {
        fail(`dsh.policy: ${err?.message ?? String(err)}`);
      }
    }
    dsh = { profileDirs, policy };
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    adapters,
    vault,
    bench,
    catalog,
    schedule,
    extensions,
    dsh,
  };
}

/**
 * Resolve the effective primary transport (`"direct"` or `"ccr"`) for benchmarking
 * and probing from the validated configuration.
 *
 * - `"auto"`: `"direct"` when `"dsh"` is enabled (including when both are enabled)
 *   or when no adapters are enabled yet; `"ccr"` when ONLY `"ccr"` is enabled.
 * - `"direct"`: always returns `"direct"`.
 * - `"ccr"`: returns `"ccr"` only if `"ccr"` is enabled in `config.adapters`;
 *   otherwise throws `ConfigError("E_TRANSPORT_UNAVAILABLE")`.
 */
export function resolvePrimaryTransport(config) {
  const adapters = Array.isArray(config?.adapters) ? config.adapters : [];
  const hasDsh = adapters.includes("dsh");
  const hasCcr = adapters.includes("ccr");
  const pref = config?.bench?.primaryTransport ?? "auto";

  if (!VALID_TRANSPORTS.includes(pref)) {
    throw new ConfigError(
      "E_CONFIG_INVALID",
      `Invalid bench.primaryTransport: ${JSON.stringify(pref)}`,
    );
  }
  if (pref === "ccr") {
    if (!hasCcr) {
      throw new ConfigError(
        "E_TRANSPORT_UNAVAILABLE",
        'bench.primaryTransport is "ccr", but the "ccr" adapter is not enabled in config.adapters',
      );
    }
    return "ccr";
  }
  if (pref === "direct") return "direct";
  // "auto"
  if (hasDsh) return "direct";
  if (hasCcr) return "ccr";
  return "direct";
}

/**
 * Load and validate `$UW_HOME/config.json`.
 * Returns `defaultConfig()` when the file does not exist yet.
 * Throws `ConfigError` when the file exists but is unreadable, corrupt JSON, or invalid.
 */
export function loadConfig(uwHome = resolveUwHome()) {
  const { configFile } = uwPaths(uwHome);
  if (!fs.existsSync(configFile)) return defaultConfig();
  let raw;
  try {
    raw = readJsonStrict(configFile);
  } catch (err) {
    throw new ConfigError(
      "E_CONFIG_READ",
      `Failed to read config ${configFile}: ${err?.message ?? String(err)}`,
    );
  }
  return validateConfig(raw);
}

/**
 * Normalize a key id (stripping an optional `LLMKEY:` credential target prefix).
 */
export function normalizeScheduleKeyId(keyId) {
  return String(keyId ?? "").trim().replace(/^LLMKEY:/, "");
}

/**
 * Return `true` when `keyId` is included in the weekly refresh scheduler (the default
 * unless explicitly listed in `schedule.excludedKeys`).
 */
export function isKeyScheduledForRefresh(schedule, keyId) {
  const id = normalizeScheduleKeyId(keyId);
  if (!id) return true;
  const list = Array.isArray(schedule?.excludedKeys) ? schedule.excludedKeys : [];
  for (const item of list) {
    if (normalizeScheduleKeyId(item) === id) return false;
  }
  return true;
}

/**
 * Validate and atomically save `$UW_HOME/config.json`.
 * Returns the validated configuration object.
 */
export function saveConfig(config, uwHome = resolveUwHome()) {
  const validated = validateConfig(config);
  const { configFile } = uwPaths(uwHome);
  writeJsonAtomic(configFile, validated);
  return validated;
}
