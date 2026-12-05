// Vault metadata store (`providers.json`, `registry.json`, `key-choices.json`)
// and multi-key tie-break & lifecycle operations.
//
// Plaintext secrets are NEVER stored in any JSON file managed by this module —
// secret material lives exclusively in the OS vault backend under `LLMKEY:<id>`.
import path from "node:path";
import { writeJsonAtomic, readJsonOr } from "../util/atomic.mjs";
import { resolveVaultDir } from "../config/paths.mjs";
import { credentialTarget } from "./backend.mjs";
import { validateProviderProfile, validateCatalogAs } from "./providers.mjs";
import { isTier } from "../catalog/tiers.mjs";

export class AmbiguousKeysError extends Error {
  constructor(ambiguous) {
    const summary = ambiguous.map((a) => `${a.provider} (${a.ids.join(", ")})`).join("; ");
    super(`Ambiguous active key selection for provider(s): ${summary}`);
    this.name = "AmbiguousKeysError";
    this.code = "E_AMBIGUOUS_KEYS";
    this.ambiguous = ambiguous;
  }
}

export function vaultMetadataPaths(vaultDir = resolveVaultDir()) {
  const dir = path.resolve(vaultDir);
  return {
    dir,
    providersFile: path.join(dir, "providers.json"),
    registryFile: path.join(dir, "registry.json"),
    keyChoicesFile: path.join(dir, "key-choices.json"),
  };
}

export function loadVaultMetadata(vaultDir = resolveVaultDir()) {
  const paths = vaultMetadataPaths(vaultDir);
  const providers = readJsonOr(paths.providersFile, {});
  const registry = readJsonOr(paths.registryFile, { keys: [] });
  const keyChoices = readJsonOr(paths.keyChoicesFile, {});
  const keys = Array.isArray(registry) ? registry : Array.isArray(registry?.keys) ? registry.keys : [];
  return {
    paths,
    providers: providers && typeof providers === "object" && !Array.isArray(providers) ? providers : {},
    keys,
    keyChoices: keyChoices && typeof keyChoices === "object" && !Array.isArray(keyChoices) ? keyChoices : {},
  };
}

export function saveProviders(providers, vaultDir = resolveVaultDir()) {
  validateCatalogAs(providers);
  for (const [name, prof] of Object.entries(providers)) {
    validateProviderProfile({ provider: name, ...prof });
  }
  const { providersFile } = vaultMetadataPaths(vaultDir);
  writeJsonAtomic(providersFile, providers);
  return providersFile;
}

export function saveRegistry(keys, vaultDir = resolveVaultDir()) {
  const list = Array.isArray(keys) ? keys : [];
  const { registryFile } = vaultMetadataPaths(vaultDir);
  writeJsonAtomic(registryFile, { schemaVersion: 1, keys: list });
  return registryFile;
}

export function saveKeyChoices(choices, vaultDir = resolveVaultDir()) {
  const { keyChoicesFile } = vaultMetadataPaths(vaultDir);
  writeJsonAtomic(keyChoicesFile, choices ?? {});
  return keyChoicesFile;
}

/**
 * Filter registry entries to routable provider keys:
 * excludes `tier === "management"`, `disabled === true`, orphans not in `providers`,
 * and non-LLM `protocol === "generic"` entries.
 */
export function filterRegistry(registry, providers) {
  const keys = Array.isArray(registry) ? registry : Array.isArray(registry?.keys) ? registry.keys : [];
  const provMap = providers && typeof providers === "object" ? providers : {};
  const out = [];
  for (const entry of keys) {
    if (!entry || typeof entry !== "object") continue;
    if (!entry.id || !entry.provider) continue;
    if (entry.disabled === true) continue;
    if (entry.tier === "management") continue;
    const prof = provMap[entry.provider];
    if (!prof) continue;
    if (String(prof.protocol ?? prof.wire ?? "").toLowerCase() === "generic") continue;
    out.push(entry);
  }
  return out;
}

/**
 * Resolve exactly one active key per provider.
 * When a provider has multiple eligible keys, requires an explicit entry in
 * `choices[provider]` matching one of those key IDs; otherwise throws `AmbiguousKeysError`.
 */
export function chooseKeys(filtered, choices = {}) {
  const byProvider = new Map();
  for (const entry of filtered ?? []) {
    let list = byProvider.get(entry.provider);
    if (!list) {
      list = [];
      byProvider.set(entry.provider, list);
    }
    list.push(entry);
  }

  const chosen = {};
  const ambiguous = [];
  for (const [provider, entries] of byProvider.entries()) {
    if (entries.length === 1) {
      chosen[provider] = entries[0];
      continue;
    }
    const pickedId = choices?.[provider];
    const match = pickedId ? entries.find((e) => e.id === pickedId) : null;
    if (!match) {
      ambiguous.push({ provider, ids: entries.map((e) => e.id) });
    } else {
      chosen[provider] = match;
    }
  }

  if (ambiguous.length > 0) {
    throw new AmbiguousKeysError(ambiguous);
  }
  return chosen;
}

export function addKey({
  vaultDir = resolveVaultDir(),
  backend,
  id,
  provider,
  secret,
  tier = "paid",
  label = "",
  disabled = false,
  now = () => new Date(),
}) {
  if (!id || !provider) throw new Error("addKey requires both id and provider");
  if (!isTier(tier)) throw new Error(`Invalid key tier: ${tier}`);
  if (!backend || typeof backend.set !== "function") {
    throw new Error("addKey requires a vault backend with set()");
  }
  if (typeof secret !== "string" || !secret) {
    throw new Error("addKey requires a non-empty secret string");
  }

  const target = credentialTarget(id);
  backend.set(target, secret);

  const meta = loadVaultMetadata(vaultDir);
  const existingIdx = meta.keys.findIndex((k) => k.id === id);
  const record = {
    id,
    provider,
    tier,
    label,
    disabled: Boolean(disabled),
    credentialTarget: target,
    updatedAt: now().toISOString(),
  };
  const nextKeys = [...meta.keys];
  if (existingIdx >= 0) nextKeys[existingIdx] = record;
  else nextKeys.push(record);
  saveRegistry(nextKeys, vaultDir);
  return record;
}

export function removeKey({ vaultDir = resolveVaultDir(), backend, id }) {
  if (!id) throw new Error("removeKey requires id");
  const target = credentialTarget(id);
  const deletedSecret = backend?.delete ? Boolean(backend.delete(target)) : false;
  const meta = loadVaultMetadata(vaultDir);
  const nextKeys = meta.keys.filter((k) => k.id !== id);
  const removedMeta = nextKeys.length !== meta.keys.length;
  if (removedMeta) saveRegistry(nextKeys, vaultDir);

  const nextChoices = { ...meta.keyChoices };
  let choicesChanged = false;
  for (const [prov, pickedId] of Object.entries(nextChoices)) {
    if (pickedId === id) {
      delete nextChoices[prov];
      choicesChanged = true;
    }
  }
  if (choicesChanged) saveKeyChoices(nextChoices, vaultDir);
  return { id, deletedSecret, removedMeta };
}

export function setKeyChoice({ vaultDir = resolveVaultDir(), provider, id }) {
  const meta = loadVaultMetadata(vaultDir);
  const exists = meta.keys.some((k) => k.provider === provider && k.id === id && k.disabled !== true);
  if (!exists) {
    throw new Error(`No enabled key "${id}" found for provider "${provider}"`);
  }
  const next = { ...meta.keyChoices, [provider]: id };
  saveKeyChoices(next, vaultDir);
  return next;
}

export function listKeys({ vaultDir = resolveVaultDir(), backend = null } = {}) {
  const meta = loadVaultMetadata(vaultDir);
  return meta.keys.map((k) => ({
    ...k,
    credentialTarget: k.credentialTarget ?? credentialTarget(k.id),
    active: meta.keyChoices[k.provider] === k.id,
    hasSecret: backend?.has ? backend.has(k.credentialTarget ?? credentialTarget(k.id)) : null,
  }));
}
