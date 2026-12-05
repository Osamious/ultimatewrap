import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  migrateProviders,
  migrateRegistry,
  migrateKeyChoices,
  migrateBenchStore,
  migrateFidelityStore,
  migrateHealthStore,
  migrateOwnerPolicy,
  migrateDiscoveredFromSnapshot,
  detectLegacySchemas,
  migrateLegacyWorkspace,
  loadVaultMetadata,
  loadBenchStore,
  loadHealthStore,
  loadDiscovered,
  loadOwnerPolicy,
  loadConfig,
  uwPaths,
} from "../src/index.mjs";

test("migrateProviders converts legacy array, maps wireApi, flattens extraHeaders, and skips generic", () => {
  const legacy = [
    {
      provider: "groq",
      baseUrl: "https://api.groq.com/openai/v1",
      protocol: "openai",
      requiresBalance: false,
    },
    {
      provider: "responses-gw",
      baseUrl: "https://gw.example.com/v1",
      protocol: "openai",
      wireApi: "responses",
      extraHeaders: {
        default: {
          "User-Agent": "custom-client/1.0",
          Authorization: "Bearer should-be-stripped",
        },
      },
    },
    {
      provider: "search-only",
      baseUrl: "https://search.example.com/v1",
      protocol: "generic",
    },
    {
      provider: "broken-url",
      baseUrl: "",
      protocol: "openai",
    },
  ];

  const res = migrateProviders(legacy);
  assert.equal(res.alreadyCanonical, false);
  assert.equal(res.migratedCount, 2);
  assert.equal(res.providers.groq.wire, "openai-completions");
  assert.equal(res.providers["responses-gw"].wire, "openai-responses");
  assert.deepEqual(res.providers["responses-gw"].extraHeaders, { "User-Agent": "custom-client/1.0" });
  assert.equal(res.skipped.length, 2);
  assert.equal(res.skipped[0].reason, "non-llm-generic-protocol");
  assert.ok(res.warnings.some((w) => w.includes("Authorization")));
});

test("migrateRegistry and migrateKeyChoices infer snapshot choices and flag remaining ambiguity", () => {
  const providers = {
    openrouter: { baseUrl: "https://openrouter.ai/api/v1", wire: "openai-completions" },
    google: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", wire: "openai-completions" },
    groq: { baseUrl: "https://api.groq.com/openai/v1", wire: "openai-completions" },
  };
  const legacyReg = [
    { id: "p.openrouter.free", provider: "openrouter", tier: "free" },
    { id: "p.openrouter.paid", provider: "openrouter", tier: "paid" },
    { id: "acct1.google.paid", provider: "google", tier: "paid" },
    { id: "acct2.google.paid", provider: "google", tier: "paid" },
    { id: "p.groq.free", provider: "groq", tier: "free" },
  ];
  const regRes = migrateRegistry(legacyReg);
  assert.equal(regRes.registry.schemaVersion, 1);
  assert.equal(regRes.count, 5);

  const snapshot = {
    rows: [
      { provider: "openrouter", keyId: "p.openrouter.free", models: [{ id: "deepseek/r1:free", ctx: 131072 }] },
    ],
  };
  const choiceRes = migrateKeyChoices({}, { registry: regRes.registry, providers, snapshot });
  assert.equal(choiceRes.choices.openrouter, "p.openrouter.free");
  assert.equal(choiceRes.inferred.openrouter, "p.openrouter.free");
  assert.equal(choiceRes.ambiguous.length, 1);
  assert.equal(choiceRes.ambiguous[0].provider, "google");
});

test("migrateBenchStore, migrateFidelityStore, migrateHealthStore, migrateOwnerPolicy, and snapshot discovery convert schemas cleanly", () => {
  const now = () => new Date("2026-12-05T12:00:00.000Z");

  const benchRes = migrateBenchStore(
    {
      schema: 1,
      generatedAt: "2026-11-20T11:53:10.471Z",
      models: {
        "groq/llama-3.3-70b": { s: "ok", t: 210, d: 640, o: 24, a: 1795024048, p: "Hello world!" },
        "openai/retired": { s: "gone", d: 1200, a: 1795024048, m: "Model not found" },
      },
    },
    { defaultTransport: "ccr", now },
  );
  assert.equal(benchRes.store.schemaVersion, 2);
  assert.equal(benchRes.migratedCount, 2);
  assert.equal(benchRes.store.records["groq/llama-3.3-70b"].primaryTransport, "ccr");
  assert.equal(benchRes.store.records["groq/llama-3.3-70b"].byTransport.ccr.ttftMs, 210);
  assert.equal(benchRes.store.records["openai/retired"].byTransport.ccr.status, "gone");

  const fidRes = migrateFidelityStore(
    {
      schema: 1,
      generatedAt: "2026-10-06T08:24:20.559Z",
      models: {
        "groq/llama-3.3-70b": { lv: 4, lvr: "pppp", t: "v", ok: true, at: "2026-10-06T08:24:20.559Z", maxBytes: 156851 },
      },
    },
    { defaultTransport: "ccr", now },
  );
  assert.equal(fidRes.store.schemaVersion, 1);
  assert.equal(fidRes.store.models["groq/llama-3.3-70b"].tier, "v");
  assert.equal(fidRes.store.models["groq/llama-3.3-70b"].level, 4);

  const cdMs = now().getTime() + 60_000;
  const healthRes = migrateHealthStore(
    {
      providers: {
        anthropic: {
          coolingUntil: cdMs,
          status: "rate",
          step: 0,
          models: { "claude-sonnet-4": { coolingUntil: cdMs, status: "auth", step: 0 } },
        },
      },
    },
    {
      legacyWatch: { lastOkAt: { "groq/llama-3.3-70b": now().getTime() - 10_000 } },
      source: "ccr",
      now,
    },
  );
  assert.equal(healthRes.store.schemaVersion, 1);
  assert.equal(healthRes.store.providers.anthropic.cooldownReason, "rate");
  assert.equal(healthRes.store.models["anthropic/claude-sonnet-4"].cooldownReason, "auth");
  assert.equal(healthRes.store.models["groq/llama-3.3-70b"].lastKind, "ok");

  const ownerRes = migrateOwnerPolicy({
    schema: 1,
    source: "all-providers",
    mode: "default",
    freeScope: "providers",
    ctx: "any",
    enforcement: "enforce",
    unverified: "allow-warn",
    allow: [],
  });
  assert.equal(ownerRes.owner.schemaVersion, 1);
  assert.equal(ownerRes.owner.enforce, "enforce");
  assert.equal(ownerRes.owner.source, "all-providers");

  const discRes = migrateDiscoveredFromSnapshot(
    {
      discoveredAsOf: "2026-11-20T10:00:00.000Z",
      rows: [{ provider: "groq", models: [{ id: "llama-3.3-70b", ctx: 131072 }] }],
    },
    { now },
  );
  assert.equal(discRes.providerCount, 1);
  assert.equal(discRes.modelCount, 1);
  assert.equal(discRes.discovered.providers.groq.models[0].contextWindow, 131072);
});

test("migrateLegacyWorkspace stages parallel workspace without touching legacy and protects in-place with backup", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-migrate-"));
  try {
    const legacyUw = path.join(tmp, "legacy-uw");
    const legacyVault = path.join(tmp, "legacy-vault");
    const nextUw = path.join(tmp, "next-uw");
    const nextVault = path.join(nextUw, "vault");

    fs.mkdirSync(path.join(legacyUw, "catalog"), { recursive: true });
    fs.mkdirSync(path.join(legacyUw, "state"), { recursive: true });
    fs.mkdirSync(legacyVault, { recursive: true });

    // Seed legacy files (including UTF-8 BOM on registry.json)
    fs.writeFileSync(
      path.join(legacyVault, "providers.json"),
      JSON.stringify([{ provider: "groq", baseUrl: "https://api.groq.com/openai/v1", protocol: "openai" }]),
    );
    fs.writeFileSync(
      path.join(legacyVault, "registry.json"),
      "\uFEFF" + JSON.stringify([{ id: "p.groq.free", provider: "groq", tier: "free" }]),
    );
    fs.writeFileSync(path.join(legacyVault, "key-choices.json"), JSON.stringify({ groq: "p.groq.free" }));
    fs.writeFileSync(
      path.join(legacyVault, "subagent-policy.json"),
      JSON.stringify({ schema: 1, source: "all-providers", mode: "default", enforcement: "enforce" }),
    );
    fs.writeFileSync(
      path.join(legacyUw, "catalog", "models.json"),
      JSON.stringify({ schemaVersion: 2, generatedAt: "2026-11-01T00:00:00.000Z", models: [] }),
    );
    fs.writeFileSync(
      path.join(legacyUw, "catalog", "snapshot.json"),
      JSON.stringify({ rows: [{ provider: "groq", keyId: "p.groq.free", models: [{ id: "llama-3.3-70b", ctx: 131072 }] }] }),
    );
    fs.writeFileSync(
      path.join(legacyUw, "state", "bench.json"),
      JSON.stringify({ schema: 1, generatedAt: "2026-11-20T00:00:00.000Z", models: { "groq/llama-3.3-70b": { s: "ok", t: 150, d: 400, a: 1795024048 } } }),
    );
    fs.writeFileSync(
      path.join(legacyUw, "state", "tool-fidelity.json"),
      JSON.stringify({ schema: 1, generatedAt: "2026-11-20T00:00:00.000Z", models: { "groq/llama-3.3-70b": { t: "v", ok: true } } }),
    );
    fs.writeFileSync(
      path.join(legacyUw, "state", "provider-health.json"),
      JSON.stringify({ providers: { groq: { status: "rate", coolingUntil: 1796470534075 } } }),
    );
    fs.writeFileSync(path.join(legacyUw, "state", "capabilities.json"), JSON.stringify({ fingerprint: { ccVersion: "2.1.310" } }));

    // Detect legacy schemas on source
    const det = detectLegacySchemas({ uwHome: legacyUw, vaultDir: legacyVault });
    assert.equal(det.hasLegacy, true);
    assert.ok(det.findings.some((f) => f.id === "providers.array"));
    assert.ok(det.findings.some((f) => f.id === "bench.v1"));

    // In-place without --force is refused
    const refused = migrateLegacyWorkspace({
      fromUwHome: legacyUw,
      fromVaultDir: legacyVault,
      toUwHome: legacyUw,
      toVaultDir: legacyVault,
    });
    assert.equal(refused.ok, false);

    // Parallel staging succeeds and leaves legacy untouched
    const staged = migrateLegacyWorkspace({
      fromUwHome: legacyUw,
      fromVaultDir: legacyVault,
      toUwHome: nextUw,
      toVaultDir: nextVault,
      adapters: ["dsh", "ccr"],
    });
    assert.equal(staged.ok, true);
    assert.equal(staged.inPlace, false);
    assert.equal(staged.counts.providers, 1);
    assert.equal(staged.counts.benchRecords, 1);
    assert.equal(staged.counts.fidelityRecords, 1);
    assert.equal(staged.counts.discoveredModels, 1);
    assert.ok(staged.passthroughStateFiles.includes("capabilities.json"));

    // Staged files validate cleanly through @uw/core loaders
    assert.equal(loadConfig(nextUw).vault.dir, nextVault);
    assert.ok(loadVaultMetadata(nextVault).providers.groq);
    assert.equal(loadBenchStore(uwPaths(nextUw).benchFile).records["groq/llama-3.3-70b"].byTransport.ccr.ttftMs, 150);
    assert.equal(loadHealthStore(uwPaths(nextUw).healthFile).schemaVersion, 1);
    assert.equal(loadDiscovered(uwPaths(nextUw).discoveredFile).providers.groq.models[0].id, "llama-3.3-70b");
    assert.equal(loadOwnerPolicy(nextUw).enforce, "enforce");
    assert.equal(detectLegacySchemas({ uwHome: nextUw, vaultDir: nextVault }).hasLegacy, false);

    // Legacy source still untouched (array format intact)
    assert.equal(Array.isArray(JSON.parse(fs.readFileSync(path.join(legacyVault, "providers.json"), "utf8"))), true);

    // In-place with --force creates backup and migrates cleanly
    const inPlaceRes = migrateLegacyWorkspace({
      fromUwHome: legacyUw,
      fromVaultDir: legacyVault,
      toUwHome: legacyUw,
      toVaultDir: legacyVault,
      force: true,
    });
    assert.equal(inPlaceRes.ok, true);
    assert.equal(inPlaceRes.inPlace, true);
    assert.ok(inPlaceRes.backupDir && fs.existsSync(inPlaceRes.backupDir));
    assert.ok(inPlaceRes.backedUpFiles.length >= 6);
    assert.equal(detectLegacySchemas({ uwHome: legacyUw, vaultDir: legacyVault }).hasLegacy, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
