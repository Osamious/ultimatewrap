// Extra models: model ids a provider SERVES but does not LIST (its `/models` omits them), kept in
// `$UW_HOME/catalog/extra-models.json` and merged into that provider's model list on every `uw sync`.
//
// Every entry carries its provenance: `manual` (the owner added it) or `mentioned` (the provider's own response named it,
// e.g. Inception's chat whitelist "Model must be one of the following: mercury, mercury-2, ..."), plus the probe that
// verified it answers. Nothing is added without a verifying chat answer unless the owner adds it by hand.
import { writeJsonAtomic, readJsonOr } from "../util/atomic.mjs";
import { uwPaths } from "../config/paths.mjs";
import { admitRemoteModels } from "../catalog/denylist.mjs";

export const EXTRA_MODELS_SCHEMA = 1;

export const defaultExtraModelsFile = (uwHome) => uwPaths(uwHome).extraModelsFile;

export function emptyExtraModels() {
  return { schemaVersion: EXTRA_MODELS_SCHEMA, updatedAt: null, providers: {} };
}

/** Read the store; a missing, corrupt or wrong-schema file is an empty store (never a throw). */
export function loadExtraModels(filePath) {
  const doc = readJsonOr(filePath, null);
  if (!doc || doc.schemaVersion !== EXTRA_MODELS_SCHEMA || typeof doc.providers !== "object" || !doc.providers) return emptyExtraModels();
  const out = emptyExtraModels();
  out.updatedAt = typeof doc.updatedAt === "string" ? doc.updatedAt : null;
  for (const [provider, list] of Object.entries(doc.providers)) {
    if (!Array.isArray(list)) continue;
    const clean = list
      .filter((e) => e && typeof e.id === "string" && e.id.trim())
      .map((e) => ({
        id: e.id.trim(),
        source: e.source === "mentioned" ? "mentioned" : "manual",
        ...(typeof e.mentionedBy === "string" ? { mentionedBy: e.mentionedBy } : {}),
        ...(typeof e.verifiedAt === "string" ? { verifiedAt: e.verifiedAt } : {}),
        ...(typeof e.evidence === "string" ? { evidence: e.evidence.slice(0, 200) } : {}),
        addedAt: typeof e.addedAt === "string" ? e.addedAt : null,
      }));
    const { kept } = admitRemoteModels(provider, clean.map((e) => e.id), { warn: false });
    const keep = new Set(kept);
    const seen = new Set();
    out.providers[provider] = clean.filter((e) => keep.has(e.id) && !seen.has(e.id) && seen.add(e.id));
  }
  return out;
}

export function saveExtraModels(doc, filePath) {
  writeJsonAtomic(filePath, { ...doc, schemaVersion: EXTRA_MODELS_SCHEMA });
  return filePath;
}

/** Add (or refresh) entries for one provider. Returns `{ doc, added: string[] }`. Pure: `doc` is not mutated. */
export function addExtraModels(doc, provider, entries, { now = () => new Date() } = {}) {
  const at = now().toISOString();
  const next = { ...doc, providers: { ...(doc?.providers ?? {}) }, updatedAt: at };
  const list = [...(next.providers[provider] ?? [])];
  const byId = new Map(list.map((e, i) => [e.id, i]));
  const { kept } = admitRemoteModels(provider, entries.map((e) => (typeof e === "string" ? e : e.id)), { warn: false });
  const ok = new Set(kept);
  const added = [];
  for (const raw of entries) {
    const e = typeof raw === "string" ? { id: raw, source: "manual" } : raw;
    if (!ok.has(e.id)) continue;
    const entry = { source: "manual", ...e, addedAt: at };
    if (byId.has(e.id)) list[byId.get(e.id)] = { ...list[byId.get(e.id)], ...entry, addedAt: list[byId.get(e.id)].addedAt ?? at };
    else { byId.set(e.id, list.length); list.push(entry); added.push(e.id); }
  }
  next.providers[provider] = list;
  return { doc: next, added };
}

/** Remove ids from one provider. Returns `{ doc, removed: string[] }`. Pure. */
export function removeExtraModels(doc, provider, ids) {
  const drop = new Set(ids);
  const list = doc?.providers?.[provider] ?? [];
  const removed = list.filter((e) => drop.has(e.id)).map((e) => e.id);
  const providers = { ...(doc?.providers ?? {}) };
  const rest = list.filter((e) => !drop.has(e.id));
  if (rest.length) providers[provider] = rest; else delete providers[provider];
  return { doc: { ...doc, providers }, removed };
}
