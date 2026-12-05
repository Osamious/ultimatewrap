import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CC_CONTRACT,
  PATCHES,
  validateRecipes,
  applyPatch,
  revertPatch,
  classifyVersioned,
  transformStatusline,
  modelCommand,
  probeCcrRpcSurface,
  checkEditorWiring,
  checkHandoffContract,
  checkClaudeFingerprint,
  pinClaudeFingerprint,
  checkGatewayDiscovery,
  checkHudShim,
  runHudRoundTrip,
  checkRpcSurface,
  checkCcrPatch,
  checkCcrPatches,
  checkCcrEntryPatches,
  diagnoseCcrContracts,
  runCcrDoctor,
  MAX_HANDOFF_AGE_MS,
  GATEWAY_DISCOVERY_CACHE_WARN_BYTES,
} from "../src/index.mjs";

test("CCR patch recipes self-validate and round-trip apply/revert cleanly", () => {
  const v = validateRecipes();
  assert.equal(v.ok, true, v.problems.join("; "));
  assert.equal(PATCHES.length, 10);

  for (const p of PATCHES) {
    // Build synthetic stock text matching all step counts and guard token counts
    let stock = p.steps.map((s) => `${s.find}\n`.repeat(s.count)).join("// sep\n");
    for (const g of p.guards ?? []) {
      const existing = stock.split(g.token).length - 1;
      for (let i = existing; i < g.count; i += 1) stock += `;${g.token}()`;
    }
    const applied = applyPatch(stock, p);
    assert.notEqual(applied, stock);
    const reverted = revertPatch(applied, p);
    assert.equal(reverted, stock);
  }

  // Versioned applicability marks 3.0.22 CLI patches n/a on 3.1.5
  const patchA = PATCHES.find((p) => p.id === "A");
  assert.equal(classifyVersioned("completely unrelated bundle", patchA, { cli: "3.1.5" }).state, "n/a");
});

test("CCR patch doctor checks distinguish applied, missing, n/a, stale anchor, and unverified versions", () => {
  // Patch A on 3.0.22: stock -> red, patched -> green, vanished -> amber
  const stockA = checkCcrPatch({
    file: "cli.js",
    read: () => 'var PN="gateway",K7=5e3,z7=15e3;',
    version: "3.0.22",
    verified: "3.0.22",
  });
  assert.equal(stockA.verdict, "red");
  assert.equal(stockA.severity, "error");

  const patchedA = checkCcrPatch({
    file: "cli.js",
    read: () => 'var PN="gateway",K7=2e4,z7=15e3;',
    version: "3.0.22",
    verified: "3.0.22",
  });
  assert.equal(patchedA.verdict, "green");

  const naA = checkCcrPatch({
    file: "cli.js",
    read: () => "no anchor in 3.1.5",
    version: "3.1.5",
    verified: "3.1.5",
  });
  assert.equal(naA.verdict, "green");
  assert.ok(naA.summary.includes("n/a"));

  const staleA = checkCcrPatch({
    file: "cli.js",
    read: () => "anchor vanished on unknown 9.9.9",
    version: "9.9.9",
    verified: "3.1.5",
  });
  assert.equal(staleA.verdict, "amber");

  // Entry patches G/H (3.1.3) vs I/J (3.1.5)
  const pI = PATCHES.find((p) => p.id === "I");
  const pJ = PATCHES.find((p) => p.id === "J");
  const stock315 =
    pI.steps.map((s) => s.find).join(";") + ";" + `${pJ.steps[0].find};`.repeat(2);
  const patched315 = applyPatch(applyPatch(stock315, pI), pJ);

  const entryChecks = checkCcrEntryPatches({
    entryText: patched315,
    version: "3.1.5",
    verified: "3.1.5",
  });
  assert.equal(entryChecks.length, 4);
  assert.ok(entryChecks.every((c) => c.verdict === "green"));

  const cliPatchesOn315 = checkCcrPatches({
    cliText: "rewritten 3.1.5 cli",
    libText: applyPatch(`${PATCHES.find((p) => p.id === "E").steps[0].find};`.repeat(2), PATCHES.find((p) => p.id === "E")),
    version: "3.1.5",
    verified: "3.1.5",
    libVersion: "1.0.21",
  });
  assert.ok(cliPatchesOn315.every((c) => c.verdict === "green"));
});

test("RPC surface probe classifies auth, refused, timeout, method-error, and version mismatch", async () => {
  const svc = { origin: "http://127.0.0.1:3456", token: "tok" };

  // Happy path with probeProvider returning ok:false (method exists) and matching version
  const okSurf = await probeCcrRpcSurface({
    service: svc,
    env: {},
    fetchImpl: async (_url, init) => {
      const { method } = JSON.parse(init.body);
      if (method === "getAppInfo") return { ok: true, status: 200, json: async () => ({ value: { version: "3.1.5" } }) };
      if (method === "probeProvider") return { ok: true, status: 200, json: async () => ({ ok: false, error: "bad arg" }) };
      return { ok: true, status: 200, json: async () => ({ value: { Providers: [] } }) };
    },
  });
  assert.equal(okSurf.runningVersion, "3.1.5");
  assert.equal(checkRpcSurface({ ...okSurf, installedVersion: "3.1.5" }).verdict, "green");
  assert.equal(checkRpcSurface({ ...okSurf, installedVersion: "3.1.6" }).verdict, "amber");

  // 401 auth failure -> red
  const authSurf = await probeCcrRpcSurface({
    service: svc,
    env: {},
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }),
  });
  assert.equal(checkRpcSurface(authSurf).verdict, "red");

  // Refused -> amber
  const refusedSurf = await probeCcrRpcSurface({
    service: svc,
    env: {},
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(checkRpcSurface(refusedSurf).verdict, "amber");

  // Timeout -> amber
  const timeoutSurf = await probeCcrRpcSurface({
    service: svc,
    env: {},
    fetchImpl: async () => {
      const err = new Error("aborted");
      err.name = "TimeoutError";
      throw err;
    },
  });
  assert.equal(checkRpcSurface(timeoutSurf).verdict, "amber");
});

test("Claude Code contract checks: editor, handoff, fingerprint, startup-discovery, and HUD shim", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-cc-contract-"));
  try {
    const realEditor = path.join(tmp, "code.exe");
    fs.writeFileSync(realEditor, "bin");
    const dispatcher = path.join(tmp, "uwpick.cmd");

    assert.equal(
      checkEditorWiring({ env: { EDITOR: dispatcher, UW_REAL_EDITOR: realEditor }, dispatcherPath: dispatcher }).verdict,
      "green",
    );
    assert.equal(
      checkEditorWiring({ env: { EDITOR: "notepad.exe", UW_REAL_EDITOR: realEditor }, dispatcherPath: dispatcher }).verdict,
      "red",
    );
    assert.equal(
      checkEditorWiring({ env: { EDITOR: dispatcher, UW_REAL_EDITOR: path.join(tmp, "missing.exe") }, dispatcherPath: dispatcher }).verdict,
      "red",
    );

    const nowMs = Date.parse("2026-12-05T12:00:00Z");
    assert.equal(checkHandoffContract([], { now: nowMs }).verdict, "amber");
    assert.equal(
      checkHandoffContract([JSON.stringify({ at: "2026-12-04T12:00:00Z", argv2: "buf.tmp", existed: true, wrote: true })], { now: nowMs }).verdict,
      "green",
    );
    assert.equal(
      checkHandoffContract([JSON.stringify({ at: "2026-12-04T12:00:00Z", argv2: null, existed: false, wrote: false })], { now: nowMs }).verdict,
      "red",
    );
    const oldAt = new Date(nowMs - MAX_HANDOFF_AGE_MS - 86_400_000).toISOString();
    assert.equal(
      checkHandoffContract([JSON.stringify({ at: oldAt, argv2: "buf.tmp", existed: true, wrote: true })], {
        now: nowMs,
        claudeRunSince: nowMs - 1000,
      }).verdict,
      "red",
    );

    assert.equal(checkClaudeFingerprint({ parseFailed: true }, {}).verdict, "red");
    assert.equal(checkClaudeFingerprint({ ccVersion: "2.1.310", ccCommit: "abc" }, {}).verdict, "amber");
    assert.equal(
      checkClaudeFingerprint({ ccVersion: "2.1.311", ccCommit: "def" }, { ccVersion: "2.1.310", ccCommit: "abc" }).verdict,
      "amber",
    );
    assert.equal(
      checkClaudeFingerprint({ ccVersion: "2.1.310", ccCommit: "abc" }, { ccVersion: "2.1.310", ccCommit: "abc" }).verdict,
      "green",
    );

    assert.equal(checkGatewayDiscovery({ envValue: "1", cacheBytes: null }).verdict, "red");
    assert.equal(checkGatewayDiscovery({ envValue: "0", cacheBytes: GATEWAY_DISCOVERY_CACHE_WARN_BYTES + 1 }).verdict, "amber");
    assert.equal(checkGatewayDiscovery({ envValue: "0", cacheBytes: 1024 }).verdict, "green");

    assert.equal(runHudRoundTrip().ok, true);
    assert.equal(checkHudShim({ install: null }).verdict, "green");
    assert.equal(checkHudShim({ install: { previousCommand: "missing" }, wrappedExists: false }).verdict, "red");
    assert.equal(checkHudShim({ install: { previousCommand: "ok" }, wrappedExists: true }).verdict, "green");

    // HUD transformStatusline strips [1m] decoration and updates percentages
    const rawHud = JSON.stringify({
      model: { id: "google/gemini-3.5-flash[1m]", display_name: "Gemini" },
      context_window: { context_window_size: 200000, current_usage: { input_tokens: 100000 } },
    });
    const out = JSON.parse(transformStatusline(rawHud, new Map([["google/gemini-3.5-flash", 1000000]])));
    assert.equal(out.context_window.context_window_size, 1000000);
    assert.equal(out.context_window.used_percentage, 10);
    assert.equal(out.context_window.remaining_percentage, 90);

    assert.equal(modelCommand("groq", "llama-3.3-70b"), "/model groq/llama-3.3-70b");
    assert.throws(() => modelCommand("groq", "../bad"), /rejected/);

    // Pure aggregator combines checks and computes worst verdict
    const agg = diagnoseCcrContracts({
      gatewayDiscovery: { envValue: "true", cacheBytes: null },
      hud: { install: null },
    });
    assert.equal(agg.verdict, "red");
    assert.equal(agg.hasHardFailure, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runCcrDoctor runs full deep checks and handles --accept-fingerprint cleanly", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-ccr-deep-doc-"));
  try {
    const uwHome = path.join(tmp, "uw");
    const ccrAppDir = path.join(tmp, "appdata");
    const ccrDir = path.join(ccrAppDir, "claude-code-router");
    const claudeDir = path.join(tmp, ".claude");
    const ccrInstall = path.join(tmp, "ccr-pkg");
    const gwLibDir = path.join(ccrInstall, "node_modules", "@the-next-ai", "ai-gateway");

    fs.mkdirSync(ccrDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(path.join(ccrInstall, "dist", "main"), { recursive: true });
    fs.mkdirSync(path.join(gwLibDir, "dist"), { recursive: true });
    fs.mkdirSync(path.join(uwHome, "menu"), { recursive: true });
    fs.mkdirSync(path.join(uwHome, "state"), { recursive: true });

    fs.writeFileSync(path.join(ccrDir, "config.json"), JSON.stringify({ Providers: [], Router: {} }));
    fs.writeFileSync(path.join(ccrDir, "service.json"), JSON.stringify({ url: "http://127.0.0.1:3456?ccr_web_token=t" }));
    fs.writeFileSync(
      path.join(claudeDir, "settings.json"),
      JSON.stringify({ env: { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "0" } }),
    );

    const realEditor = path.join(tmp, "editor.exe");
    const dispatcher = path.join(uwHome, "menu", "uwpick.cmd");
    fs.writeFileSync(realEditor, "bin");
    fs.writeFileSync(dispatcher, "@echo off\n");
    fs.writeFileSync(
      path.join(uwHome, "state", "handoff.json"),
      `${JSON.stringify({ at: new Date().toISOString(), argv2: "buf.tmp", existed: true, wrote: true })}\n`,
    );

    // Seed patched CCR 3.1.5 install
    fs.writeFileSync(path.join(ccrInstall, "package.json"), JSON.stringify({ version: "3.1.5" }));
    fs.writeFileSync(path.join(gwLibDir, "package.json"), JSON.stringify({ version: "1.0.21" }));
    fs.writeFileSync(path.join(ccrInstall, "dist", "main", "cli.js"), "// ccr 3.1.5");
    const pE = PATCHES.find((p) => p.id === "E");
    const pI = PATCHES.find((p) => p.id === "I");
    const pJ = PATCHES.find((p) => p.id === "J");
    fs.writeFileSync(path.join(gwLibDir, "dist", "index.js"), applyPatch(`${pE.steps[0].find};`.repeat(2), pE));
    const stockEntry = pI.steps.map((s) => s.find).join(";") + ";" + `${pJ.steps[0].find};`.repeat(2);
    fs.writeFileSync(path.join(ccrInstall, "dist", "main", "next-ai-gateway.js"), applyPatch(applyPatch(stockEntry, pI), pJ));

    const fetchImpl = async (url, init) => {
      if (url.endsWith("/health")) return { ok: true, status: 200 };
      const { method } = JSON.parse(init.body);
      if (method === "getAppInfo") return { ok: true, status: 200, json: async () => ({ value: { version: "3.1.5" } }) };
      if (method === "probeProvider") return { ok: true, status: 200, json: async () => ({ ok: false }) };
      return { ok: true, status: 200, json: async () => ({ value: {} }) };
    };

    const env = {
      CCR_INTERNAL_APP_DATA_DIR: ccrAppDir,
      EDITOR: dispatcher,
      UW_REAL_EDITOR: realEditor,
    };

    const fakeClaude = () => ({ ran: true, ccVersion: CC_CONTRACT.fingerprint, ccCommit: "abc1234", parseFailed: false });

    // First run without pinned fingerprint -> amber needsFingerprintAccept
    const first = await runCcrDoctor({
      uwHome,
      env,
      fetchImpl,
      installDir: ccrInstall,
      claudeConfigDir: claudeDir,
      readClaudeFingerprintImpl: fakeClaude,
    });
    assert.equal(first.needsFingerprintAccept, true);
    assert.equal(first.verdict, "amber");
    assert.ok(first.checks.some((c) => c.id === "ccr.rpc" && c.verdict === "green"));
    assert.ok(first.checks.some((c) => c.id === "ccr.startup-discovery" && c.verdict === "green"));
    assert.ok(first.checks.some((c) => c.id === "ccr.literal-model-patch-315" && c.verdict === "green"));

    // Second run with acceptFingerprint -> pins capabilities.json and turns GREEN
    const pinned = await runCcrDoctor({
      uwHome,
      env,
      fetchImpl,
      installDir: ccrInstall,
      claudeConfigDir: claudeDir,
      readClaudeFingerprintImpl: fakeClaude,
      acceptFingerprint: true,
    });
    assert.equal(pinned.fingerprintPinned?.ok, true);
    assert.equal(pinned.verdict, "green");
    assert.equal(pinned.ok, true);
    assert.ok(fs.existsSync(path.join(uwHome, "state", "capabilities.json")));

    // Pinning with unreadable version must fail without overwriting capabilities.json
    const badPin = pinClaudeFingerprint({ uwHome, current: { ran: false } });
    assert.equal(badPin.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
