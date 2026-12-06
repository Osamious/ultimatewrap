// `uw discover [--provider <name>] [--json]`
import {
  loadConfig,
  loadExtensions,
  collectSyntheticProviders,
  mergeSyntheticProviders,
  loadVaultMetadata,
  filterRegistry,
  chooseKeys,
  createCredentialLookup,
  credentialTarget,
  normalizeScheduleKeyId,
  DISCOVERED_SCHEMA,
  discoverAll,
  loadDiscovered,
  saveDiscovered,
  recordOutcomes,
  uwPaths,
} from "@uw/core";

export async function cmdDiscover({ flags, ctx, excludeKeyIds = null }) {
  const paths = uwPaths(ctx.uwHome);
  const cfg = loadConfig(ctx.uwHome);
  const meta = loadVaultMetadata(ctx.vaultDir);
  const filtered = filterRegistry(meta.keys, meta.providers);
  const vaultChosen = chooseKeys(filtered, meta.keyChoices);

  const extHost = await loadExtensions({ uwHome: ctx.uwHome, config: cfg });
  const synth = await collectSyntheticProviders(extHost, {
    uwHome: ctx.uwHome,
    config: cfg,
    vaultDir: ctx.vaultDir,
    providers: meta.providers,
    chosenKeys: vaultChosen,
  });
  const { providers: mergedProviders, chosenKeys: chosen } = mergeSyntheticProviders({
    providers: meta.providers,
    chosenKeys: vaultChosen,
    syntheticProviders: synth.providers,
  });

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
      ...mergedProviders[name],
      _keyEntry: key,
      _synthetic: key.synthetic ? (synth.byProvider.get(name) ?? null) : null,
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

  const prev = loadDiscovered(paths.discoveredFile);
  const standardProfiles = profiles.filter((p) => !p._synthetic?.discover);
  const customProfiles = profiles.filter((p) => Boolean(p._synthetic?.discover));

  let cachedBackend = null;
  const getBackend = () => (cachedBackend ??= ctx.getBackend());
  const lookupCredential = createCredentialLookup(
    getBackend,
    standardProfiles
      .filter((prof) => prof._synthetic?.probe?.apiKey === undefined)
      .map((prof) => prof._keyEntry.credentialTarget ?? credentialTarget(prof._keyEntry.id)),
  );

  const doc = standardProfiles.length > 0
    ? await discoverAll(
        standardProfiles,
        (prof) => {
          if (prof._synthetic?.probe?.apiKey !== undefined) {
            return prof._synthetic.probe.apiKey;
          }
          const target = prof._keyEntry.credentialTarget ?? credentialTarget(prof._keyEntry.id);
          return lookupCredential(target);
        },
        {
          fetchImpl: ctx.fetchImpl,
          now: ctx.now,
          previousDoc: prev,
        },
      )
    : {
        schemaVersion: DISCOVERED_SCHEMA,
        generatedAt: ctx.now().toISOString(),
        providers: {},
      };

  for (const prof of customProfiles) {
    const prevEntry = prev?.providers?.[prof.provider] ?? null;
    const checkedAt = ctx.now().toISOString();
    let result;
    try {
      const raw = await prof._synthetic.discover({
        provider: prof.provider,
        profile: mergedProviders[prof.provider],
        key: prof._keyEntry,
        previous: prevEntry,
        fetchImpl: ctx.fetchImpl,
        now: ctx.now,
        uwHome: ctx.uwHome,
      });
      if (raw && typeof raw === "object") {
        result = {
          provider: prof.provider,
          outcome: typeof raw.outcome === "string" ? raw.outcome : "error",
          models: Array.isArray(raw.models) ? raw.models : [],
          ...(raw.status !== undefined ? { status: raw.status } : {}),
          ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
          ...(raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {}),
          checkedAt: typeof raw.checkedAt === "string" ? raw.checkedAt : checkedAt,
        };
      } else {
        result = { provider: prof.provider, outcome: "error", reason: "empty-result", models: [], checkedAt };
      }
    } catch (err) {
      result = {
        provider: prof.provider,
        outcome: "error",
        reason: err?.message ?? String(err),
        models: [],
        checkedAt,
      };
    }

    if (
      result.outcome === "error" &&
      prevEntry?.outcome === "ok" &&
      Array.isArray(prevEntry.models) &&
      prevEntry.models.length > 0
    ) {
      doc.providers[prof.provider] = {
        ...result,
        staleModels: prevEntry.models,
        staleAsOf: prevEntry.checkedAt ?? null,
      };
    } else {
      doc.providers[prof.provider] = result;
    }
  }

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
