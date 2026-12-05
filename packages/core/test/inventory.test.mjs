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
