// Harness-agnostic owner policy config validation & compiled policy store
// (`$UW_HOME/state/policy-owner.json` -> `$UW_HOME/state/policy.json` and
// per-harness `$UW_HOME/state/policy-<harness>.json`).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { writeJsonAtomic, readJsonOr, readJsonStrict } from "../util/atomic.mjs";
import { resolveUwHome, uwPaths } from "../config/paths.mjs";
import {
  CTX_VALUES,
  FREE_SCOPES,
  SELECTOR_RE,
  DEFAULT_MIN_SET,
  hintCapOf,
  runPolicyFunnel,
} from "./funnel.mjs";

export const POLICY_SCHEMA_VERSION = 1;
export const ALLOW_MAX = 24;
export const VALID_POLICY_HARNESSES = Object.freeze(["dsh", "ccr"]);
const HARNESS_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const OWNER_ENUMS = Object.freeze({
  source: Object.freeze(["same-provider", "all-providers"]),
  mode: Object.freeze(["dynamic", "inherit", "free", "default"]),
  freeScope: Object.freeze([...FREE_SCOPES]),
  ctx: Object.freeze([...CTX_VALUES]),
  enforce: Object.freeze(["shadow", "enforce"]),
  unverified: Object.freeze(["allow-warn", "allow-t", "pin-only"]),
});

export const OWNER_DEFAULTS = Object.freeze({
  schemaVersion: POLICY_SCHEMA_VERSION,
  source: "same-provider",
  mode: "dynamic",
  freeScope: "providers",
  ctx: "any",
  enforce: "shadow",
  unverified: "allow-warn",
  allow: Object.freeze([]),
  minSet: DEFAULT_MIN_SET,
});

/**
 * Default subagent policy per harness when no explicit override has been saved.
 * - `dsh`: free providers across all providers, preferring 1M context, active.
 * - `ccr`: conservative shadow default (inherits top-level owner policy if present).
 */
export const HARNESS_POLICY_DEFAULTS = Object.freeze({
  dsh: Object.freeze({
    ...OWNER_DEFAULTS,
    source: "all-providers",
    mode: "free",
    freeScope: "providers",
    ctx: "prefer-1m",
    enforce: "enforce",
  }),
  ccr: Object.freeze({
    ...OWNER_DEFAULTS,
  }),
});

/**
 * Human-friendly 1-click policy presets shared across the CLI and Policy Pane.
 */
export const POLICY_PRESETS = Object.freeze([
  Object.freeze({
    id: "free-1m",
    label: "Free + 1M Pref",
    shortLabel: "Free+1M",
    description: "Free providers across all models, ranking 1M-context models first.",
    patch: Object.freeze({
      source: "all-providers",
      mode: "free",
      freeScope: "providers",
      ctx: "prefer-1m",
    }),
  }),
  Object.freeze({
    id: "free",
    label: "Free Only",
    shortLabel: "Free",
    description: "Every model on your free-tier providers with any context size.",
    patch: Object.freeze({
      source: "all-providers",
      mode: "free",
      freeScope: "providers",
      ctx: "any",
    }),
  }),
  Object.freeze({
    id: "free-strict",
    label: "Free Tagged",
    shortLabel: "Tagged",
    description: "Strict zero-cost: only models explicitly tagged free.",
    patch: Object.freeze({
      source: "all-providers",
      mode: "free",
      freeScope: "models",
      ctx: "any",
    }),
  }),
  Object.freeze({
    id: "best",
    label: "Best Available",
    shortLabel: "Best",
    description: "Best healthy models across all providers (free and paid), preferring 256k+ context.",
    patch: Object.freeze({
      source: "all-providers",
      mode: "dynamic",
      ctx: "prefer-256k",
    }),
  }),
  Object.freeze({
    id: "same-provider",
    label: "Same Provider",
    shortLabel: "Same Prov",
    description: "Keep subagents on the same provider as your main model.",
    patch: Object.freeze({
      source: "same-provider",
      mode: "dynamic",
      ctx: "any",
    }),
  }),
  Object.freeze({
    id: "off",
    label: "Off (Default)",
    shortLabel: "Off",
    description: "Disable UW routing and let the harness choose subagent models itself.",
    patch: Object.freeze({
      mode: "default",
    }),
  }),
]);

export function getPolicyPreset(presetId) {
  const key = String(presetId ?? "").trim().toLowerCase();
  return POLICY_PRESETS.find((p) => p.id === key) ?? null;
}

/**
 * Identify which preset a policy matches, or `"custom"` if customized.
 */
export function detectPolicyPreset(policy) {
  if (!policy || typeof policy !== "object") return "custom";
  if (policy.mode === "default") return "off";
  for (const preset of POLICY_PRESETS) {
    if (preset.id === "off") continue;
    const match = Object.entries(preset.patch).every(([k, v]) => policy[k] === v);
    if (match) return preset.id;
  }
  return "custom";
}

/**
 * Apply a named preset onto an existing policy while preserving advanced fields
 * (`enforce`, `unverified`, `allow`, `minSet`).
 */
export function applyPolicyPreset(currentPolicy, presetId) {
  const preset = getPolicyPreset(presetId);
  if (!preset) {
    throw new PolicyError(
      "E_POLICY_PRESET",
      `Unknown policy preset ${JSON.stringify(presetId)} (valid: ${POLICY_PRESETS.map((p) => p.id).join(", ")})`,
    );
  }
  const base = validateOwner(currentPolicy ?? OWNER_DEFAULTS, { allowHarnesses: false });
  return validateOwner({ ...base, ...preset.patch }, { allowHarnesses: false });
}

export class PolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PolicyError";
    this.code = code;
  }
}

export function normalizeHarnessId(harness) {
  const id = String(harness ?? "").trim().toLowerCase();
  if (!id || !HARNESS_ID_RE.test(id)) {
    throw new PolicyError(
      "E_POLICY_HARNESS",
      `Invalid policy harness ${JSON.stringify(harness)} (expected e.g. ${VALID_POLICY_HARNESSES.join(", ")})`,
    );
  }
  return id;
}

export function defaultHarnessPolicy(harness) {
  const id = normalizeHarnessId(harness);
  const base = HARNESS_POLICY_DEFAULTS[id] ?? OWNER_DEFAULTS;
  return validateOwner(base, { allowHarnesses: false });
}

export function validateOwner(raw = {}, { allowHarnesses = true } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PolicyError("E_POLICY_INVALID", "Owner policy must be a JSON object");
  }
  const merged = { ...OWNER_DEFAULTS, ...raw };
  if (merged.schemaVersion !== POLICY_SCHEMA_VERSION) {
    throw new PolicyError(
      "E_POLICY_INVALID",
      `Unsupported policy schemaVersion ${JSON.stringify(merged.schemaVersion)} (expected ${POLICY_SCHEMA_VERSION})`,
    );
  }
  for (const [field, allowed] of Object.entries(OWNER_ENUMS)) {
    if (!allowed.includes(merged[field])) {
      throw new PolicyError(
        "E_POLICY_INVALID",
        `Invalid policy.${field}: ${JSON.stringify(merged[field])} (valid: ${allowed.join(", ")})`,
      );
    }
  }
  if (!Array.isArray(merged.allow)) {
    throw new PolicyError("E_POLICY_INVALID", "policy.allow must be an array");
  }
  if (merged.allow.length > ALLOW_MAX) {
    throw new PolicyError("E_POLICY_INVALID", `policy.allow cannot exceed ${ALLOW_MAX} entries`);
  }
  const allow = [];
  const seen = new Set();
  for (const sel of merged.allow) {
    if (typeof sel !== "string" || !sel.includes("/") || !SELECTOR_RE.test(sel)) {
      throw new PolicyError("E_POLICY_INVALID", `Invalid policy.allow selector: ${JSON.stringify(sel)}`);
    }
    if (!seen.has(sel)) {
      seen.add(sel);
      allow.push(sel);
    }
  }
  if (!Number.isInteger(merged.minSet) || merged.minSet < 1 || merged.minSet > 100) {
    throw new PolicyError("E_POLICY_INVALID", "policy.minSet must be an integer between 1 and 100");
  }

  const out = {
    schemaVersion: POLICY_SCHEMA_VERSION,
    source: merged.source,
    mode: merged.mode,
    freeScope: merged.freeScope,
    ctx: merged.ctx,
    enforce: merged.enforce,
    unverified: merged.unverified,
    allow,
    minSet: merged.minSet,
  };

  if (raw.harnesses !== undefined) {
    if (!allowHarnesses) {
      throw new PolicyError("E_POLICY_INVALID", "Nested policy.harnesses is not allowed");
    }
    if (!raw.harnesses || typeof raw.harnesses !== "object" || Array.isArray(raw.harnesses)) {
      throw new PolicyError("E_POLICY_INVALID", "policy.harnesses must be an object");
    }
    const harnesses = {};
    for (const [k, v] of Object.entries(raw.harnesses)) {
      if (v === null || v === undefined) continue;
      const hid = normalizeHarnessId(k);
      harnesses[hid] = validateOwner(v, { allowHarnesses: false });
    }
    if (Object.keys(harnesses).length > 0) {
      out.harnesses = harnesses;
    }
  }

  return out;
}

function readRawOwnerDoc(uwHome) {
  const { policyOwnerFile } = uwPaths(uwHome);
  if (!fs.existsSync(policyOwnerFile)) return null;
  try {
    return readJsonStrict(policyOwnerFile);
  } catch (err) {
    throw new PolicyError("E_POLICY_READ", `Failed to read owner policy: ${err?.message ?? err}`);
  }
}

function readConfigDshPolicy(uwHome, config = null) {
  const cfg = config ?? readJsonOr(uwPaths(uwHome).configFile, null);
  const raw = cfg?.dsh?.policy;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return validateOwner({ ...HARNESS_POLICY_DEFAULTS.dsh, ...raw }, { allowHarnesses: false });
}

export function loadOwnerPolicy(uwHome = resolveUwHome()) {
  const raw = readRawOwnerDoc(uwHome);
  if (!raw) return validateOwner(OWNER_DEFAULTS);
  return validateOwner(raw);
}

export function saveOwnerPolicy(owner, uwHome = resolveUwHome()) {
  const validated = validateOwner(owner);
  const { policyOwnerFile } = uwPaths(uwHome);
  // Preserve existing per-harness policies if caller didn't pass `harnesses`
  if (owner && owner.harnesses === undefined) {
    const existingRaw = readJsonOr(policyOwnerFile, null);
    if (existingRaw?.harnesses && typeof existingRaw.harnesses === "object" && !Array.isArray(existingRaw.harnesses)) {
      const preserved = validateOwner({ ...validated, harnesses: existingRaw.harnesses });
      writeJsonAtomic(policyOwnerFile, preserved);
      return validated;
    }
  }
  writeJsonAtomic(policyOwnerFile, validated);
  return validated;
}

/**
 * Determine whether a harness has an explicit saved policy override (either in
 * `$UW_HOME/state/policy-owner.json`'s `harnesses` map or, for `dsh`, in
 * `$UW_HOME/config.json`'s `dsh.policy`).
 */
export function hasExplicitHarnessPolicy(harness, uwHome = resolveUwHome(), { config = null } = {}) {
  const id = normalizeHarnessId(harness);
  const raw = readRawOwnerDoc(uwHome);
  if (raw?.harnesses && typeof raw.harnesses === "object" && raw.harnesses[id]) {
    return true;
  }
  if (id === "dsh") {
    return readConfigDshPolicy(uwHome, config) !== null;
  }
  if (id === "ccr" && raw !== null) {
    return true;
  }
  return false;
}

/**
 * Resolve the effective subagent policy for a specific harness (`"dsh"`, `"ccr"`, etc.).
 *
 * Precedence:
 *   1. `$UW_HOME/state/policy-owner.json` -> `harnesses[harness]`
 *   2. For `"dsh"`: `$UW_HOME/config.json` -> `dsh.policy` (if configured)
 *   3. For `"ccr"`: top-level `$UW_HOME/state/policy-owner.json` (backward compat)
 *   4. `fallback` or `HARNESS_POLICY_DEFAULTS[harness]` / `OWNER_DEFAULTS`
 */
export function loadHarnessPolicy(
  harness,
  uwHome = resolveUwHome(),
  { fallback = null, config = null } = {},
) {
  const id = normalizeHarnessId(harness);
  const raw = readRawOwnerDoc(uwHome);
  if (raw) {
    const validated = validateOwner(raw);
    if (validated.harnesses?.[id]) {
      return validated.harnesses[id];
    }
    if (id === "dsh") {
      const cfgPol = readConfigDshPolicy(uwHome, config);
      if (cfgPol) return cfgPol;
    }
    if (id === "ccr") {
      const { harnesses: _ignored, ...base } = validated;
      return validateOwner(base, { allowHarnesses: false });
    }
  } else if (id === "dsh") {
    const cfgPol = readConfigDshPolicy(uwHome, config);
    if (cfgPol) return cfgPol;
  }

  return validateOwner(fallback ?? HARNESS_POLICY_DEFAULTS[id] ?? OWNER_DEFAULTS, {
    allowHarnesses: false,
  });
}

/**
 * Save a per-harness subagent policy into `$UW_HOME/state/policy-owner.json`
 * without clobbering the top-level default policy or other harnesses.
 */
export function saveHarnessPolicy(harness, policy, uwHome = resolveUwHome()) {
  const id = normalizeHarnessId(harness);
  const baseDefault = HARNESS_POLICY_DEFAULTS[id] ?? OWNER_DEFAULTS;
  const validatedHarness = validateOwner({ ...baseDefault, ...(policy ?? {}) }, { allowHarnesses: false });

  const existingRaw = readRawOwnerDoc(uwHome);
  const existing = existingRaw ? validateOwner(existingRaw) : validateOwner(OWNER_DEFAULTS);
  const nextDoc = validateOwner({
    ...existing,
    harnesses: {
      ...(existing.harnesses ?? {}),
      [id]: validatedHarness,
    },
  });

  const { policyOwnerFile } = uwPaths(uwHome);
  writeJsonAtomic(policyOwnerFile, nextDoc);
  return validatedHarness;
}

/**
 * Remove a per-harness override from `$UW_HOME/state/policy-owner.json`,
 * restoring the harness's built-in default.
 */
export function resetHarnessPolicy(harness, uwHome = resolveUwHome()) {
  const id = normalizeHarnessId(harness);
  const existingRaw = readRawOwnerDoc(uwHome);
  if (existingRaw) {
    const existing = validateOwner(existingRaw);
    if (existing.harnesses && Object.hasOwn(existing.harnesses, id)) {
      const rest = { ...existing.harnesses };
      delete rest[id];
      const { harnesses: _prev, ...base } = existing;
      const nextDoc = Object.keys(rest).length > 0 ? validateOwner({ ...base, harnesses: rest }) : validateOwner(base);
      const { policyOwnerFile } = uwPaths(uwHome);
      writeJsonAtomic(policyOwnerFile, nextDoc);
    }
  }
  return defaultHarnessPolicy(id);
}

/**
 * Load the base owner policy plus every requested harness's resolved policy
 * and explicit-override flags.
 */
export function loadAllHarnessPolicies(
  uwHome = resolveUwHome(),
  { harnesses = VALID_POLICY_HARNESSES, config = null } = {},
) {
  const base = loadOwnerPolicy(uwHome);
  const { harnesses: _ignored, ...defaultPolicy } = base;
  const policies = {};
  const explicit = {};
  for (const h of harnesses) {
    const id = normalizeHarnessId(h);
    policies[id] = loadHarnessPolicy(id, uwHome, { config });
    explicit[id] = hasExplicitHarnessPolicy(id, uwHome, { config });
  }
  return {
    default: defaultPolicy,
    harnesses: policies,
    explicit,
  };
}

/**
 * Compile an owner policy + canonical inventory into a deterministic, hashed
 * policy document readable by any harness adapter.
 */
export function compilePolicy({
  owner = OWNER_DEFAULTS,
  inventory = [],
  now = () => new Date(),
  allowEmpty = false,
} = {}) {
  const { harnesses: _ignoredHarnesses, ...baseOwner } =
    owner && typeof owner === "object" && !Array.isArray(owner) ? owner : {};
  const validated = validateOwner(
    owner && typeof owner === "object" && !Array.isArray(owner) ? baseOwner : owner,
    { allowHarnesses: false },
  );
  const rows = Array.isArray(inventory) ? inventory : Array.isArray(inventory?.models) ? inventory.models : [];
  const result = runPolicyFunnel(rows, validated);

  if (!allowEmpty && validated.mode !== "default" && result.eligible.length === 0) {
    throw new PolicyError("E_POLICY_EMPTY", "Compiled policy has zero eligible models");
  }

  const allSelectors = result.eligible.map((e) => e.selector);
  const byProvider = {};
  for (const [prov, items] of Object.entries(result.byProvider)) {
    byProvider[prov] = items.map((e) => e.selector);
  }

  const models = {};
  for (const e of result.eligible) {
    models[e.selector] = {
      provider: e.provider,
      model: e.bare,
      toolTier: e.toolTier,
      contextWindow: e.effectiveCtx,
      inferredContext: e.ctxMeasured === 0 && e.ctxInferred > 0,
      inputPerMillion: e.pin,
      outputPerMillion: e.pout,
      free: e.badgeFree || (e.pin === 0 && e.pout === 0),
    };
  }

  const payload = {
    schemaVersion: POLICY_SCHEMA_VERSION,
    owner: validated,
    ctxHintCap: hintCapOf(validated.ctx),
    lists: {
      all: validated.source === "all-providers" ? allSelectors : null,
      byProvider,
    },
    models,
    counts: result.counts,
  };

  const contentHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex");

  return {
    ...payload,
    contentHash,
    compiledAt: now().toISOString(),
  };
}

export function policyCompiledPath(uwHome = resolveUwHome(), harness = null) {
  const paths = uwPaths(uwHome);
  if (!harness) return paths.policyCompiledFile;
  const id = normalizeHarnessId(harness);
  return path.join(paths.stateDir, `policy-${id}.json`);
}

export function readCompiledPolicy(uwHome = resolveUwHome(), { harness = null } = {}) {
  const file = policyCompiledPath(uwHome, harness);
  const doc = readJsonOr(file, null);
  if (!doc || doc.schemaVersion !== POLICY_SCHEMA_VERSION || typeof doc.contentHash !== "string") {
    return null;
  }
  return doc;
}

export function writeCompiledPolicy(compiled, uwHome = resolveUwHome(), { harness = null } = {}) {
  if (!compiled || compiled.schemaVersion !== POLICY_SCHEMA_VERSION || typeof compiled.contentHash !== "string") {
    throw new PolicyError("E_POLICY_INVALID", "Cannot write invalid compiled policy document");
  }
  const file = policyCompiledPath(uwHome, harness);
  writeJsonAtomic(file, compiled);
  return file;
}
