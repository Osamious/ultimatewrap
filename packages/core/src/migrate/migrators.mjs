// Legacy-to-modular schema migrators and staged workspace cutover engine.
//
// Converts legacy `~/.uw` + `~/.llmkeys` state into `@uw/core`'s canonical schemas:
//   - `providers.json` (array -> provider-keyed object, wireApi -> wire, nested extraHeaders flattened)
//   - `registry.json` (array -> `{ schemaVersion: 1, keys }`)
//   - `key-choices.json` (preserved + optional inference from legacy `catalog/snapshot.json`)
//   - `state/bench.json` (schema 1 compact keys -> schemaVersion 2 multi-transport records)
//   - `state/tool-fidelity.json` -> `state/fidelity.json` (schemaVersion 1)
//   - `state/provider-health.json` + optional `ccr-health-watch.json` -> canonical health store v1
//   - `<vaultDir>/subagent-policy.json` -> `state/policy-owner.json` (`enforcement` -> `enforce`)
//   - `catalog/snapshot.json` -> `state/discovered.json` (seed when live discovery cache absent)
//   - `catalog/models.json` (validated `schemaVersion: 2` copy)
//   - `config.json` (generated/updated for target adapters & DSH profileDirs)
//
// Plaintext secrets are NEVER read, copied, or written — they remain exclusively
// in the OS credential vault under `LLMKEY:<id>`.
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic, readJsonOr } from "../util/atomic.mjs";
import { resolveUwHome, resolveVaultDir, uwPaths } from "../config/paths.mjs";
import { defaultConfig, validateConfig, saveConfig } from "../config/schema.mjs";
import {
  AUTH_HEADER_RE,
  resolveWireProtocol,
  validateProviderProfile,
  validateCatalogAs,
} from "../vault/providers.mjs";
import {
  vaultMetadataPaths,
  filterRegistry,
  chooseKeys,
  AmbiguousKeysError,
} from "../vault/store.mjs";
import { assertCatalogSchema } from "../catalog/store.mjs";
import { DISCOVERED_SCHEMA } from "../discovery/discover.mjs";
import { BENCH_SCHEMA, cleanBenchRecord } from "../bench/bench-data.mjs";
import { HEALTH_SCHEMA_VERSION, emptyHealthStore, classifyOutcome } from "../health/store.mjs";
import { POLICY_SCHEMA_VERSION, OWNER_DEFAULTS, validateOwner } from "../policy/compiler.mjs";

export const MIGRATION_SCHEMA_VERSION = 1;

export const PASSTHROUGH_STATE_FILES = Object.freeze([
  "capabilities.json",
  "hud-install.json",
  "handoff.json",
  "ccr-health-watch.json",
]);

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function flattenExtraHeaders(raw, providerName, warnings) {
  if (!isPlainObject(raw)) return null;
  let source = raw;
  // Legacy providers stored per-route header maps under `{ default: { Header: "val" } }`
  if (isPlainObject(raw.default) && Object.keys(raw).every((k) => isPlainObject(raw[k]))) {
    source = raw.default;
  }
  const clean = {};
  for (const [k, v] of Object.entries(source)) {
    if (AUTH_HEADER_RE.test(k)) {
      warnings.push(`${providerName}: stripped forbidden auth header "${k}" from extraHeaders`);
      continue;
    }
    if (typeof v === "string") {
      clean[k] = v;
    } else if (v !== null && v !== undefined) {
      warnings.push(`${providerName}: skipped non-string extraHeaders["${k}"]`);
    }
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

/**
 * Migrate legacy `providers.json` (array of provider objects) or normalize an existing
 * provider map into `@uw/core`'s canonical provider map.
 */
export function migrateProviders(rawProviders) {
  const warnings = [];
  const skipped = [];
  const alreadyCanonical = isPlainObject(rawProviders);

  const entries = Array.isArray(rawProviders)
    ? rawProviders.map((item) => [item?.provider, item])
    : isPlainObject(rawProviders)
      ? Object.entries(rawProviders).map(([name, item]) => [name, { provider: name, ...item }])
      : [];

  const providers = {};
  for (const [rawName, item] of entries) {
    if (!isPlainObject(item)) {
      skipped.push({ provider: String(rawName ?? "(unknown)"), reason: "not-an-object" });
      continue;
    }
    const name = String(rawName ?? item.provider ?? "").trim();
    if (!name) {
      skipped.push({ provider: "(unnamed)", reason: "missing-provider-name" });
      continue;
    }
    const proto = String(item.protocol ?? "").trim().toLowerCase();
    if (proto === "generic") {
      skipped.push({ provider: name, reason: "non-llm-generic-protocol" });
      continue;
    }

    const candidate = { ...item, provider: name };
    if (candidate.extraHeaders !== undefined) {
      const flat = flattenExtraHeaders(candidate.extraHeaders, name, warnings);
      if (flat) candidate.extraHeaders = flat;
      else delete candidate.extraHeaders;
    }

    try {
      const wire = resolveWireProtocol(candidate);
      const validated = validateProviderProfile({ ...candidate, wire });
      const { provider: _dropName, ...stored } = validated;
      providers[name] = stored;
    } catch (err) {
      skipped.push({ provider: name, reason: err?.code ?? "invalid-profile", detail: err?.message ?? String(err) });
    }
  }

  // Ensure `catalogAs` links do not contain self-references or cycles
  try {
    validateCatalogAs(providers);
  } catch (err) {
    warnings.push(`catalogAs validation issue: ${err?.message ?? err}`);
  }

  return {
    providers,
    migratedCount: Object.keys(providers).length,
    skipped,
    warnings,
    alreadyCanonical,
  };
}

/**
 * Migrate legacy `registry.json` (bare array) or pass through canonical `{ schemaVersion: 1, keys }`.
 */
export function migrateRegistry(rawRegistry) {
  const alreadyCanonical =
    isPlainObject(rawRegistry) && rawRegistry.schemaVersion === 1 && Array.isArray(rawRegistry.keys);
  const rawList = Array.isArray(rawRegistry)
    ? rawRegistry
    : Array.isArray(rawRegistry?.keys)
      ? rawRegistry.keys
      : [];

  const keys = [];
  const seen = new Set();
  for (const entry of rawList) {
    if (!isPlainObject(entry) || !entry.id || !entry.provider) continue;
    const id = String(entry.id).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    keys.push({
      ...entry,
      id,
      provider: String(entry.provider).trim(),
    });
  }

  return {
    registry: { schemaVersion: 1, keys },
    count: keys.length,
    alreadyCanonical,
  };
}

/**
 * Preserve existing `key-choices.json`, optionally infer missing multi-key choices
 * from legacy `catalog/snapshot.json`, and report any remaining ambiguous providers.
 */
export function migrateKeyChoices(rawChoices, { registry = [], providers = {}, snapshot = null } = {}) {
  const choices = isPlainObject(rawChoices) ? { ...rawChoices } : {};
  const inferred = {};
  const filtered = filterRegistry(registry, providers);

  // Build provider -> Set(active key ids)
  const activeByProvider = new Map();
  for (const entry of filtered) {
    if (!activeByProvider.has(entry.provider)) activeByProvider.set(entry.provider, new Set());
    activeByProvider.get(entry.provider).add(entry.id);
  }

  // Try inferring missing choices from legacy snapshot rows (`{ provider, keyId }`)
  if (Array.isArray(snapshot?.rows)) {
    for (const row of snapshot.rows) {
      const prov = row?.provider;
      const keyId = row?.keyId;
      if (!prov || !keyId) continue;
      const activeIds = activeByProvider.get(prov);
      if (!activeIds || activeIds.size <= 1) continue;
      if (!choices[prov] && activeIds.has(keyId)) {
        choices[prov] = keyId;
        inferred[prov] = keyId;
      }
    }
  }

  let ambiguous = [];
  try {
    chooseKeys(filtered, choices);
  } catch (err) {
    if (err instanceof AmbiguousKeysError) {
      ambiguous = err.ambiguous;
    } else {
      throw err;
    }
  }

  return { choices, inferred, ambiguous };
}

/**
 * Migrate legacy `state/bench.json` (`schema: 1`, `{ models: { key: { s, t, d, o, a, p, m, k, w } } }`)
 * into canonical `@uw/core` `BENCH_SCHEMA = 2` multi-transport format.
 */
export function migrateBenchStore(rawBench, { defaultTransport = "ccr", now = () => new Date() } = {}) {
  if (isPlainObject(rawBench) && rawBench.schemaVersion === BENCH_SCHEMA && isPlainObject(rawBench.records)) {
    return {
      store: rawBench,
      migratedCount: Object.keys(rawBench.records).length,
      droppedCount: 0,
      alreadyCanonical: true,
    };
  }

  const models = isPlainObject(rawBench?.models) ? rawBench.models : {};
  const records = {};
  let migratedCount = 0;
  let droppedCount = 0;

  for (const [key, raw] of Object.entries(models)) {
    if (!isPlainObject(raw) || typeof raw.s !== "string") {
      droppedCount += 1;
      continue;
    }
    const atIso = Number.isFinite(raw.a)
      ? new Date(raw.a > 1e12 ? raw.a : raw.a * 1000).toISOString()
      : typeof rawBench?.generatedAt === "string"
        ? rawBench.generatedAt
        : null;

    const clean = cleanBenchRecord({
      status: raw.s,
      transport: defaultTransport,
      at: atIso,
      httpStatus: null,
      ttftMs: Number.isFinite(raw.t) ? raw.t : null,
      durationMs: Number.isFinite(raw.d) ? raw.d : null,
      inputTokens: null,
      outputTokens: Number.isFinite(raw.o) ? raw.o : null,
      costUsd: null,
      preview: typeof raw.p === "string" ? raw.p : "",
      message: typeof raw.m === "string" ? raw.m : "",
      thinkingOnly: raw.k === 1,
      skipReason: typeof raw.w === "string" && raw.w ? raw.w : null,
    });

    if (!clean) {
      droppedCount += 1;
      continue;
    }

    records[key] = {
      primaryTransport: defaultTransport,
      byTransport: {
        [defaultTransport]: clean,
      },
    };
    migratedCount += 1;
  }

  return {
    store: {
      schemaVersion: BENCH_SCHEMA,
      updatedAt:
        typeof rawBench?.generatedAt === "string" ? rawBench.generatedAt : now().toISOString(),
      records,
    },
    migratedCount,
    droppedCount,
    alreadyCanonical: false,
  };
}

const VALID_FIDELITY_TIERS = new Set(["v", "t", "x", "u"]);

/**
 * Migrate legacy `state/tool-fidelity.json` (`schema: 1`, `{ models: { key: { t, ok, at, ... } } }`)
 * into canonical `$UW_HOME/state/fidelity.json` (`schemaVersion: 1`).
 */
export function migrateFidelityStore(rawFidelity, { defaultTransport = "ccr", now = () => new Date() } = {}) {
  if (
    isPlainObject(rawFidelity) &&
    rawFidelity.schemaVersion === 1 &&
    isPlainObject(rawFidelity.models) &&
    rawFidelity.schema === undefined
  ) {
    return {
      store: rawFidelity,
      migratedCount: Object.keys(rawFidelity.models).length,
      alreadyCanonical: true,
    };
  }

  const rawModels = isPlainObject(rawFidelity?.models) ? rawFidelity.models : {};
  const models = {};
  let migratedCount = 0;

  for (const [key, rec] of Object.entries(rawModels)) {
    if (!isPlainObject(rec)) continue;
    const rawTier = String(rec.tier ?? rec.t ?? "u").trim().toLowerCase();
    const tier = VALID_FIDELITY_TIERS.has(rawTier) ? rawTier : "u";
    const entry = {
      tier,
      ok: Boolean(rec.ok ?? tier === "v"),
      transport: typeof rec.transport === "string" && rec.transport ? rec.transport : defaultTransport,
      at: typeof rec.at === "string" ? rec.at : null,
    };
    if (Number.isInteger(rec.lv)) entry.level = rec.lv;
    if (typeof rec.lvr === "string") entry.levelResults = rec.lvr;
    if (Number.isFinite(rec.maxBytes)) entry.maxBytes = rec.maxBytes;
    if (typeof rec.why === "string" && rec.why) entry.reason = rec.why;
    models[key] = entry;
    migratedCount += 1;
  }

  return {
    store: {
      schemaVersion: 1,
      updatedAt:
        typeof rawFidelity?.generatedAt === "string"
          ? rawFidelity.generatedAt
          : now().toISOString(),
      models,
    },
    migratedCount,
    alreadyCanonical: false,
  };
}

function normalizeEpochMs(val) {
  if (!Number.isFinite(val) || val <= 0) return null;
  return val > 1e12 ? Math.trunc(val) : Math.trunc(val * 1000);
}

function buildMigratedHealthBucket({ kind, source, atMs, cooldownUntilMs = null, lastOkAtMs = null }) {
  const atIso = new Date(atMs).toISOString();
  const lastOkAt = lastOkAtMs ? new Date(lastOkAtMs).toISOString() : kind === "ok" ? atIso : null;
  const isFailure = kind !== "ok";
  return {
    lastKind: kind,
    lastSource: source,
    lastAt: atIso,
    lastOkAt,
    lastHttpStatus: null,
    lastError: null,
    lastTtftMs: null,
    lastDurationMs: null,
    lastTokPerSec: null,
    consecutiveFailures: isFailure ? 1 : 0,
    cooldownUntilMs: isFailure ? cooldownUntilMs : null,
    cooldownUntil: isFailure && cooldownUntilMs ? new Date(cooldownUntilMs).toISOString() : null,
    cooldownReason: isFailure && cooldownUntilMs ? kind : null,
    bySource: {
      [source]: {
        lastKind: kind,
        lastAt: atIso,
        lastOkAt,
        httpStatus: null,
        ttftMs: null,
        durationMs: null,
        tokPerSec: null,
        error: null,
      },
    },
    events: [{ kind, source, atMs }],
  };
}

/**
 * Migrate legacy `state/provider-health.json` (plus optional `state/ccr-health-watch.json`
 * `lastOkAt` entries) into canonical `@uw/core` `HEALTH_SCHEMA_VERSION = 1`.
 */
export function migrateHealthStore(
  rawHealth,
  { legacyWatch = null, source = "ccr", now = () => new Date() } = {},
) {
  if (isPlainObject(rawHealth) && rawHealth.schemaVersion === HEALTH_SCHEMA_VERSION) {
    return {
      store: rawHealth,
      providerCount: Object.keys(rawHealth.providers ?? {}).length,
      modelCount: Object.keys(rawHealth.models ?? {}).length,
      alreadyCanonical: true,
    };
  }

  const nowMs = now().getTime();
  const store = emptyHealthStore();
  store.updatedAt = new Date(nowMs).toISOString();

  const lastOkMap = isPlainObject(legacyWatch?.lastOkAt) ? legacyWatch.lastOkAt : {};

  // 1. Seed successful live model observations from `lastOkAt`
  for (const [mKey, rawTs] of Object.entries(lastOkMap)) {
    const okMs = normalizeEpochMs(rawTs);
    if (!okMs || !mKey.includes("/")) continue;
    store.models[mKey] = buildMigratedHealthBucket({
      kind: "ok",
      source,
      atMs: okMs,
      lastOkAtMs: okMs,
    });
  }

  // 2. Overlay legacy provider & per-model cooldown buckets
  const legacyProviders = isPlainObject(rawHealth?.providers) ? rawHealth.providers : {};
  for (const [provName, entry] of Object.entries(legacyProviders)) {
    if (!isPlainObject(entry)) continue;
    const pCd = normalizeEpochMs(entry.coolingUntil);
    if (entry.status) {
      const kind = classifyOutcome({ kind: entry.status, status: entry.status });
      store.providers[provName] = buildMigratedHealthBucket({
        kind,
        source,
        atMs: nowMs,
        cooldownUntilMs: pCd,
      });
    }
    if (isPlainObject(entry.models)) {
      for (const [modelId, mEntry] of Object.entries(entry.models)) {
        if (!isPlainObject(mEntry) || !mEntry.status) continue;
        const mKey = `${provName}/${modelId}`;
        const mCd = normalizeEpochMs(mEntry.coolingUntil);
        const prevOkMs = normalizeEpochMs(lastOkMap[mKey]);
        const kind = classifyOutcome({ kind: mEntry.status, status: mEntry.status });
        store.models[mKey] = buildMigratedHealthBucket({
          kind,
          source,
          atMs: nowMs,
          cooldownUntilMs: mCd,
          lastOkAtMs: prevOkMs,
        });
      }
    }
  }

  return {
    store,
    providerCount: Object.keys(store.providers).length,
    modelCount: Object.keys(store.models).length,
    alreadyCanonical: false,
  };
}

/**
 * Migrate legacy `~/.llmkeys/subagent-policy.json` (`schema: 1`, `enforcement`)
 * into canonical `$UW_HOME/state/policy-owner.json` (`schemaVersion: 1`, `enforce`).
 */
export function migrateOwnerPolicy(rawOwner) {
  const warnings = [];
  if (!isPlainObject(rawOwner)) {
    return {
      owner: validateOwner(OWNER_DEFAULTS),
      warnings: ["No legacy owner policy found; initialized defaults"],
      alreadyCanonical: false,
    };
  }

  const alreadyCanonical =
    rawOwner.schemaVersion === POLICY_SCHEMA_VERSION &&
    rawOwner.schema === undefined &&
    rawOwner.enforcement === undefined;

  const candidate = {
    schemaVersion: POLICY_SCHEMA_VERSION,
    source: rawOwner.source ?? OWNER_DEFAULTS.source,
    mode: rawOwner.mode ?? OWNER_DEFAULTS.mode,
    freeScope: rawOwner.freeScope ?? OWNER_DEFAULTS.freeScope,
    ctx: rawOwner.ctx ?? OWNER_DEFAULTS.ctx,
    enforce: rawOwner.enforce ?? rawOwner.enforcement ?? OWNER_DEFAULTS.enforce,
    unverified: rawOwner.unverified ?? OWNER_DEFAULTS.unverified,
    allow: Array.isArray(rawOwner.allow) ? rawOwner.allow : [],
    minSet: Number.isInteger(rawOwner.minSet) ? rawOwner.minSet : OWNER_DEFAULTS.minSet,
  };

  try {
    return { owner: validateOwner(candidate), warnings, alreadyCanonical };
  } catch (err) {
    warnings.push(`Legacy owner policy field fell back to defaults (${err?.message ?? err})`);
    return { owner: validateOwner(OWNER_DEFAULTS), warnings, alreadyCanonical: false };
  }
}

/**
 * Seed canonical `$UW_HOME/state/discovered.json` (`DISCOVERED_SCHEMA = 1`) from
 * legacy `catalog/snapshot.json` rows when no direct discovery cache exists yet.
 */
export function migrateDiscoveredFromSnapshot(rawSnapshot, { now = () => new Date() } = {}) {
  const rows = Array.isArray(rawSnapshot?.rows) ? rawSnapshot.rows : [];
  const checkedAt =
    typeof rawSnapshot?.discoveredAsOf === "string"
      ? rawSnapshot.discoveredAsOf
      : typeof rawSnapshot?.builtAt === "string"
        ? rawSnapshot.builtAt
        : now().toISOString();

  const providers = {};
  let modelCount = 0;

  for (const row of rows) {
    const prov = typeof row?.provider === "string" ? row.provider.trim() : "";
    if (!prov || !Array.isArray(row.models)) continue;
    const models = [];
    const seen = new Set();
    for (const m of row.models) {
      const id = typeof m === "string" ? m : typeof m?.id === "string" ? m.id : null;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const entry = { id };
      if (Number.isInteger(m?.ctx) && m.ctx > 0) entry.contextWindow = m.ctx;
      models.push(entry);
    }
    providers[prov] = {
      provider: prov,
      outcome: models.length > 0 ? "ok" : "empty",
      checkedAt,
      models,
      migratedFromSnapshot: true,
    };
    modelCount += models.length;
  }

  return {
    discovered: {
      schemaVersion: DISCOVERED_SCHEMA,
      generatedAt: now().toISOString(),
      providers,
    },
    providerCount: Object.keys(providers).length,
    modelCount,
  };
}

/**
 * Inspect a UW home + vault directory for unmigrated legacy schemas.
 * Used by `uw doctor` and `uw migrate` preflight checks.
 */
export function detectLegacySchemas({
  uwHome = resolveUwHome(),
  vaultDir = resolveVaultDir(),
} = {}) {
  const paths = uwPaths(uwHome);
  const vPaths = vaultMetadataPaths(vaultDir);
  const findings = [];

  if (fs.existsSync(vPaths.providersFile)) {
    const raw = readJsonOr(vPaths.providersFile, null);
    if (Array.isArray(raw)) {
      findings.push({
        id: "providers.array",
        file: vPaths.providersFile,
        summary: `providers.json uses legacy array format (${raw.length} entries)`,
      });
    }
  }

  if (fs.existsSync(vPaths.registryFile)) {
    const raw = readJsonOr(vPaths.registryFile, null);
    if (Array.isArray(raw)) {
      findings.push({
        id: "registry.array",
        file: vPaths.registryFile,
        summary: `registry.json uses legacy bare array format (${raw.length} entries)`,
      });
    }
  }

  if (fs.existsSync(paths.benchFile)) {
    const raw = readJsonOr(paths.benchFile, null);
    if (isPlainObject(raw) && raw.schema === 1 && isPlainObject(raw.models) && !isPlainObject(raw.records)) {
      findings.push({
        id: "bench.v1",
        file: paths.benchFile,
        summary: `bench.json uses legacy schema v1 (${Object.keys(raw.models).length} models)`,
      });
    }
  }

  const legacyFidelityFile = path.join(paths.stateDir, "tool-fidelity.json");
  if (fs.existsSync(legacyFidelityFile) && !fs.existsSync(paths.fidelityFile)) {
    findings.push({
      id: "fidelity.legacy-filename",
      file: legacyFidelityFile,
      summary: "Legacy state/tool-fidelity.json present without canonical state/fidelity.json",
    });
  }

  if (fs.existsSync(paths.healthFile)) {
    const raw = readJsonOr(paths.healthFile, null);
    if (isPlainObject(raw) && raw.schemaVersion !== HEALTH_SCHEMA_VERSION && isPlainObject(raw.providers)) {
      findings.push({
        id: "health.legacy",
        file: paths.healthFile,
        summary: "provider-health.json uses legacy format (missing schemaVersion: 1)",
      });
    }
  }

  const legacyOwnerPolicyFile = path.join(vPaths.dir, "subagent-policy.json");
  if (fs.existsSync(legacyOwnerPolicyFile) && !fs.existsSync(paths.policyOwnerFile)) {
    findings.push({
      id: "policy-owner.legacy-location",
      file: legacyOwnerPolicyFile,
      summary: "Legacy subagent-policy.json present in vault dir without state/policy-owner.json",
    });
  }

  const legacySnapshotFile = path.join(paths.catalogDir, "snapshot.json");
  if (fs.existsSync(legacySnapshotFile) && !fs.existsSync(paths.discoveredFile)) {
    findings.push({
      id: "discovered.from-snapshot",
      file: legacySnapshotFile,
      summary: "Legacy catalog/snapshot.json present without state/discovered.json",
    });
  }

  return {
    hasLegacy: findings.length > 0,
    findings,
  };
}

function backupFiles(files, backupDir) {
  const backedUp = [];
  for (const { src, rel } of files) {
    if (!fs.existsSync(src)) continue;
    const dest = path.join(backupDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    backedUp.push(dest);
  }
  return backedUp;
}

/**
 * Orchestrate a safe, non-destructive (or backup-protected in-place) migration
 * from legacy `~/.uw` + `~/.llmkeys` into target `toUwHome` + `toVaultDir`.
 */
export function migrateLegacyWorkspace({
  fromUwHome = resolveUwHome(),
  fromVaultDir = resolveVaultDir(),
  toUwHome = resolveUwHome(),
  toVaultDir = resolveVaultDir(),
  adapters = ["dsh", "ccr"],
  vaultBackend = "auto",
  profileDirs = [],
  benchTransport = "ccr",
  dryRun = false,
  force = false,
  copyPassthrough = true,
  now = () => new Date(),
} = {}) {
  const srcUw = path.resolve(fromUwHome);
  const srcVault = path.resolve(fromVaultDir);
  const dstUw = path.resolve(toUwHome);
  const dstVault = path.resolve(toVaultDir);

  const inPlaceUw = srcUw.toLowerCase() === dstUw.toLowerCase();
  const inPlaceVault = srcVault.toLowerCase() === dstVault.toLowerCase();
  const inPlace = inPlaceUw || inPlaceVault;

  if (inPlace && !dryRun && !force) {
    return {
      ok: false,
      inPlace,
      dryRun,
      error:
        "Refusing in-place migration without --force. Stage into a parallel --to-uw-home / --to-vault-dir first, or pass --force (which takes an automatic timestamped backup).",
    };
  }

  const srcPaths = uwPaths(srcUw);
  const dstPaths = uwPaths(dstUw);
  const srcVPaths = vaultMetadataPaths(srcVault);
  const dstVPaths = vaultMetadataPaths(dstVault);

  const warnings = [];
  const actions = [];

  // Read legacy inputs
  const rawProviders = fs.existsSync(srcVPaths.providersFile) ? readJsonOr(srcVPaths.providersFile, null) : null;
  const rawRegistry = fs.existsSync(srcVPaths.registryFile) ? readJsonOr(srcVPaths.registryFile, null) : null;
  const rawChoices = fs.existsSync(srcVPaths.keyChoicesFile) ? readJsonOr(srcVPaths.keyChoicesFile, {}) : {};
  const legacySnapshotFile = path.join(srcPaths.catalogDir, "snapshot.json");
  const rawSnapshot = fs.existsSync(legacySnapshotFile) ? readJsonOr(legacySnapshotFile, null) : null;
  const rawBench = fs.existsSync(srcPaths.benchFile) ? readJsonOr(srcPaths.benchFile, null) : null;
  const legacyFidelityFile = path.join(srcPaths.stateDir, "tool-fidelity.json");
  const rawFidelity = fs.existsSync(srcPaths.fidelityFile)
    ? readJsonOr(srcPaths.fidelityFile, null)
    : fs.existsSync(legacyFidelityFile)
      ? readJsonOr(legacyFidelityFile, null)
      : null;
  const rawHealth = fs.existsSync(srcPaths.healthFile) ? readJsonOr(srcPaths.healthFile, null) : null;
  const legacyWatchFile = path.join(srcPaths.stateDir, "ccr-health-watch.json");
  const rawWatch = fs.existsSync(legacyWatchFile) ? readJsonOr(legacyWatchFile, null) : null;
  const legacyOwnerFile = path.join(srcVPaths.dir, "subagent-policy.json");
  const rawOwner = fs.existsSync(srcPaths.policyOwnerFile)
    ? readJsonOr(srcPaths.policyOwnerFile, null)
    : fs.existsSync(legacyOwnerFile)
      ? readJsonOr(legacyOwnerFile, null)
      : null;

  // Run pure schema migrations
  const provRes = migrateProviders(rawProviders ?? {});
  warnings.push(...provRes.warnings);

  const regRes = migrateRegistry(rawRegistry ?? []);
  const choiceRes = migrateKeyChoices(rawChoices, {
    registry: regRes.registry,
    providers: provRes.providers,
    snapshot: rawSnapshot,
  });

  const benchRes = rawBench
    ? migrateBenchStore(rawBench, { defaultTransport: benchTransport, now })
    : null;
  const fidRes = rawFidelity
    ? migrateFidelityStore(rawFidelity, { defaultTransport: benchTransport, now })
    : null;
  const healthRes =
    rawHealth || rawWatch
      ? migrateHealthStore(rawHealth ?? {}, { legacyWatch: rawWatch, source: benchTransport, now })
      : null;
  const ownerRes = migrateOwnerPolicy(rawOwner);
  warnings.push(...ownerRes.warnings);

  let discRes = null;
  if (fs.existsSync(srcPaths.discoveredFile)) {
    const existingDisc = readJsonOr(srcPaths.discoveredFile, null);
    if (existingDisc?.schemaVersion === DISCOVERED_SCHEMA && isPlainObject(existingDisc.providers)) {
      discRes = {
        discovered: existingDisc,
        providerCount: Object.keys(existingDisc.providers).length,
        modelCount: Object.values(existingDisc.providers).reduce(
          (sum, p) => sum + (Array.isArray(p?.models) ? p.models.length : 0),
          0,
        ),
        fromSnapshot: false,
      };
    }
  }
  if (!discRes && rawSnapshot) {
    discRes = { ...migrateDiscoveredFromSnapshot(rawSnapshot, { now }), fromSnapshot: true };
  }

  let catalogValid = false;
  let catalogModelCount = 0;
  if (fs.existsSync(srcPaths.catalogModelsFile)) {
    try {
      const catDoc = readJsonOr(srcPaths.catalogModelsFile, null);
      assertCatalogSchema(catDoc);
      catalogValid = true;
      catalogModelCount = catDoc.models.length;
    } catch (err) {
      warnings.push(`catalog/models.json could not be validated (${err?.message ?? err})`);
    }
  }

  // Target config.json
  const existingDstCfg = fs.existsSync(dstPaths.configFile) ? readJsonOr(dstPaths.configFile, null) : null;
  const baseCfg = existingDstCfg?.schemaVersion === 1 ? existingDstCfg : defaultConfig();
  const targetCfg = validateConfig({
    ...baseCfg,
    adapters: Array.isArray(adapters) && adapters.length > 0 ? adapters : baseCfg.adapters,
    vault: {
      backend: vaultBackend ?? baseCfg.vault.backend,
      dir: dstVault,
    },
    dsh: {
      profileDirs:
        Array.isArray(profileDirs) && profileDirs.length > 0
          ? profileDirs
          : (baseCfg.dsh?.profileDirs ?? []),
    },
  });

  // In-place backup before any write
  let backupDir = null;
  let backedUpFiles = [];
  if (inPlace && !dryRun) {
    const stamp = now().toISOString().replace(/[:.]/g, "-");
    backupDir = path.join(dstPaths.backupsDir, `pre-migrate-${stamp}`);
    const toBackup = [
      { src: srcVPaths.providersFile, rel: path.join("vault", "providers.json") },
      { src: srcVPaths.registryFile, rel: path.join("vault", "registry.json") },
      { src: srcVPaths.keyChoicesFile, rel: path.join("vault", "key-choices.json") },
      { src: legacyOwnerFile, rel: path.join("vault", "subagent-policy.json") },
      { src: srcPaths.configFile, rel: "config.json" },
      { src: srcPaths.benchFile, rel: path.join("state", "bench.json") },
      { src: legacyFidelityFile, rel: path.join("state", "tool-fidelity.json") },
      { src: srcPaths.fidelityFile, rel: path.join("state", "fidelity.json") },
      { src: srcPaths.healthFile, rel: path.join("state", "provider-health.json") },
      { src: srcPaths.policyOwnerFile, rel: path.join("state", "policy-owner.json") },
    ];
    backedUpFiles = backupFiles(toBackup, backupDir);
  }

  const recordWrite = (target, kind, detail) => {
    actions.push({ target, kind, detail, written: !dryRun });
  };

  if (!dryRun) {
    // Ensure standard directories exist
    for (const d of [
      dstUw,
      dstPaths.catalogDir,
      dstPaths.stateDir,
      dstPaths.extensionsDir,
      dstPaths.logsDir,
      dstPaths.backupsDir,
      dstVault,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }

    // 1. Vault metadata
    writeJsonAtomic(dstVPaths.providersFile, provRes.providers);
    writeJsonAtomic(dstVPaths.registryFile, regRes.registry);
    writeJsonAtomic(dstVPaths.keyChoicesFile, choiceRes.choices);

    // 2. Config
    saveConfig(targetCfg, dstUw);

    // 3. Public catalog (copy when staging into a different UW_HOME)
    if (catalogValid && !inPlaceUw) {
      fs.copyFileSync(srcPaths.catalogModelsFile, dstPaths.catalogModelsFile);
    }

    // 4. Discovered models
    if (discRes) {
      writeJsonAtomic(dstPaths.discoveredFile, discRes.discovered);
    }

    // 5. Bench store
    if (benchRes) {
      writeJsonAtomic(dstPaths.benchFile, benchRes.store);
    }

    // 6. Fidelity store
    if (fidRes) {
      writeJsonAtomic(dstPaths.fidelityFile, fidRes.store);
    }

    // 7. Health store
    if (healthRes) {
      writeJsonAtomic(dstPaths.healthFile, healthRes.store);
    }

    // 8. Owner policy
    writeJsonAtomic(dstPaths.policyOwnerFile, ownerRes.owner);

    // 9. Compatible adapter state passthrough (only when staging to a new UW_HOME)
    if (copyPassthrough && !inPlaceUw) {
      for (const fname of PASSTHROUGH_STATE_FILES) {
        const srcFile = path.join(srcPaths.stateDir, fname);
        const dstFile = path.join(dstPaths.stateDir, fname);
        if (fs.existsSync(srcFile)) {
          fs.copyFileSync(srcFile, dstFile);
        }
      }
    }
  }

  recordWrite(dstVPaths.providersFile, "providers", `${provRes.migratedCount} provider(s), ${provRes.skipped.length} skipped`);
  recordWrite(dstVPaths.registryFile, "registry", `${regRes.count} key(s)`);
  recordWrite(
    dstVPaths.keyChoicesFile,
    "key-choices",
    `${Object.keys(choiceRes.choices).length} choice(s) (${Object.keys(choiceRes.inferred).length} inferred)`,
  );
  recordWrite(dstPaths.configFile, "config", `adapters=[${targetCfg.adapters.join(",")}]`);
  if (catalogValid) {
    recordWrite(dstPaths.catalogModelsFile, "catalog", `${catalogModelCount} public model(s)`);
  }
  if (discRes) {
    recordWrite(
      dstPaths.discoveredFile,
      "discovered",
      `${discRes.providerCount} provider(s), ${discRes.modelCount} model(s)${discRes.fromSnapshot ? " (seeded from snapshot.json)" : ""}`,
    );
  }
  if (benchRes) {
    recordWrite(dstPaths.benchFile, "bench", `${benchRes.migratedCount} model(s) -> schemaVersion ${BENCH_SCHEMA}`);
  }
  if (fidRes) {
    recordWrite(dstPaths.fidelityFile, "fidelity", `${fidRes.migratedCount} model(s) -> schemaVersion 1`);
  }
  if (healthRes) {
    recordWrite(
      dstPaths.healthFile,
      "health",
      `${healthRes.providerCount} provider(s), ${healthRes.modelCount} model(s) -> schemaVersion ${HEALTH_SCHEMA_VERSION}`,
    );
  }
  recordWrite(dstPaths.policyOwnerFile, "policy-owner", `mode=${ownerRes.owner.mode}, enforce=${ownerRes.owner.enforce}`);

  const passthroughCopied = [];
  if (copyPassthrough) {
    for (const fname of PASSTHROUGH_STATE_FILES) {
      const srcFile = path.join(srcPaths.stateDir, fname);
      if (fs.existsSync(srcFile)) {
        passthroughCopied.push(fname);
      }
    }
  }

  return {
    ok: true,
    schemaVersion: MIGRATION_SCHEMA_VERSION,
    dryRun,
    inPlace,
    from: { uwHome: srcUw, vaultDir: srcVault },
    to: { uwHome: dstUw, vaultDir: dstVault },
    backupDir,
    backedUpFiles,
    config: targetCfg,
    counts: {
      providers: provRes.migratedCount,
      providersSkipped: provRes.skipped.length,
      keys: regRes.count,
      keyChoices: Object.keys(choiceRes.choices).length,
      keyChoicesInferred: Object.keys(choiceRes.inferred).length,
      ambiguousProviders: choiceRes.ambiguous.length,
      catalogModels: catalogModelCount,
      discoveredProviders: discRes?.providerCount ?? 0,
      discoveredModels: discRes?.modelCount ?? 0,
      benchRecords: benchRes?.migratedCount ?? 0,
      fidelityRecords: fidRes?.migratedCount ?? 0,
      healthProviders: healthRes?.providerCount ?? 0,
      healthModels: healthRes?.modelCount ?? 0,
    },
    skippedProviders: provRes.skipped,
    inferredKeyChoices: choiceRes.inferred,
    ambiguousKeys: choiceRes.ambiguous,
    passthroughStateFiles: passthroughCopied,
    warnings,
    actions,
  };
}
