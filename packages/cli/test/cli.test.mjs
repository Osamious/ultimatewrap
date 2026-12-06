import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createFileEncBackend, acquireLock, EXIT_BUSY, uwPaths, recordOutcomes } from "@uw/core";
import { parseArgv, runCli, renderPlatformSchedule } from "../src/index.mjs";

const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UWDOCTOR_BIN = path.join(CLI_DIR, "bin", "uwdoctor.mjs");

test("parseArgv handles flags, --key=value, positionals, and -- separator", () => {
  const res = parseArgv(["init", "--adapters", "dsh,ccr", "--backend=file-enc", "--force", "--json"]);
  assert.deepEqual(res.positionals, ["init"]);
  assert.equal(res.flags.adapters, "dsh,ccr");
  assert.equal(res.flags.backend, "file-enc");
  assert.equal(res.flags.force, true);
  assert.equal(res.flags.json, true);
});

test("uw init, provider, key, policy, schedule, and status lifecycle never leaks secrets", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-cli-life-"));
  try {
    const uwHome = path.join(tmp, "uw");
    const vaultDir = path.join(tmp, "vault");
    const backend = createFileEncBackend({ vaultDir, passphrase: "test-pass" });
    const secretVal = "demo-secret-never-printed-999";
    const env = { GROQ_API_KEY: secretVal };

    const initRes = await runCli(["init", "--adapters", "dsh", "--backend", "file-enc", "--json"], {
      uwHome,
      vaultDir,
      backend,
      env,
    });
    assert.equal(initRes.exitCode, 0);
    assert.equal(initRes.data.initialized, true);

    const tpls = await runCli(["provider", "templates", "--json"], { uwHome, vaultDir, backend, env });
    assert.equal(tpls.exitCode, 0);
    assert.ok(tpls.data.providers.some((p) => p.provider === "groq"));

    const addProv = await runCli(["provider", "add", "--from-template", "groq"], { uwHome, vaultDir, backend, env });
    assert.equal(addProv.exitCode, 0);

    const addKeyRes = await runCli(
      ["key", "add", "--provider", "groq", "--id", "groq.free", "--tier", "free", "--secret-env", "GROQ_API_KEY"],
      { uwHome, vaultDir, backend, env },
    );
    assert.equal(addKeyRes.exitCode, 0);
    assert.equal(addKeyRes.output.includes(secretVal), false);

    const checkKey = await runCli(["key", "check", "--json"], { uwHome, vaultDir, backend, env });
    assert.equal(checkKey.exitCode, 0);
    assert.equal(checkKey.data.ok, true);

    const setPol = await runCli(["policy", "set", "--mode", "free", "--ctx", "128k"], { uwHome, vaultDir, backend, env });
    assert.equal(setPol.exitCode, 0);

    const sched = await runCli(["schedule", "enable", "--day", "monday", "--hour", "4", "--minute", "15", "--json"], {
      uwHome,
      vaultDir,
      backend,
      env,
    });
    assert.equal(sched.exitCode, 0);
    assert.equal(sched.data.schedule.enabled, true);
    assert.equal(sched.data.schedule.dayOfWeek, "monday");

    assert.ok(renderPlatformSchedule(sched.data.schedule, { platform: "win32" }).content.includes("schtasks"));
    assert.ok(renderPlatformSchedule(sched.data.schedule, { platform: "linux" }).content.includes("15 4 * * 1"));
    assert.ok(renderPlatformSchedule(sched.data.schedule, { platform: "darwin" }).content.includes("launchd") || renderPlatformSchedule(sched.data.schedule, { platform: "darwin" }).content.includes("<plist"));

    const status = await runCli(["status", "--json"], { uwHome, vaultDir, backend, env });
    assert.equal(status.exitCode, 0);
    assert.equal(status.data.providers, 1);
    assert.equal(status.data.keys, 1);
    assert.equal(status.output.includes(secretVal), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("uw doctor surfaces extension healthProbes and uw refresh respects refresh.lock EXIT_BUSY", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-cli-ext-"));
  try {
    const uwHome = path.join(tmp, "uw");
    const vaultDir = path.join(tmp, "vault");
    const backend = createFileEncBackend({ vaultDir, passphrase: "test" });

    await runCli(["init", "--adapters", "dsh", "--backend", "file-enc"], { uwHome, vaultDir, backend });

    // Install a valid local extension with healthProbes + beforeRefresh/afterRefresh hooks
    const extDir = path.join(uwHome, "extensions", "sample-probe");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, "uw-extension.json"),
      JSON.stringify({ id: "sample-probe", version: "1.0.0", entry: "./index.mjs" }),
    );
    fs.writeFileSync(
      path.join(extDir, "index.mjs"),
      `export const healthProbes = [{ name: "local-check", probe: async () => ({ ok: true, detail: "local relay up" }) }];\n`,
    );

    const doc = await runCli(["doctor", "--json"], {
      uwHome,
      vaultDir,
      backend,
      hasDshBin: () => true,
    });
    assert.equal(doc.exitCode, 0);
    assert.ok(doc.data.checks.some((c) => c.id.includes("sample-probe") && c.summary === "local relay up"));

    // Hold refresh.lock -> uw refresh must exit with EXIT_BUSY (75)
    const lock = acquireLock(path.join(uwPaths(uwHome).stateDir, "refresh.lock"));
    assert.ok(lock);
    try {
      const busy = await runCli(["refresh", "--json"], { uwHome, vaultDir, backend });
      assert.equal(busy.exitCode, EXIT_BUSY);
      assert.equal(busy.data.busy, true);
    } finally {
      lock.release();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("uw doctor --accept-fingerprint pins Claude Code version and standalone uwdoctor bin works", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-cli-uwdoctor-"));
  try {
    const uwHome = path.join(tmp, "uw");
    const vaultDir = path.join(tmp, "vault");
    const appData = path.join(tmp, "appdata");
    const ccrDir = path.join(appData, "claude-code-router");
    const claudeDir = path.join(tmp, ".claude");
    fs.mkdirSync(ccrDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(ccrDir, "config.json"), JSON.stringify({ Providers: [], Router: {} }));
    fs.writeFileSync(path.join(ccrDir, "service.json"), JSON.stringify({ url: "http://127.0.0.1:3456?ccr_web_token=t" }));
    fs.writeFileSync(
      path.join(claudeDir, "settings.json"),
      JSON.stringify({ env: { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "0" } }),
    );

    const backend = createFileEncBackend({ vaultDir, passphrase: "pw" });
    const env = { CCR_INTERNAL_APP_DATA_DIR: appData };
    await runCli(["init", "--adapters", "ccr", "--backend", "file-enc"], { uwHome, vaultDir, backend, env });

    const fetchImpl = async (url, init) => {
      if (url.endsWith("/health")) return { ok: true, status: 200 };
      const { method } = JSON.parse(init.body);
      if (method === "getAppInfo") return { ok: true, status: 200, json: async () => ({ value: { version: "3.1.5" } }) };
      return { ok: true, status: 200, json: async () => ({ value: {} }) };
    };
    const fakeClaude = () => ({ ran: true, ccVersion: "2.1.310", ccCommit: "deadbeef", parseFailed: false });

    const beforePin = await runCli(["doctor", "--json"], {
      uwHome,
      vaultDir,
      backend,
      env,
      fetchImpl,
      claudeConfigDir: claudeDir,
      readClaudeFingerprint: fakeClaude,
    });
    assert.equal(beforePin.exitCode, 0);
    assert.equal(beforePin.data.needsFingerprintAccept, true);

    const pinned = await runCli(["doctor", "--accept-fingerprint", "--json"], {
      uwHome,
      vaultDir,
      backend,
      env,
      fetchImpl,
      claudeConfigDir: claudeDir,
      readClaudeFingerprint: fakeClaude,
    });
    assert.equal(pinned.exitCode, 0);
    assert.equal(pinned.data.fingerprintPinned?.ok, true);
    assert.equal(pinned.data.fingerprintPinned?.ccVersion, "2.1.310");
    assert.ok(fs.existsSync(path.join(uwPaths(uwHome).stateDir, "capabilities.json")));

    // Pinning when claude doctor returns no version must fail with exitCode 1
    const failedPin = await runCli(["doctor", "--accept-fingerprint", "--json"], {
      uwHome,
      vaultDir,
      backend,
      env,
      fetchImpl,
      claudeConfigDir: claudeDir,
      readClaudeFingerprint: () => ({ ran: false }),
    });
    assert.equal(failedPin.exitCode, 1);

    // Standalone `uwdoctor` binary works with --version and --json
    const verOut = execFileSync(process.execPath, [UWDOCTOR_BIN, "--version"], { encoding: "utf8" }).trim();
    assert.match(verOut, /^uw \d+\.\d+\.\d+$/);

    const dshHome = path.join(tmp, "uw-dsh");
    await runCli(["init", "--adapters", "dsh", "--backend", "file-enc"], { uwHome: dshHome, vaultDir, backend });
    const binJson = execFileSync(
      process.execPath,
      [UWDOCTOR_BIN, "--uw-home", dshHome, "--vault-dir", vaultDir, "--json"],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(binJson);
    assert.ok(Array.isArray(parsed.checks));
    assert.ok(["green", "amber", "red"].includes(parsed.verdict));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI supports repeatable --profile-dir multi-profile sync/drift checks and unified live model status", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-cli-multi-"));
  try {
    const uwHome = path.join(tmp, "uw");
    const vaultDir = path.join(tmp, "vault");
    const p1 = path.join(tmp, "profile-win");
    const p2 = path.join(tmp, "profile-wsl");
    fs.mkdirSync(p1, { recursive: true });
    fs.mkdirSync(p2, { recursive: true });

    const parsed = parseArgv(["sync", "--profile-dir", p1, "--profile-dir", p2]);
    assert.deepEqual(parsed.flags["profile-dir"], [p1, p2]);

    const backend = createFileEncBackend({ vaultDir, passphrase: "pw" });
    const init = await runCli(
      ["init", "--adapters", "dsh", "--backend", "file-enc", "--profile-dir", p1, "--profile-dir", p2, "--json"],
      { uwHome, vaultDir, backend },
    );
    assert.equal(init.exitCode, 0);
    assert.deepEqual(init.data.config.dsh.profileDirs, [p1, p2]);

    await runCli(["provider", "add", "--from-template", "groq"], { uwHome, vaultDir, backend });
    await runCli(["key", "add", "--provider", "groq", "--id", "groq.free", "--tier", "free"], {
      uwHome,
      vaultDir,
      backend,
      readSecret: async () => "secret-key",
    });

    const synced = await runCli(["sync", "--json"], { uwHome, vaultDir, backend });
    assert.equal(synced.exitCode, 0);
    assert.equal(synced.data.adapters.dsh.policyPatches.length, 2);
    assert.ok(fs.existsSync(path.join(p1, "cordis.patch.yml")));
    assert.ok(fs.existsSync(path.join(p2, "cordis.patch.yml")));

    // Record cross-harness live model outcomes and verify `uw status --json` surfaces them
    const now = new Date("2026-12-05T12:00:00.000Z");
    recordOutcomes(
      [
        { provider: "groq", model: "llama-3.3-70b", source: "dsh", ok: true, metrics: { ttftMs: 120 } },
        { provider: "groq", model: "llama-3.3-70b", source: "ccr", ok: false, httpStatus: 429 },
      ],
      { filePath: uwPaths(uwHome).healthFile, now: () => now },
    );

    const status = await runCli(["status", "--json"], {
      uwHome,
      vaultDir,
      backend,
      now: () => new Date(now.getTime() + 1000),
    });
    assert.equal(status.exitCode, 0);
    assert.deepEqual(status.data.dshProfileDirs, [p1, p2]);
    assert.equal(status.data.liveModels.observed, 1);
    assert.equal(status.data.liveModels.coolingDown, 1);
    assert.deepEqual(status.data.liveModels.sources, ["ccr", "dsh"]);
    assert.equal(status.data.modelHealth["groq/llama-3.3-70b"].status, "rate");
    assert.equal(status.data.modelHealth["groq/llama-3.3-70b"].ttftMs, 120);

    // Doctor verifies both profiles have aligned policy (no drift)
    const doc = await runCli(["doctor", "--json"], {
      uwHome,
      vaultDir,
      backend,
      hasDshBin: () => true,
    });
    assert.equal(doc.exitCode, 0);
    assert.ok(doc.data.checks.some((c) => c.id === "dsh.profile-drift" && c.ok));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("uw migrate stages legacy workspace into parallel UW_HOME and uw doctor warns on unmigrated legacy files", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-cli-migrate-"));
  try {
    const legacyUw = path.join(tmp, "legacy-uw");
    const legacyVault = path.join(tmp, "legacy-vault");
    const nextUw = path.join(tmp, "next-uw");
    const nextVault = path.join(nextUw, "vault");

    fs.mkdirSync(path.join(legacyUw, "catalog"), { recursive: true });
    fs.mkdirSync(path.join(legacyUw, "state"), { recursive: true });
    fs.mkdirSync(legacyVault, { recursive: true });

    fs.writeFileSync(
      path.join(legacyVault, "providers.json"),
      JSON.stringify([{ provider: "groq", baseUrl: "https://api.groq.com/openai/v1", protocol: "openai" }]),
    );
    fs.writeFileSync(
      path.join(legacyVault, "registry.json"),
      "\uFEFF" + JSON.stringify([{ id: "p.groq.free", provider: "groq", tier: "free" }]),
    );
    fs.writeFileSync(
      path.join(legacyUw, "catalog", "snapshot.json"),
      JSON.stringify({ rows: [{ provider: "groq", keyId: "p.groq.free", models: [{ id: "llama-3.3-70b", ctx: 131072 }] }] }),
    );
    fs.writeFileSync(
      path.join(legacyUw, "state", "bench.json"),
      JSON.stringify({ schema: 1, models: { "groq/llama-3.3-70b": { s: "ok", t: 100, d: 300, a: 1795024048 } } }),
    );
    fs.writeFileSync(
      path.join(legacyUw, "state", "tool-fidelity.json"),
      JSON.stringify({ schema: 1, models: { "groq/llama-3.3-70b": { t: "v", ok: true } } }),
    );

    const backend = createFileEncBackend({ vaultDir: nextVault, passphrase: "pw" });

    // Doctor flags legacy schemas on unmigrated workspace
    const docLegacy = await runCli(["doctor", "--json"], {
      uwHome: legacyUw,
      vaultDir: legacyVault,
      backend,
      hasDshBin: () => true,
    });
    assert.ok(docLegacy.data.checks.some((c) => c.id === "core.legacy-schema" && !c.ok));

    // Migrate into parallel staging workspace
    const mig = await runCli(
      [
        "migrate",
        "--from-uw-home",
        legacyUw,
        "--from-vault-dir",
        legacyVault,
        "--to-uw-home",
        nextUw,
        "--to-vault-dir",
        nextVault,
        "--adapters",
        "dsh",
        "--backend",
        "file-enc",
        "--json",
      ],
      { uwHome: nextUw, vaultDir: nextVault, backend },
    );
    assert.equal(mig.exitCode, 0);
    assert.equal(mig.data.counts.providers, 1);
    assert.equal(mig.data.counts.benchRecords, 1);
    assert.equal(mig.data.counts.fidelityRecords, 1);

    // Sync & doctor pass cleanly against migrated parallel workspace
    const synced = await runCli(["sync", "--dry-run", "--json"], {
      uwHome: nextUw,
      vaultDir: nextVault,
      backend,
    });
    assert.equal(synced.exitCode, 0);
    assert.equal(synced.data.inventorySummary.modelCount, 1);

    const docNext = await runCli(["doctor", "--json"], {
      uwHome: nextUw,
      vaultDir: nextVault,
      backend,
      hasDshBin: () => true,
    });
    assert.equal(docNext.data.checks.some((c) => c.id === "core.legacy-schema"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("uw policy manages per-harness dsh/ccr policies, presets, and renders the redesigned Policy Pane", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-cli-policy-"));
  try {
    const uwHome = path.join(tmp, "uw");
    const vaultDir = path.join(tmp, "vault");
    const profileDir = path.join(tmp, "tui");
    fs.mkdirSync(profileDir, { recursive: true });
    const backend = createFileEncBackend({ vaultDir, passphrase: "pw" });

    await runCli(["init", "--adapters", "dsh", "--backend", "file-enc", "--profile-dir", profileDir], {
      uwHome,
      vaultDir,
      backend,
    });
    await runCli(["provider", "add", "--from-template", "groq"], { uwHome, vaultDir, backend });
    await runCli(["key", "add", "--provider", "groq", "--id", "groq.paid", "--tier", "paid"], {
      uwHome,
      vaultDir,
      backend,
      readSecret: async () => "secret-key",
    });

    // List presets
    const presets = await runCli(["policy", "preset", "--json"], { uwHome, vaultDir, backend });
    assert.equal(presets.exitCode, 0);
    assert.ok(presets.data.presets.some((p) => p.id === "free-1m"));
    assert.ok(presets.data.presets.some((p) => p.id === "best"));

    // Apply `best` preset to DSH and `off` to CCR independently
    const setDsh = await runCli(["policy", "preset", "best", "--harness", "dsh", "--json"], {
      uwHome,
      vaultDir,
      backend,
    });
    assert.equal(setDsh.exitCode, 0);
    assert.equal(setDsh.data.harness, "dsh");
    assert.equal(setDsh.data.policy.mode, "dynamic");
    assert.equal(setDsh.data.policy.ctx, "prefer-256k");

    const setCcr = await runCli(["policy", "set", "--harness", "ccr", "--mode", "default", "--json"], {
      uwHome,
      vaultDir,
      backend,
    });
    assert.equal(setCcr.exitCode, 0);
    assert.equal(setCcr.data.policy.mode, "default");

    // `uw policy show` reports both harnesses clearly
    const show = await runCli(["policy", "show", "--json"], { uwHome, vaultDir, backend });
    assert.equal(show.exitCode, 0);
    assert.equal(show.data.harnesses.dsh.mode, "dynamic");
    assert.equal(show.data.harnesses.ccr.mode, "default");

    // `uw sync` uses the configured DSH policy
    const synced = await runCli(["sync", "--json"], { uwHome, vaultDir, backend });
    assert.equal(synced.exitCode, 0);
    assert.equal(synced.data.adapters.dsh.dshPolicy.preset, "best");

    // `uw policy pane --preview` renders the redesigned tabbed UI
    const pane = await runCli(["policy", "pane", "--preview", "--harness", "dsh", "--width", "88"], {
      uwHome,
      vaultDir,
      backend,
    });
    assert.equal(pane.exitCode, 0);
    assert.ok(pane.text.includes("DeepSeek Harness"));
    assert.ok(pane.text.includes("Claude Code (CCR)"));
    assert.ok(pane.text.includes("Quick Setup"));
    assert.ok(pane.text.includes("[Best]"));
    assert.ok(pane.text.includes("Other: Claude Code (CCR): Off (Default)"));

    // Resetting DSH restores free-1m default
    const reset = await runCli(["policy", "reset", "--harness", "dsh", "--sync", "--json"], {
      uwHome,
      vaultDir,
      backend,
    });
    assert.equal(reset.exitCode, 0);
    assert.equal(reset.data.policy.mode, "free");
    assert.equal(reset.data.policy.ctx, "prefer-1m");
    assert.equal(reset.data.sync?.ok, true);

    // `uw refresh --skip-catalog --skip-discover --skip-bench --skip-fidelity` writes structured state + log file
    const ref = await runCli(
      ["refresh", "--skip-catalog", "--skip-discover", "--skip-bench", "--skip-fidelity", "--json"],
      { uwHome, vaultDir, backend },
    );
    assert.equal(ref.exitCode, 0);
    assert.equal(ref.data.status, "ok");
    assert.ok(ref.data.logFile && fs.existsSync(ref.data.logFile));
    const logBody = fs.readFileSync(ref.data.logFile, "utf8");
    assert.ok(logBody.includes("refresh started"));
    assert.ok(logBody.includes("refresh finished: status=ok"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("uw schedule add/remove/keys manages per-key weekly refresh and uw refresh skips excluded keys without dropping cached models", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-cli-sched-keys-"));
  try {
    const uwHome = path.join(tmp, "uw");
    const vaultDir = path.join(tmp, "vault");
    const backend = createFileEncBackend({ vaultDir, passphrase: "pw" });
    const env = { KEY_ALPHA: "tok-alpha", KEY_BETA: "tok-beta" };

    await runCli(["init", "--adapters", "dsh", "--backend", "file-enc"], { uwHome, vaultDir, backend, env });
    await runCli(
      ["provider", "add", "--name", "alpha", "--base-url", "https://alpha.example.test/v1", "--wire", "openai-completions"],
      { uwHome, vaultDir, backend, env },
    );
    await runCli(
      ["provider", "add", "--name", "beta", "--base-url", "https://beta.example.test/v1", "--wire", "openai-completions"],
      { uwHome, vaultDir, backend, env },
    );
    await runCli(
      ["key", "add", "--provider", "alpha", "--id", "personal.alpha.free", "--tier", "free", "--secret-env", "KEY_ALPHA"],
      { uwHome, vaultDir, backend, env },
    );
    await runCli(
      ["key", "add", "--provider", "beta", "--id", "personal.beta.paid", "--tier", "paid", "--secret-env", "KEY_BETA"],
      { uwHome, vaultDir, backend, env },
    );

    // Seed discovered.json with both providers so we can prove exclusion preserves cached models
    const paths = uwPaths(uwHome);
    fs.mkdirSync(paths.stateDir, { recursive: true });
    fs.writeFileSync(
      paths.discoveredFile,
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: "2026-12-01T00:00:00.000Z",
        providers: {
          alpha: { provider: "alpha", outcome: "ok", models: [{ id: "alpha-1" }] },
          beta: { provider: "beta", outcome: "ok", models: [{ id: "beta-1" }] },
        },
      }),
    );

    // Initially all keys are Enabled
    const keys0 = await runCli(["schedule", "keys", "--json"], { uwHome, vaultDir, backend, env });
    assert.equal(keys0.exitCode, 0);
    assert.equal(keys0.data.enabledCount, 2);
    assert.equal(keys0.data.disabledCount, 0);

    // Remove beta by provider name -> resolves to personal.beta.paid
    const rm1 = await runCli(["schedule", "remove", "beta", "--json"], { uwHome, vaultDir, backend, env });
    assert.equal(rm1.exitCode, 0);
    assert.deepEqual(rm1.data.excludedKeys, ["personal.beta.paid"]);

    // Unknown key fails cleanly
    const bad = await runCli(["schedule", "remove", "does-not-exist", "--json"], { uwHome, vaultDir, backend, env });
    assert.equal(bad.exitCode, 1);

    // Keys list reflects Enabled / Disabled
    const keys1 = await runCli(["schedule", "keys", "--json"], { uwHome, vaultDir, backend, env });
    assert.equal(keys1.data.enabledCount, 1);
    assert.equal(keys1.data.disabledCount, 1);
    assert.equal(keys1.data.keys.find((k) => k.id === "personal.alpha.free").weeklyRefresh, true);
    assert.equal(keys1.data.keys.find((k) => k.id === "personal.beta.paid").weeklyRefresh, false);
    assert.ok(keys1.text.includes("Enabled"));
    assert.ok(keys1.text.includes("Disabled"));

    // Run `uw refresh` (discover + sync; skip catalog/bench/fidelity) with a spy fetchImpl
    const fetchedUrls = [];
    const fetchImpl = async (url) => {
      fetchedUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => JSON.stringify({ data: [{ id: "alpha-1" }, { id: "alpha-2" }] }),
      };
    };
    const ref = await runCli(
      ["refresh", "--skip-catalog", "--skip-bench", "--skip-fidelity", "--json"],
      { uwHome, vaultDir, backend, env, fetchImpl },
    );
    assert.equal(ref.exitCode, 0);
    assert.deepEqual(ref.data.excludedKeys, ["personal.beta.paid"]);
    assert.ok(fetchedUrls.some((u) => u.includes("alpha.example.test")), "alpha should be discovered");
    assert.ok(!fetchedUrls.some((u) => u.includes("beta.example.test")), "excluded beta must not be hit");

    // Excluded beta keeps its previously discovered model and is marked weeklyRefresh: false in catalog-export.json
    const exp = JSON.parse(fs.readFileSync(path.join(paths.stateDir, "catalog-export.json"), "utf8"));
    const alphaRecs = exp.records.filter((r) => r.provider === "alpha");
    const betaRecs = exp.records.filter((r) => r.provider === "beta");
    assert.equal(alphaRecs.length, 2);
    assert.equal(alphaRecs[0].weeklyRefresh, true);
    assert.equal(betaRecs.length, 1, "excluded provider preserves cached discovered models");
    assert.equal(betaRecs[0].weeklyRefresh, false);

    // Add beta back by key id -> excludedKeys becomes empty
    const add1 = await runCli(["schedule", "add", "personal.beta.paid", "--json"], { uwHome, vaultDir, backend, env });
    assert.equal(add1.exitCode, 0);
    assert.deepEqual(add1.data.excludedKeys, []);

    // Tier removal + --all re-add
    const rmTier = await runCli(["schedule", "remove", "--tier", "paid", "--json"], { uwHome, vaultDir, backend, env });
    assert.equal(rmTier.exitCode, 0);
    assert.deepEqual(rmTier.data.excludedKeys, ["personal.beta.paid"]);
    const addAll = await runCli(["schedule", "add", "--all", "--json"], { uwHome, vaultDir, backend, env });
    assert.equal(addAll.exitCode, 0);
    assert.deepEqual(addAll.data.excludedKeys, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
