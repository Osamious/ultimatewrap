import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildInventory,
  saveInventory,
  loadHealthStore,
  recordOutcomes,
  saveConfig,
  defaultConfig,
  saveHarnessPolicy,
  readCompiledPolicy,
  summarizeProviderHealth,
  createFileEncBackend,
  uwPaths,
} from "@uw/core";
import {
  describeAdapter,
  CATALOG_EXPORT_SCHEMA,
  LIMIT_DEFAULTS,
  buildCatalogExport,
  saveCatalogExport,
  loadCatalogExport,
  checkCatalogExportFreshness,
  normalizeDshOutcome,
  createDshObserver,
  loadUnifiedModelStatus,
  BASE_SUBAGENT_SETTINGS_ID,
  buildDshSubagentPolicy,
  writeDshPolicyPatch,
  extractManagedPolicyBlock,
  resolveDshProfileTargets,
  buildDshProviderRoutes,
  createVaultCredentialResolver,
  createCordisPlugin,
  buildDshLaunchSpec,
  launchDsh,
  generatePowerShellLauncher,
  generatePosixLauncher,
  runDshDoctor,
  syncDshAdapter,
  UWDOCTOR_COMMAND_NAME,
  UWDOCTOR_PLUGIN_NAME,
  parseUwDoctorArgs,
  runUwDoctorReport,
  formatDshDoctorReport,
  createUwDoctorCommandHandler,
  createUwDoctorTuiPlugin,
} from "../src/index.mjs";

function makeSampleInventory() {
  const now = () => new Date("2026-12-05T12:00:00.000Z");
  return buildInventory({
    providers: {
      openrouter: { baseUrl: "https://openrouter.ai/api/v1", wire: "openai-completions" },
      chutes: { baseUrl: "https://llm.chutes.ai/v1", wire: "openai-completions" },
      anthropic: { baseUrl: "https://api.anthropic.com/v1", wire: "anthropic-messages" },
    },
    chosenKeys: {
      openrouter: { id: "openrouter.free", provider: "openrouter", tier: "free" },
      chutes: { id: "chutes.free", provider: "chutes", tier: "free" },
      anthropic: { id: "anthropic.paid", provider: "anthropic", tier: "paid" },
    },
    catalog: {
      schemaVersion: 2,
      models: [
        {
          id: "openrouter/deepseek/deepseek-r1",
          provider: "openrouter",
          model: "deepseek/deepseek-r1",
          limits: { contextTokens: 163840, maxOutputTokens: 32768 },
          capabilities: { reasoning: true, toolCalling: true, outputModalities: ["text"] },
          pricing: { offers: [{ provider: "openrouter", inputPerMillion: 0, outputPerMillion: 0 }] },
        },
        {
          id: "anthropic/claude-sonnet-4",
          provider: "anthropic",
          model: "claude-sonnet-4",
          limits: { contextTokens: 200000, maxOutputTokens: 64000 },
          capabilities: {
            reasoning: true,
            reasoningEfforts: ["low", "medium", "high"],
            toolCalling: true,
            vision: true,
            inputModalities: ["text", "image"],
            outputModalities: ["text"],
          },
          pricing: { offers: [{ provider: "anthropic", inputPerMillion: 3, outputPerMillion: 15 }] },
        },
      ],
    },
    discovered: {
      schemaVersion: 1,
      providers: {
        openrouter: {
          outcome: "ok",
          models: [
            { id: "deepseek/deepseek-r1:free", contextWindow: 163840 },
            { id: "openrouter/auto" },
          ],
        },
        chutes: {
          outcome: "ok",
          models: [{ id: "deepseek/deepseek-r1" }], // missing limits -> borrows from openrouter sibling
        },
        anthropic: {
          outcome: "ok",
          models: [{ id: "claude-sonnet-4", contextWindow: 200000 }],
        },
      },
    },
    fidelityStore: {
      models: {
        "openrouter/deepseek/deepseek-r1:free": { tier: "v", transport: "direct", at: now().toISOString() },
        "chutes/deepseek/deepseek-r1": { tier: "t", transport: "direct", at: now().toISOString() },
      },
    },
    now,
  });
}

test("describeAdapter reports implemented DSH adapter with pi-ai router", () => {
  const info = describeAdapter();
  assert.equal(info.id, "dsh");
  assert.equal(info.router, "pi-ai");
  assert.equal(info.implemented, true);
});

test("buildCatalogExport projects inventory, backfills sibling limits, respects reasoning precedence, and excludes secrets", () => {
  const inv = makeSampleInventory();
  const doc = buildCatalogExport({
    inventory: inv,
    reasoningProbes: {
      models: {
        "chutes/deepseek/deepseek-r1": { levels: ["low", "high"] },
      },
    },
  });

  assert.equal(doc.schema, CATALOG_EXPORT_SCHEMA);
  assert.equal(doc.schemaVersion, CATALOG_EXPORT_SCHEMA);
  assert.equal(doc.builtAt, doc.generatedAt);
  assert.equal(doc.errors.length, 0);
  assert.equal(doc.records.length, 4);

  const orR1 = doc.records.find((r) => r.provider === "openrouter" && r.model === "deepseek/deepseek-r1:free");
  const chutesR1 = doc.records.find((r) => r.provider === "chutes" && r.model === "deepseek/deepseek-r1");
  const poolAuto = doc.records.find((r) => r.model === "openrouter/auto");
  const sonnet = doc.records.find((r) => r.provider === "anthropic");

  assert.equal(orR1.wire, "openai");
  assert.equal(orR1.credentialTarget, "LLMKEY:openrouter.free");
  assert.equal(orR1.contextWindow, 163840);
  assert.equal(orR1.limitsSource.contextWindow, "catalog");

  // Sibling borrow from openrouter/deepseek/deepseek-r1:free
  assert.equal(chutesR1.contextWindow, 163840);
  assert.equal(chutesR1.limitsSource.contextWindow, "borrowed:openrouter/deepseek/deepseek-r1:free");
  assert.equal(chutesR1.reasoning.source, "probed");
  assert.deepEqual(chutesR1.reasoning.levels, ["low", "high"]);

  // Pool alias never borrows -> falls back to conservative default
  assert.equal(poolAuto.contextWindow, LIMIT_DEFAULTS.contextWindow);
  assert.equal(poolAuto.limitsSource.contextWindow, "inferred");

  // Catalog-sourced graded reasoning wins
  assert.equal(sonnet.wire, "anthropic");
  assert.equal(sonnet.reasoning.graded, true);
  assert.equal(sonnet.reasoning.source, "catalog");
  assert.deepEqual(sonnet.reasoning.levels, ["low", "medium", "high"]);
});

test("DshObserver normalizes embedded HTTP statuses, redacts secrets, and flushes to core health store", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-dsh-obs-"));
  try {
    const fakeKey = "sk-ant-" + "abcdefghijklmnopqrstuvwx";
    const ev = normalizeDshOutcome({
      provider: "groq",
      model: "llama-3.3-70b",
      status: "error",
      message: `429: Rate limit hit with Bearer tok_secret1234567890 and ${fakeKey}`,
    });
    assert.equal(ev.httpStatus, 429);
    assert.equal(ev.kind, "rate");
    assert.equal(ev.message.includes("tok_secret1234567890"), false);
    assert.equal(ev.message.includes(fakeKey), false);

    const t0 = new Date("2026-12-05T12:00:00.000Z");
    const obs = createDshObserver({ uwHome: tmp, debounceMs: 5000, now: () => t0 });
    obs.record({
      provider: "groq",
      model: "llama-3.3-70b",
      status: "rate",
      httpStatus: 429,
      nowMs: t0.getTime(),
    });
    assert.equal(obs.pendingCount(), 1);
    const flushed = obs.dispose();
    assert.equal(flushed.flushed, 1);

    const store = loadHealthStore(uwPaths(tmp).healthFile);
    const summary = summarizeProviderHealth(store, "groq", { nowMs: t0.getTime() + 1000 });
    assert.equal(summary.providerStatus, "rate");
    assert.deepEqual(summary.sources, ["dsh"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("writeDshPolicyPatch targets dsh-base id, preserves user YAML entries, and filters by available vault keys", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-dsh-pol-"));
  try {
    const profileDir = path.join(tmp, "profile-tui");
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, "package.json"),
      JSON.stringify({ dsh: { profile: { bundles: ["@deepseek-harness-tui/dsh-tui"] } } }),
    );
    fs.writeFileSync(
      path.join(profileDir, "cordis.patch.yml"),
      "- insert:\n    - id: custom-user-plugin\n      name: my-plugin\n",
    );

    const exportDoc = buildCatalogExport({ inventory: makeSampleInventory() });
    const built = buildDshSubagentPolicy(exportDoc, {
      availableVaultIds: new Set(["openrouter.free"]),
    });
    assert.equal(built.enabled, true);
    assert.deepEqual(built.allowedModels, ["uw-openrouter:deepseek/deepseek-r1:free"]);

    const res = writeDshPolicyPatch({
      profileDir,
      catalogExport: exportDoc,
      availableVaultIds: new Set(["openrouter.free"]),
    });
    assert.equal(res.hasDshTui, true);
    assert.equal(res.written, true);
    const raw = fs.readFileSync(res.patchFile, "utf8");
    assert.ok(raw.includes("custom-user-plugin"));
    assert.ok(raw.includes(`- id: "${BASE_SUBAGENT_SETTINGS_ID}"`));
    assert.ok(raw.includes('provider: "uw-openrouter"'));
    assert.ok(raw.includes('model: "deepseek/deepseek-r1:free"'));
    assert.ok(raw.includes("agentOptions:"));
    assert.equal(raw.includes("- update:"), false);
    assert.equal(raw.includes("dsh-tui-subagent-model-selection-settings"), false);

    // Re-running updates in place without duplicating user entries
    writeDshPolicyPatch({
      profileDir,
      catalogExport: exportDoc,
      availableVaultIds: new Set(["openrouter.free", "chutes.free"]),
    });
    const raw2 = fs.readFileSync(res.patchFile, "utf8");
    assert.equal(raw2.split("custom-user-plugin").length - 1, 1);
    assert.ok(raw2.includes('provider: "uw-chutes"'));
    assert.ok(raw2.includes('model: "deepseek/deepseek-r1"'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("provider bridge builds routes, resolves vault & extension credentials, and syncs/doctors cleanly", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-dsh-bridge-"));
  try {
    const inv = makeSampleInventory();
    saveInventory(inv, uwPaths(tmp).inventoryFile);

    const profileDir = path.join(tmp, "profile");
    fs.mkdirSync(profileDir, { recursive: true });

    const synced = await syncDshAdapter({ uwHome: tmp, profileDir });
    assert.equal(synced.ok, true);
    assert.equal(synced.summary.total, 4);
    assert.ok(fs.existsSync(synced.exportFile));
    assert.ok(synced.policyPatch.written);

    const loaded = loadCatalogExport(synced.exportFile);
    const routes = buildDshProviderRoutes(loaded);
    assert.equal(routes.length, 3);
    assert.deepEqual(
      routes.map((r) => r.routeId),
      ["uw-anthropic", "uw-chutes", "uw-openrouter"],
    );

    const backend = createFileEncBackend({ vaultDir: path.join(tmp, "vault"), passphrase: "secret" });
    backend.set("LLMKEY:openrouter.free", "or-val-123");

    const resolver = createVaultCredentialResolver({
      uwHome: tmp,
      backend,
      extensionHost: {
        loaded: [
          {
            id: "custom-bridge",
            hooks: {
              credentialProviders: [
                {
                  provider: "chutes",
                  getCredential: async () => ({ apiKey: "ext-token-999" }),
                },
              ],
            },
          },
        ],
      },
    });

    const orCred = await resolver.resolve(routes.find((r) => r.provider === "openrouter"));
    assert.equal(orCred.apiKey, "or-val-123");
    const chutesCred = await resolver.resolve(routes.find((r) => r.provider === "chutes"));
    assert.equal(chutesCred.apiKey, "ext-token-999");

    // Cordis plugin registration
    let registered = null;
    const plugin = createCordisPlugin({ uwHome: tmp, backend });
    const handle = plugin.apply({
      llm: { registerUwRoutes: (r) => { registered = r; } },
      on: () => {},
    });
    assert.equal(registered.length, 3);
    handle.dispose();

    // Freshness, launcher, and doctor
    assert.equal(checkCatalogExportFreshness({ uwHome: tmp }).fresh, true);
    const launch = launchDsh({
      uwHome: tmp,
      args: ["--resume", "abc"],
      runCommand: (cmd, args) => {
        assert.equal(cmd, "dsh");
        assert.deepEqual(args, ["--profile", "tui", "--resume", "abc"]);
        return { status: 0 };
      },
    });
    assert.equal(launch.exitCode, 0);
    assert.ok(generatePowerShellLauncher().includes("UW_HOME"));
    assert.ok(generatePosixLauncher().includes("UW_HOME"));

    const doc = await runDshDoctor({ uwHome: tmp, profileDir, hasDshBin: () => true });
    assert.equal(doc.adapter, "dsh");
    assert.equal(doc.ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("/uwdoctor DSH TUI command and Cordis plugin run core + DSH diagnostics without CCR", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-dsh-uwdoctor-"));
  try {
    const inv = makeSampleInventory();
    saveInventory(inv, uwPaths(tmp).inventoryFile);
    const profileDir = path.join(tmp, "profile-tui");
    fs.mkdirSync(profileDir, { recursive: true });
    await syncDshAdapter({ uwHome: tmp, profileDir });

    assert.deepEqual(parseUwDoctorArgs("--json --profile-dir /tmp/p"), { json: true, profileDir: "/tmp/p" });
    assert.deepEqual(parseUwDoctorArgs({ rawArgs: "--profile-dir=/tmp/q" }), { json: false, profileDir: "/tmp/q" });

    const report = await runUwDoctorReport({
      uwHome: tmp,
      vaultDir: path.join(tmp, "vault"),
      profileDir,
      hasDshBin: () => true,
    });
    assert.ok(report.checks.some((c) => c.id === "core.node" && c.ok));
    assert.ok(report.checks.some((c) => c.id === "dsh.catalog-export" && c.ok));
    assert.ok(formatDshDoctorReport(report).includes("Verdict:"));

    // Standalone TUI plugin registers /uwdoctor command and cleans up via effect
    const commands = [];
    let disposed = false;
    let lastReport = null;
    const tuiPlugin = createUwDoctorTuiPlugin({
      uwHome: tmp,
      vaultDir: path.join(tmp, "vault"),
      profileDir,
      hasDshBin: () => true,
      onReport: (r) => { lastReport = r; },
    });
    assert.equal(tuiPlugin.name, UWDOCTOR_PLUGIN_NAME);
    const effects = [];
    const handle = tuiPlugin.apply({
      commands: {
        register: (def) => {
          commands.push(def);
          return () => { disposed = true; };
        },
      },
      effect: (fn) => effects.push(fn),
    });
    assert.equal(commands.length, 1);
    assert.equal(commands[0].name, UWDOCTOR_COMMAND_NAME);

    const textRes = await commands[0].handler("");
    assert.equal(textRes.kind, "success");
    assert.ok(textRes.message.includes("dsh.catalog-export"));
    assert.ok(lastReport);

    const jsonRes = await commands[0].handler("--json");
    assert.equal(jsonRes.kind, "success");
    assert.ok(Array.isArray(JSON.parse(jsonRes.message).checks));

    // Also verify createCordisPlugin registers /uwdoctor when ctx.commands is present
    const providerCmds = [];
    const backend = createFileEncBackend({ vaultDir: path.join(tmp, "vault"), passphrase: "pw" });
    const providerPlugin = createCordisPlugin({ uwHome: tmp, backend, hasDshBin: () => true });
    const pHandle = providerPlugin.apply({
      llm: { registerUwRoutes: () => {} },
      commands: { register: (def) => { providerCmds.push(def); return () => {}; } },
      on: () => {},
    });
    assert.ok(providerCmds.some((c) => c.name === UWDOCTOR_COMMAND_NAME));
    pHandle.dispose();

    // Verify effect disposal cleans up command registration
    effects.forEach((fn) => fn()());
    assert.equal(disposed, true);
    handle.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("multi-profile Windows+WSL DSH sync preserves per-host entries, detects drift, and overlays unified live model status", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-dsh-multiprofile-"));
  try {
    const inv = makeSampleInventory();
    saveInventory(inv, uwPaths(tmp).inventoryFile);

    const winProfile = path.join(tmp, "win-tui");
    const wslProfile = path.join(tmp, "wsl-tui");
    fs.mkdirSync(winProfile, { recursive: true });
    fs.mkdirSync(wslProfile, { recursive: true });
    fs.writeFileSync(
      path.join(winProfile, "cordis.patch.yml"),
      "- insert:\n    - id: mcp-win\n      config:\n        command: npx.cmd\n",
    );
    fs.writeFileSync(
      path.join(wslProfile, "cordis.patch.yml"),
      "- insert:\n    - id: mcp-linux\n      config:\n        command: /usr/local/bin/tool\n",
    );

    // Save configured profileDirs (including an unreachable foreign-OS path to verify graceful skip)
    const unreachablePath = process.platform === "win32" ? "/home/dev/.dsh/profiles/tui" : "Z:\\nonexistent\\.dsh\\profiles\\tui";
    saveConfig(
      {
        ...defaultConfig(),
        dsh: { profileDirs: [winProfile, wslProfile, unreachablePath] },
      },
      tmp,
    );

    const synced = await syncDshAdapter({ uwHome: tmp });
    assert.equal(synced.ok, true);
    assert.equal(synced.policyPatches.length, 3);
    assert.equal(synced.policyPatches.filter((p) => p.written).length, 2);
    assert.equal(synced.policyPatches.filter((p) => p.skipped).length, 1);

    // Per-platform user entries preserved, UW-managed blocks identical
    const winText = fs.readFileSync(path.join(winProfile, "cordis.patch.yml"), "utf8");
    const wslText = fs.readFileSync(path.join(wslProfile, "cordis.patch.yml"), "utf8");
    assert.ok(winText.includes("mcp-win"));
    assert.ok(wslText.includes("mcp-linux"));
    assert.equal(extractManagedPolicyBlock(winText), extractManagedPolicyBlock(wslText));

    // Doctor reports no drift when synced
    const docClean = await runDshDoctor({ uwHome: tmp, hasDshBin: () => true });
    const driftClean = docClean.checks.find((c) => c.id === "dsh.profile-drift");
    assert.equal(driftClean?.ok, true);

    // Introduce drift on WSL profile -> doctor catches it
    fs.writeFileSync(
      path.join(wslProfile, "cordis.patch.yml"),
      wslText.replace("deepseek/deepseek-r1:free", "stale-old-model"),
    );
    const docDrifted = await runDshDoctor({ uwHome: tmp, hasDshBin: () => true });
    const driftBad = docDrifted.checks.find((c) => c.id === "dsh.profile-drift");
    assert.equal(driftBad?.ok, false);
    assert.equal(driftBad?.severity, "warn");

    // Cross-platform target resolution helper converts Windows <-> WSL paths cleanly
    const wslTargets = resolveDshProfileTargets({
      configProfileDirs: [
        "C:\\Users\\dev\\.dsh\\profiles\\tui",
        "\\\\wsl.localhost\\rocky\\home\\dev\\.dsh\\profiles\\tui",
      ],
      platform: "linux",
      isWsl: true,
      env: { WSL_DISTRO_NAME: "rocky" },
    });
    assert.deepEqual(
      wslTargets.map((t) => t.resolved),
      ["/mnt/c/Users/dev/.dsh/profiles/tui", "/home/dev/.dsh/profiles/tui"],
    );

    // Unified cross-harness live model status overlays outcomes from any harness source
    const now = new Date("2026-12-05T12:10:00.000Z");
    recordOutcomes(
      [
        {
          provider: "openrouter",
          model: "deepseek/deepseek-r1:free",
          source: "external-harness",
          ok: true,
          metrics: { ttftMs: 140, durationMs: 500, outputTokens: 50 },
        },
        {
          provider: "anthropic",
          model: "claude-sonnet-4",
          source: "external-harness",
          ok: false,
          httpStatus: 429,
          message: "rate limited",
        },
      ],
      { filePath: uwPaths(tmp).healthFile, now: () => now },
    );

    const unified = loadUnifiedModelStatus({ uwHome: tmp, nowMs: now.getTime() + 1000 });
    assert.equal(unified.models["openrouter/deepseek/deepseek-r1:free"].status, "ok");
    assert.equal(unified.models["openrouter/deepseek/deepseek-r1:free"].ttftMs, 140);
    assert.equal(unified.models["anthropic/claude-sonnet-4"].status, "rate");

    const expDoc = loadCatalogExport(path.join(tmp, "state", "catalog-export.json"));
    const routes = buildDshProviderRoutes(expDoc, {
      healthStore: loadHealthStore(uwPaths(tmp).healthFile),
      nowMs: now.getTime() + 1000,
    });
    const anthropicModel = routes.find((r) => r.provider === "anthropic").models[0];
    assert.equal(anthropicModel.modelStatus, "rate");
    assert.equal(anthropicModel.effectiveStatus, "rate");
    assert.equal(anthropicModel.liveSource, "external-harness");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("syncDshAdapter reads per-harness DSH policy (policy-owner harnesses.dsh and config.dsh.policy) instead of hardcoded defaults", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-dsh-policy-"));
  try {
    const inv = makeSampleInventory();
    saveInventory(inv, uwPaths(tmp).inventoryFile);
    const profileDir = path.join(tmp, "tui");
    fs.mkdirSync(profileDir, { recursive: true });

    // 1. Default DSH policy is free-only -> openrouter + chutes free models (2) are eligible; paid anthropic excluded
    const defSync = await syncDshAdapter({ uwHome: tmp, profileDir });
    assert.equal(defSync.ok, true);
    assert.equal(defSync.dshPolicy.preset, "free-1m");
    assert.equal(defSync.dshPolicy.eligible, 2);
    assert.equal(defSync.policyPatch.allowedCount, 2);

    // 2. Configuring config.dsh.policy to dynamic includes paid Anthropic model too (3 total)
    saveConfig(
      {
        ...defaultConfig(),
        dsh: {
          profileDirs: [profileDir],
          policy: { mode: "dynamic", source: "all-providers", ctx: "any" },
        },
      },
      tmp,
    );
    const cfgSync = await syncDshAdapter({ uwHome: tmp });
    assert.equal(cfgSync.ok, true);
    assert.equal(cfgSync.dshPolicy.owner.mode, "dynamic");
    assert.equal(cfgSync.dshPolicy.eligible, 3);
    assert.equal(cfgSync.policyPatch.allowedCount, 3);
    const compiledDsh = readCompiledPolicy(tmp, { harness: "dsh" });
    assert.equal(compiledDsh?.counts?.eligible, 3);

    // 3. Saving explicit harnesses.dsh = default (Off) overrides config and disables DSH subagent allowlist
    saveHarnessPolicy("dsh", { mode: "default" }, tmp);
    const offSync = await syncDshAdapter({ uwHome: tmp });
    assert.equal(offSync.ok, true);
    assert.equal(offSync.dshPolicy.preset, "off");
    assert.equal(offSync.dshPolicy.eligible, 0);
    assert.equal(offSync.policyPatch.allowedCount, 0);
    const patchText = fs.readFileSync(path.join(profileDir, "cordis.patch.yml"), "utf8");
    assert.ok(patchText.includes("enabled: false"));
    assert.ok(patchText.includes("allowedModels: []"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
