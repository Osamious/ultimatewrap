// `uw discover [--provider <name>] [--json]`
import {
  loadVaultMetadata,
  filterRegistry,
  chooseKeys,
  credentialTarget,
  normalizeScheduleKeyId,
  discoverAll,
  loadDiscovered,
  saveDiscovered,
  recordOutcomes,
  uwPaths,
} from "@uw/core";

export async function cmdDiscover({ flags, ctx, excludeKeyIds = null }) {
  const paths = uwPaths(ctx.uwHome);
  const meta = loadVaultMetadata(ctx.vaultDir);
  const filtered = filterRegistry(meta.keys, meta.providers);
  const chosen = chooseKeys(filtered, meta.keyChoices);

  const excludedSet = new Set(
    (excludeKeyIds ?? []).map((id) => normalizeScheduleKeyId(id)).filter(Boolean),
  );
  const filterProv = flags.provider ? String(flags.provider).trim() : null;
  const excludedProviders = [];
  const profiles = Object.entries(chosen)
    .filter(([name]) => !filterProv || name === filterProv)
    .filter(([name, key]) => {
      if (excludedSet.has(normalizeScheduleKeyId(key.id))) {
        excludedProviders.push(name);
        return false;
      }
      return true;
    })
    .map(([name, key]) => ({
      provider: name,
      ...meta.providers[name],
      _keyEntry: key,
    }));

  if (profiles.length === 0) {
    return {
      exitCode: 0,
      data: { ok: true, providers: {}, count: 0, excludedProviders },
      text: filterProv
        ? excludedProviders.length > 0
          ? `Provider "${filterProv}" is excluded from weekly refresh.`
          : `No active provider/key matched "${filterProv}".`
        : excludedProviders.length > 0
          ? `All ${excludedProviders.length} active provider(s) are excluded from weekly refresh.`
          : "No active providers with keys configured. Add a provider and key first.",
    };
  }

  const backend = ctx.getBackend();
  const prev = loadDiscovered(paths.discoveredFile);

  const doc = await discoverAll(
    profiles,
    (prof) => {
      const target = prof._keyEntry.credentialTarget ?? credentialTarget(prof._keyEntry.id);
      return backend.get(target);
    },
    {
      fetchImpl: ctx.fetchImpl,
      now: ctx.now,
      previousDoc: prev,
    },
  );

  // Merge with previous providers when filtering to a single provider or skipping scheduled exclusions
  const merged = (filterProv || excludedProviders.length > 0) && prev?.providers
    ? { ...doc, providers: { ...prev.providers, ...doc.providers } }
    : doc;

  saveDiscovered(merged, paths.discoveredFile);

  // Feed provider-level discovery outcomes into harness-agnostic health store
  const healthEvents = Object.values(doc.providers).map((r) => ({
    provider: r.provider,
    source: "discovery",
    ok: r.outcome === "ok" || r.outcome === "empty" || r.outcome === "no-endpoint",
    kind: r.outcome === "auth" ? "auth" : r.outcome === "error" ? "error" : "ok",
    httpStatus: r.status ?? null,
    message: r.reason ?? null,
  }));
  if (healthEvents.length > 0) {
    recordOutcomes(healthEvents, { filePath: paths.healthFile, now: ctx.now });
  }

  const lines = Object.values(doc.providers).map(
    (r) => `${r.provider.padEnd(16)} ${r.outcome.padEnd(18)} ${r.models?.length ?? 0} model(s)`,
  );

  return {
    exitCode: 0,
    data: { ok: true, discoveredFile: paths.discoveredFile, providers: doc.providers, excludedProviders },
    text: lines.join("\n"),
  };
}
