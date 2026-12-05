// `uw discover [--provider <name>] [--json]`
import {
  loadVaultMetadata,
  filterRegistry,
  chooseKeys,
  credentialTarget,
  discoverAll,
  loadDiscovered,
  saveDiscovered,
  recordOutcomes,
  uwPaths,
} from "@uw/core";

export async function cmdDiscover({ flags, ctx }) {
  const paths = uwPaths(ctx.uwHome);
  const meta = loadVaultMetadata(ctx.vaultDir);
  const filtered = filterRegistry(meta.keys, meta.providers);
  const chosen = chooseKeys(filtered, meta.keyChoices);

  const filterProv = flags.provider ? String(flags.provider).trim() : null;
  const profiles = Object.entries(chosen)
    .filter(([name]) => !filterProv || name === filterProv)
    .map(([name, key]) => ({
      provider: name,
      ...meta.providers[name],
      _keyEntry: key,
    }));

  if (profiles.length === 0) {
    return {
      exitCode: 0,
      data: { ok: true, providers: {}, count: 0 },
      text: filterProv
        ? `No active provider/key matched "${filterProv}".`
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

  // Merge with previous providers when filtering to a single provider
  const merged = filterProv && prev?.providers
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
    data: { ok: true, discoveredFile: paths.discoveredFile, providers: doc.providers },
    text: lines.join("\n"),
  };
}
