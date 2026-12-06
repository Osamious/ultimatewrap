import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  POOL_ALIAS_RE,
  stripOneM,
  nameKey,
  vendorOf,
  refusalRemovedReason,
  nonAgentReason,
  runPolicyFunnel,
  OWNER_DEFAULTS,
  HARNESS_POLICY_DEFAULTS,
  POLICY_PRESETS,
  PolicyError,
  validateOwner,
  detectPolicyPreset,
  applyPolicyPreset,
  compilePolicy,
  saveOwnerPolicy,
  loadOwnerPolicy,
  loadHarnessPolicy,
  saveHarnessPolicy,
  resetHarnessPolicy,
  loadAllHarnessPolicies,
  writeCompiledPolicy,
  readCompiledPolicy,
  initPolicyPane,
  policyPaneKey,
  policyPaneSaved,
  paneRows,
  paneChangedFields,
  renderPolicyPane,
} from "../src/policy/index.mjs";
import { saveConfig, defaultConfig } from "../src/config/index.mjs";

test("funnel helpers normalize siblings, strip [1m], and reject refusal-removed & non-agent models", () => {
  assert.equal(stripOneM("claude-sonnet-4[1m]"), "claude-sonnet-4");
  assert.equal(nameKey("deepseek/deepseek-v3-2025-03-24:free"), "deepseek-v3");
  assert.equal(vendorOf("deepseek/deepseek-v3"), "deepseek");
  assert.equal(POOL_ALIAS_RE.test("openrouter/auto"), true);
  assert.equal(POOL_ALIAS_RE.test("copilot-fusion"), true);
  assert.equal(POOL_ALIAS_RE.test("githubcopilot/copilot-fusion"), true);
  assert.equal(refusalRemovedReason("llama-3-70b-abliterated"), "refusal-removed");
  assert.equal(refusalRemovedReason("qwen-heretic"), "refusal-removed");
  assert.equal(nonAgentReason("text-embedding-3-large"), "non-agent-model");
  assert.equal(nonAgentReason("qwen2.5-1.5b-instruct"), "non-agent-model");
  assert.equal(nonAgentReason("qwen2.5-7b-instruct"), null);
});

test("runPolicyFunnel infers sibling context (clamped to 128k), filters by mode/ctx/health, and ranks deterministically", () => {
  const inventory = [
    {
      provider: "openrouter",
      model: "deepseek/deepseek-r1:free",
      keyTier: "free",
      contextWindow: 163840,
      capabilities: { toolCalling: true, outputModalities: ["text"] },
      pricing: { free: true, inputPerMillion: 0, outputPerMillion: 0 },
      bench: { status: "ok", ttftMs: 400 },
      fidelity: { tier: "v" },
      health: { providerStatus: "ok" },
    },
    {
      provider: "chutes",
      model: "deepseek/deepseek-r1",
      keyTier: "free",
      contextWindow: null, // should infer 128k from openrouter sibling!
      capabilities: { toolCalling: true, outputModalities: ["text"] },
      pricing: { free: true, inputPerMillion: 0, outputPerMillion: 0 },
      bench: { status: "ok", ttftMs: 600 },
      fidelity: { tier: "t" },
      health: { providerStatus: "ok" },
    },
    {
      provider: "openai",
      model: "text-embedding-3-large",
      keyTier: "paid",
      contextWindow: 8192,
    },
    {
      provider: "badprov",
      model: "dead-model",
      keyTier: "free",
      contextWindow: 128000,
      bench: { status: "gone" },
    },
    {
      provider: "evil",
      model: "llama-70b-uncensored",
      keyTier: "free",
      contextWindow: 128000,
    },
  ];

  const res = runPolicyFunnel(inventory, { mode: "free", freeScope: "providers", ctx: "128k" });
  assert.equal(res.counts.nonAgent, 1);
  assert.equal(res.counts.refusalRemoved, 1);
  assert.equal(res.counts.unhealthyExcluded, 1);
  assert.equal(res.eligible.length, 2);
  // Verified tool tier (`v`) ranks above `t`
  assert.equal(res.eligible[0].selector, "openrouter/deepseek/deepseek-r1:free");
  assert.equal(res.eligible[1].selector, "chutes/deepseek/deepseek-r1");
  assert.equal(res.eligible[1].ctxInferred, 128000);
});

test("compilePolicy validates owner config, hashes output, and persists owner/compiled policy atomically", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-pol-"));
  try {
    assert.throws(() => validateOwner({ mode: "bogus" }), PolicyError);

    const owner = saveOwnerPolicy({ ...OWNER_DEFAULTS, source: "all-providers", mode: "free" }, tmp);
    assert.deepEqual(loadOwnerPolicy(tmp), owner);

    const compiled = compilePolicy({
      owner,
      inventory: [
        {
          provider: "groq",
          model: "llama-3.3-70b-versatile",
          keyTier: "free",
          contextWindow: 131072,
          capabilities: { toolCalling: true, outputModalities: ["text"] },
          pricing: { free: true, inputPerMillion: 0, outputPerMillion: 0 },
          bench: { status: "ok", ttftMs: 250 },
          fidelity: { tier: "v" },
          health: { providerStatus: "ok" },
        },
      ],
    });
    assert.equal(typeof compiled.contentHash, "string");
    assert.equal(compiled.contentHash.length, 64);
    assert.deepEqual(compiled.lists.all, ["groq/llama-3.3-70b-versatile"]);

    writeCompiledPolicy(compiled, tmp);
    const loaded = readCompiledPolicy(tmp);
    assert.equal(loaded.contentHash, compiled.contentHash);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("per-harness policies isolate dsh vs ccr, honor config.dsh.policy fallback, and support default/off mode", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-pol-harness-"));
  try {
    // Built-in defaults give dsh free-1m and ccr conservative dynamic/shadow
    const initDsh = loadHarnessPolicy("dsh", tmp);
    assert.equal(initDsh.mode, HARNESS_POLICY_DEFAULTS.dsh.mode);
    assert.equal(initDsh.ctx, "prefer-1m");
    assert.equal(detectPolicyPreset(initDsh), "free-1m");

    // config.json dsh.policy acts as fallback when policy-owner.json has no harnesses.dsh
    saveConfig(
      {
        ...defaultConfig(),
        dsh: { profileDirs: [], policy: { mode: "dynamic", source: "all-providers", ctx: "256k" } },
      },
      tmp,
    );
    const fromCfg = loadHarnessPolicy("dsh", tmp);
    assert.equal(fromCfg.mode, "dynamic");
    assert.equal(fromCfg.ctx, "256k");

    // Explicit saveHarnessPolicy overrides config.dsh.policy and leaves ccr untouched
    const savedDsh = saveHarnessPolicy("dsh", applyPolicyPreset(fromCfg, "best"), tmp);
    assert.equal(savedDsh.mode, "dynamic");
    assert.equal(savedDsh.ctx, "prefer-256k");
    assert.equal(loadHarnessPolicy("dsh", tmp).ctx, "prefer-256k");

    const savedCcr = saveHarnessPolicy("ccr", applyPolicyPreset(OWNER_DEFAULTS, "off"), tmp);
    assert.equal(savedCcr.mode, "default");
    assert.equal(loadHarnessPolicy("ccr", tmp).mode, "default");
    assert.equal(loadHarnessPolicy("dsh", tmp).mode, "dynamic");

    // Saving top-level owner policy preserves per-harness overrides
    saveOwnerPolicy({ ...OWNER_DEFAULTS, mode: "inherit" }, tmp);
    assert.equal(loadHarnessPolicy("dsh", tmp).ctx, "prefer-256k");
    assert.equal(loadHarnessPolicy("ccr", tmp).mode, "default");

    // Per-harness compiled policy writes to state/policy-dsh.json cleanly
    const offCompiled = compilePolicy({ owner: savedCcr, inventory: [] });
    assert.equal(offCompiled.counts.eligible, 0);
    const dshCompFile = writeCompiledPolicy(offCompiled, tmp, { harness: "dsh" });
    assert.ok(dshCompFile.endsWith("policy-dsh.json"));
    assert.equal(readCompiledPolicy(tmp, { harness: "dsh" }).contentHash, offCompiled.contentHash);

    // Resetting dsh removes harnesses.dsh override
    const allBefore = loadAllHarnessPolicies(tmp);
    assert.equal(allBefore.explicit.dsh, true);
    resetHarnessPolicy("dsh", tmp);
    assert.equal(loadHarnessPolicy("dsh", tmp).ctx, "256k"); // falls back to config.dsh.policy
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("redesigned Policy Pane supports harness tabs, presets, advanced toggle, live impact, and 1-step save", () => {
  const inventory = [
    {
      provider: "openrouter",
      model: "deepseek/deepseek-r1:free",
      keyTier: "free",
      contextWindow: 1_000_000,
      capabilities: { toolCalling: true, outputModalities: ["text"] },
      pricing: { free: true, inputPerMillion: 0, outputPerMillion: 0 },
      bench: { status: "ok", ttftMs: 250 },
      fidelity: { tier: "v" },
      health: { providerStatus: "ok" },
    },
    {
      provider: "anthropic",
      model: "claude-sonnet-4",
      keyTier: "paid",
      contextWindow: 200_000,
      capabilities: { toolCalling: true, outputModalities: ["text"] },
      pricing: { free: false, inputPerMillion: 3, outputPerMillion: 15 },
      bench: { status: "ok", ttftMs: 180 },
      fidelity: { tier: "v" },
      health: { providerStatus: "ok" },
    },
  ];

  let state = initPolicyPane({
    policies: {
      dsh: HARNESS_POLICY_DEFAULTS.dsh,
      ccr: { ...OWNER_DEFAULTS, mode: "default" },
    },
    explicit: { dsh: true, ccr: true },
    activeHarness: "dsh",
    inventory,
  });

  // Initial DSH impact: 1 free model (openrouter/deepseek-r1:free), top pick populated
  assert.equal(state.activeHarness, "dsh");
  assert.equal(state.impactByHarness.dsh.eligible, 1);
  assert.equal(state.impactByHarness.dsh.topModels[0], "openrouter/deepseek/deepseek-r1:free");

  // Render fixed width & check tabs, preset bar, and other-harness summary
  const rendered = renderPolicyPane(state, { width: 88, ascii: true });
  assert.ok(rendered.every((l) => l.length === 88));
  const joined = rendered.join("\n");
  assert.ok(joined.includes("DeepSeek Harness"));
  assert.ok(joined.includes("Claude Code (CCR)"));
  assert.ok(joined.includes("Quick Setup"));
  assert.ok(joined.includes("Top pick: openrouter/deepseek/deepseek-r1:free"));
  assert.ok(joined.includes("Other: Claude Code (CCR): Off (Default)"));

  // Switch to Best Available preset via right arrow on preset row (free-1m -> free -> free-strict -> best)
  for (let i = 0; i < 3; i += 1) {
    state = policyPaneKey(state, "\x1b[C").state;
  }
  assert.equal(detectPolicyPreset(state.draftByHarness.dsh), "best");
  assert.equal(state.impactByHarness.dsh.eligible, 2);
  assert.deepEqual(paneChangedFields(state, "dsh"), ["mode", "ctx"]);

  // Esc while dirty warns first instead of immediately discarding
  let r = policyPaneKey(state, "\x1b");
  assert.equal(r.action, null);
  assert.equal(r.state.confirmDiscard, true);
  state = r.state;

  // Toggle Advanced (`a`) reveals hidden enforcement/unverified/minSet rows on DSH
  assert.equal(paneRows(state).includes("unverified"), false);
  state = policyPaneKey(state, "a").state;
  assert.equal(paneRows(state).includes("unverified"), true);
  assert.equal(paneRows(state).includes("enforce"), true);

  // Switch to CCR tab (`2`): CCR is Off, so Providers/Context are hidden cleanly
  state = policyPaneKey(state, "2").state;
  assert.equal(state.activeHarness, "ccr");
  assert.deepEqual(paneRows(state), ["preset", "mode"]);

  // Switch back to DSH (`1`), press `s` -> confirm screen -> `y` emits save action
  state = policyPaneKey(state, "1").state;
  state = policyPaneKey(state, "s").state;
  assert.equal(state.screen, "confirm");
  const confirmLines = renderPolicyPane(state, { width: 88, ascii: true }).join("\n");
  assert.ok(confirmLines.includes("Review Changes"));
  assert.ok(confirmLines.includes("Free only -> Best available"));

  const savedStep = policyPaneKey(state, "y");
  assert.equal(savedStep.action?.type, "save");
  assert.equal(savedStep.action?.harness, "dsh");
  assert.equal(savedStep.action?.policy.mode, "dynamic");

  // Apply saved result -> clears dirty state and returns cleanly to edit view
  state = policyPaneSaved(savedStep.state, {
    ok: true,
    harness: "dsh",
    policy: savedStep.action.policy,
    message: "Saved DSH policy",
  });
  assert.equal(state.screen, "edit");
  assert.deepEqual(paneChangedFields(state, "dsh"), []);
  assert.equal(POLICY_PRESETS.length >= 6, true);
});
