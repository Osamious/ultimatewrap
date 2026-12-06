import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { INVENTORY_SCHEMA, buildInventory, saveInventory, loadInventory } from "../src/inventory/index.mjs";
import { emptyBenchStore, setBenchRecord } from "../src/bench/index.mjs";
import { emptyHealthStore, recordOutcomes } from "../src/health/index.mjs";

test("buildInventory joins vault keys, catalog, discovered models, bench, fidelity, and health without harness RPCs", () => {
  const now = () => new Date("2026-12-05T12:00:00.000Z");
  const benchStore = emptyBenchStore();
  setBenchRecord(benchStore, "openai/gpt-4o-mini", {
    status: "ok",
    transport: "direct",
    at: now().toISOString(),
    ttftMs: 210,
  });

  const healthStore = emptyHealthStore();
  recordOutcomes([{ provider: "openai", source: "dsh", ok: true }], { store: healthStore, persist: false, now });

  const doc = buildInventory({
    providers: {
      openai: {
        baseUrl: "https://api.openai.com/v1",
        wire: "openai-completions",
        extraHeaders: { "X-Client": "uw" },
      },
    },
    chosenKeys: {
      openai: { id: "openai.paid", provider: "openai", tier: "paid" },
    },
    catalog: {
      schemaVersion: 2,
      models: [
        {
          id: "openai/gpt-4o-mini",
          provider: "openai",
          model: "gpt-4o-mini",
          displayName: "GPT-4o mini",
          sources: ["models.dev"],
          limits: { contextTokens: 128000, maxOutputTokens: 16384 },
          capabilities: { reasoning: false, toolCalling: true, vision: true, inputModalities: ["text", "image"], outputModalities: ["text"] },
          pricing: { offers: [{ provider: "openai", inputPerMillion: 0.15, outputPerMillion: 0.6 }] },
        },
      ],
    },
    discovered: {
      schemaVersion: 1,
      providers: {
        openai: {
          outcome: "ok",
          models: [{ id: "gpt-4o-mini", contextWindow: 128000 }],
        },
      },
    },
    benchStore,
    fidelityStore: {
      models: {
        "openai/gpt-4o-mini": { tier: "v", transport: "direct", at: now().toISOString() },
      },
    },
    healthStore,
    now,
  });

  assert.equal(doc.schemaVersion, INVENTORY_SCHEMA);
  assert.equal(doc.summary.providerCount, 1);
  assert.equal(doc.summary.modelCount, 1);

  const row = doc.models[0];
  assert.equal(row.provider, "openai");
  assert.equal(row.model, "gpt-4o-mini");
  assert.equal(row.credentialTarget, "LLMKEY:openai.paid");
  assert.equal(row.contextWindow, 128000);
  assert.equal(row.limitsSource, "both");
  assert.equal(row.capabilities.toolCalling, true);
  assert.equal(row.pricing.badge, "PAID");
  assert.equal(row.pricing.inputPerMillion, 0.15);
  assert.equal(row.bench.primary.status, "ok");
  assert.equal(row.fidelity.tier, "v");
  assert.equal(row.health.providerStatus, "ok");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-inv-"));
  try {
    const file = path.join(tmp, "inventory.json");
    saveInventory(doc, file);
    const reloaded = loadInventory(file);
    assert.equal(reloaded.models[0].model, "gpt-4o-mini");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildInventory never stamps keyTier=free as per-model FREE, never leaks cross-provider prices, and leaves uncontrasted 0/0 blank", () => {
  const doc = buildInventory({
    providers: {
      openrouter: { baseUrl: "https://openrouter.ai/api/v1", wire: "openai-completions" },
      infron: { baseUrl: "https://api.infron.test/v1", wire: "openai-completions" },
      google: { baseUrl: "https://generativelanguage.googleapis.com/v1beta", wire: "google-generative-ai" },
    },
    chosenKeys: {
      openrouter: { id: "personal.openrouter.free", provider: "openrouter", tier: "free" },
      infron: { id: "personal.infron.free", provider: "infron", tier: "free" },
      google: { id: "personal.google.paid", provider: "google", tier: "paid" },
    },
    catalog: {
      schemaVersion: 2,
      models: [
        {
          id: "openrouter/openai/gpt-4o",
          provider: "openrouter",
          model: "openai/gpt-4o",
          capabilities: { outputModalities: ["text"] },
          pricing: { offers: [{ provider: "openrouter", inputPerMillion: 2.5, outputPerMillion: 10 }] },
        },
        {
          id: "openrouter/deepseek/r1",
          provider: "openrouter",
          model: "deepseek/r1",
          capabilities: { outputModalities: ["text"] },
          pricing: { offers: [{ provider: "openrouter", inputPerMillion: 0, outputPerMillion: 0 }] },
        },
        {
          id: "google/gemini-exp",
          provider: "google",
          model: "gemini-exp",
          capabilities: { outputModalities: ["text"] },
          pricing: { offers: [{ provider: "google", inputPerMillion: 0, outputPerMillion: 0 }] },
        },
      ],
    },
    discovered: {
      schemaVersion: 1,
      providers: {
        openrouter: {
          outcome: "ok",
          models: [
            { id: "openai/gpt-4o" },
            { id: "deepseek/r1:free" },
            { id: "mystery-unpriced" },
          ],
        },
        infron: {
          outcome: "ok",
          models: [{ id: "openai/gpt-4o" }],
        },
        google: {
          outcome: "ok",
          models: [{ id: "gemini-exp" }],
        },
      },
    },
  });

  const byKey = new Map(doc.models.map((m) => [`${m.provider}/${m.model}`, m]));

  // Paid model on a free-tier key stays PAID and free=false
  const orPaid = byKey.get("openrouter/openai/gpt-4o");
  assert.equal(orPaid.keyTier, "free");
  assert.equal(orPaid.pricing.free, false);
  assert.equal(orPaid.pricing.badge, "PAID");
  assert.equal(orPaid.pricing.inputPerMillion, 2.5);

  // :free-suffixed model on a free-tier key is FREE? and free=true
  const orFree = byKey.get("openrouter/deepseek/r1:free");
  assert.equal(orFree.pricing.free, true);
  assert.equal(orFree.pricing.badge, "FREE?");

  // Unpriced model on a free-tier key has null badge and free=false (not stamped FREE)
  const orUnknown = byKey.get("openrouter/mystery-unpriced");
  assert.equal(orUnknown.pricing.free, false);
  assert.equal(orUnknown.pricing.badge, null);
  assert.equal(orUnknown.pricing.inputPerMillion, null);

  // Unrelated provider does NOT inherit openrouter's single catalog offer
  const infronGpt = byKey.get("infron/openai/gpt-4o");
  assert.equal(infronGpt.pricing.free, false);
  assert.equal(infronGpt.pricing.badge, null);
  assert.equal(infronGpt.pricing.inputPerMillion, null);

  // Uncontrasted 0/0 on a paid provider stays blank (never stamped PAID)
  const googleExp = byKey.get("google/gemini-exp");
  assert.equal(googleExp.pricing.free, false);
  assert.equal(googleExp.pricing.badge, null);
  assert.equal(googleExp.pricing.inputPerMillion, 0);
  assert.equal(googleExp.pricing.outputPerMillion, 0);
});
