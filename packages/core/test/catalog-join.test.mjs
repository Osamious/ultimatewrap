import test from "node:test";
import assert from "node:assert/strict";
import {
  buildJoinIndex,
  joinCatalogEntry,
  priceOf,
  inferPricingTier,
  resolvedContextTokens,
  admitRemoteModels,
  outputModalityOf,
  isTier,
  isExcludedTier,
} from "../src/catalog/index.mjs";

const SAMPLE_CATALOG = {
  schemaVersion: 2,
  models: [
    {
      id: "openai/gpt-4o-mini",
      provider: "openai",
      model: "gpt-4o-mini",
      aliases: ["gpt-4o-mini"],
      limits: { contextTokens: 128000, maxOutputTokens: 16384 },
      capabilities: { outputModalities: ["text"], inputModalities: ["text", "image"] },
      pricing: {
        offers: [
          { provider: "openai", inputPerMillion: 0.15, outputPerMillion: 0.6 },
          { provider: "openrouter", inputPerMillion: 0, outputPerMillion: 0 },
        ],
      },
    },
    {
      id: "openrouter/meta-llama/llama-3.3-70b-instruct",
      provider: "openrouter",
      model: "meta-llama/llama-3.3-70b-instruct",
      limits: { contextTokens: 131072, aggregateClaim: true },
      pricing: { offers: [{ provider: "openrouter", inputPerMillion: 0, outputPerMillion: 0 }] },
    },
  ],
};

test("joinCatalogEntry matches exact and normalized IDs without bare cross-provider false positives", () => {
  const idx = buildJoinIndex(SAMPLE_CATALOG);
  const direct = joinCatalogEntry(idx, "openai", "gpt-4o-mini");
  assert.equal(direct?.id, "openai/gpt-4o-mini");

  const withPrefix = joinCatalogEntry(idx, "openai", "models/gpt-4o-mini:free");
  assert.equal(withPrefix?.id, "openai/gpt-4o-mini");

  // Unqualified bare id under a different provider must not match openai's entry
  assert.equal(joinCatalogEntry(idx, "unknownprov", "gpt-4o-mini"), null);
});

test("priceOf, inferPricingTier, and resolvedContextTokens handle free contrast and openrouter aggregate claims", () => {
  const idx = buildJoinIndex(SAMPLE_CATALOG);
  const entry = joinCatalogEntry(idx, "openai", "gpt-4o-mini");
  assert.deepEqual(priceOf(entry, "openai"), { in: 0.15, out: 0.6 });
  assert.equal(inferPricingTier(entry, "openai"), "paid");
  assert.equal(inferPricingTier(entry, "openrouter"), "free");

  // OpenRouter aggregate claim withholds untrusted contextTokens
  const orEntry = joinCatalogEntry(idx, "openrouter", "meta-llama/llama-3.3-70b-instruct");
  assert.equal(resolvedContextTokens("openrouter", orEntry, 131072), null);
  // Non-aggregate provider uses listing context, capped by smaller catalog context
  assert.equal(resolvedContextTokens("openai", entry, 256000), 128000);
  assert.equal(resolvedContextTokens("openai", entry, 64000), 64000);
});

test("denylist, modality, and tier helpers enforce invariants", () => {
  const res = admitRemoteModels("openai", ["gpt-4o", "bad id", "../escape", "uw/hijack", "claude-sonnet-4"], {
    warn: false,
  });
  assert.deepEqual(res.kept, ["gpt-4o", "claude-sonnet-4"]);
  assert.equal(res.rejected.length, 3);

  assert.equal(isTier("free"), true);
  assert.equal(isExcludedTier("management"), true);
  assert.equal(isExcludedTier("paid"), false);
  assert.equal(typeof outputModalityOf, "function");
});
