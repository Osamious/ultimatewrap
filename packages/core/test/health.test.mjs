import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyOutcome,
  loadHealthStore,
  recordOutcomes,
  isProviderCoolingDown,
  isModelCoolingDown,
  summarizeProviderHealth,
  summarizeModelHealth,
  buildLiveModelStatusIndex,
} from "../src/health/index.mjs";

test("classifyOutcome categorizes HTTP statuses and error text accurately", () => {
  assert.equal(classifyOutcome({ ok: true }), "ok");
  assert.equal(classifyOutcome({ ok: false, httpStatus: 429 }), "rate");
  assert.equal(classifyOutcome({ ok: false, httpStatus: 401 }), "auth");
  assert.equal(classifyOutcome({ ok: false, httpStatus: 402 }), "pay");
  assert.equal(classifyOutcome({ ok: false, timeout: true }), "timeout");
});

test("recordOutcomes merges multi-source outcomes, computes cooldowns, and recovers on ok", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-health-"));
  try {
    const file = path.join(tmp, "provider-health.json");
    const t0 = new Date("2026-12-05T12:00:00.000Z");

    recordOutcomes(
      [
        { provider: "groq", model: "llama-3.3-70b", source: "dsh", ok: false, httpStatus: 429 },
        { provider: "groq", model: "llama-3.3-70b", source: "bench", ok: false, httpStatus: 429 },
        { provider: "openai", model: "missing-m", source: "bench", ok: false, httpStatus: 404 },
      ],
      { filePath: file, now: () => t0 },
    );

    const store = loadHealthStore(file);
    const cd = isProviderCoolingDown(store, "groq", { nowMs: t0.getTime() + 10_000 });
    assert.equal(cd.coolingDown, true);
    assert.equal(cd.reason, "rate");

    const summary = summarizeProviderHealth(store, "groq", { nowMs: t0.getTime() + 10_000 });
    assert.equal(summary.providerStatus, "rate");
    assert.equal(summary.consecutiveFailures, 2);
    assert.deepEqual(summary.sources, ["bench", "dsh"]);

    // Model-level 404 does NOT mark the entire provider unhealthy
    assert.equal(summarizeProviderHealth(store, "openai", { nowMs: t0.getTime() + 10_000 }).providerStatus, "ok");

    // Subsequent success from another adapter clears cooldown
    const t1 = new Date(t0.getTime() + 20_000);
    recordOutcomes([{ provider: "groq", model: "llama-3.3-70b", source: "ccr", ok: true }], {
      filePath: file,
      now: () => t1,
    });
    const recovered = summarizeProviderHealth(loadHealthStore(file), "groq", { nowMs: t1.getTime() + 1000 });
    assert.equal(recovered.providerStatus, "ok");
    assert.equal(recovered.consecutiveFailures, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("summarizeModelHealth and buildLiveModelStatusIndex unify per-model status & latency across harnesses", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-model-health-"));
  try {
    const file = path.join(tmp, "provider-health.json");
    const t0 = new Date("2026-12-05T12:00:00.000Z");

    recordOutcomes(
      [
        {
          provider: "groq",
          model: "llama-3.3-70b",
          source: "dsh",
          ok: true,
          metrics: { ttftMs: 180, durationMs: 600, outputTokens: 60, tokPerSec: 100 },
        },
        {
          provider: "openai",
          model: "gpt-retired",
          source: "ccr",
          ok: false,
          httpStatus: 404,
          message: "model not found",
        },
      ],
      { filePath: file, now: () => t0 },
    );

    const t1 = new Date(t0.getTime() + 5_000);
    recordOutcomes(
      [
        {
          provider: "groq",
          model: "llama-3.3-70b",
          source: "ccr",
          ok: false,
          httpStatus: 429,
          message: "rate limited",
          atMs: t1.getTime(),
        },
      ],
      { filePath: file, now: () => t1 },
    );

    const store = loadHealthStore(file);
    const groqLive = summarizeModelHealth(store, "groq", "llama-3.3-70b", {
      nowMs: t1.getTime() + 2_000,
    });
    assert.equal(groqLive.status, "rate");
    assert.equal(groqLive.lastSource, "ccr");
    assert.deepEqual(groqLive.sources, ["ccr", "dsh"]);
    assert.equal(groqLive.lastOkAt, t0.toISOString());
    assert.equal(groqLive.ttftMs, 180);
    assert.equal(groqLive.tokPerSec, 100);
    assert.equal(groqLive.bySource.dsh.lastKind, "ok");
    assert.equal(groqLive.bySource.ccr.lastKind, "rate");

    const goneCd = isModelCoolingDown(store, "openai", "gpt-retired", { nowMs: t1.getTime() + 2_000 });
    assert.equal(goneCd.coolingDown, true);
    assert.equal(goneCd.reason, "gone");

    const index = buildLiveModelStatusIndex(store, { nowMs: t1.getTime() + 2_000 });
    assert.equal(index["groq/llama-3.3-70b"].status, "rate");
    assert.equal(index["openai/gpt-retired"].status, "gone");
    assert.equal(summarizeModelHealth(store, "groq", "unobserved").status, "unknown");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
