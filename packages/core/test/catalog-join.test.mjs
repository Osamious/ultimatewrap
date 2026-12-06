import test from "node:test";
import assert from "node:assert/strict";
import {
  buildJoinIndex,
  joinCatalogEntry,
  priceOf,
  inferPricingTier,
  isFreeSuffixed,
  isTextOutput,
  badgeOf,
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

test("badgeOf, isFreeSuffixed, and isTextOutput enforce G1/G2 guards and never invent FREE badges", () => {
  const idx = buildJoinIndex(SAMPLE_CATALOG);
  const contrasted = joinCatalogEntry(idx, "openai", "gpt-4o-mini");
  const uncontrastedZero = joinCatalogEntry(idx, "openrouter", "meta-llama/llama-3.3-70b-instruct");

  // Suffix matching (end-anchored, strips [1m])
  assert.equal(isFreeSuffixed("deepseek/r1:free"), true);
  assert.equal(isFreeSuffixed("exo-free[1m]"), true);
  assert.equal(isFreeSuffixed("orcarouter/free"), true);
  assert.equal(isFreeSuffixed("free"), true);
  assert.equal(isFreeSuffixed("freeway-7b"), false);
  assert.equal(isFreeSuffixed("free-voice"), false);

  // Paid offer vs contrasted 0/0 offer with cadence variants
  assert.equal(badgeOf(contrasted, { providerName: "openai", id: "gpt-4o-mini" }), "PAID");
  assert.equal(badgeOf(contrasted, { providerName: "openrouter", id: "gpt-4o-mini" }), "FREE?");
  assert.equal(
    badgeOf(contrasted, { providerName: "openrouter", id: "gpt-4o-mini", cadence: "recurring" }),
    "FREE",
  );
  assert.equal(
    badgeOf(contrasted, { providerName: "openrouter", id: "gpt-4o-mini", cadence: "one-time" }),
    "",
  );

  // Guard G2: uncontrasted 0/0 stays blank unless free-suffixed
  assert.equal(badgeOf(uncontrastedZero, { providerName: "openrouter", id: "meta-llama/llama-3.3-70b-instruct" }), "");
  assert.equal(
    badgeOf(uncontrastedZero, { providerName: "openrouter", id: "meta-llama/llama-3.3-70b-instruct:free" }),
    "FREE?",
  );

  // Guard G1: non-text output modality is never token-free
  const audioEntry = {
    capabilities: { outputModalities: ["audio"] },
    pricing: {
      offers: [
        { provider: "openai", inputPerMillion: 1, outputPerMillion: 2 },
        { provider: "openrouter", inputPerMillion: 0, outputPerMillion: 0 },
      ],
    },
  };
  assert.equal(isTextOutput(audioEntry), false);
  assert.equal(badgeOf(audioEntry, { providerName: "openrouter", id: "s1-free", vouched: true }), "");

  // No host price: free suffix requires vouched provenance
  assert.equal(badgeOf(null, { providerName: "acme", id: "model:free", vouched: true }), "FREE?");
  assert.equal(badgeOf(null, { providerName: "acme", id: "model:free", vouched: false }), "");
  assert.equal(badgeOf(null, { providerName: "acme", id: "model", vouched: true }), "");

  // Subscription plan coverage
  assert.equal(badgeOf(contrasted, { providerName: "openai", id: "gpt-4o-mini", planCovered: true }), "PLAN");
});
