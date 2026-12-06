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
  modalityFromId,
  modalityFromMessage,
  resolveOutputModality,
} from "../src/catalog/index.mjs";

test("resolveOutputModality uses bench, catalog, refusal message, and id evidence without false positives", () => {
  // Id hints: positives and boundary-guarded negatives
  assert.equal(modalityFromId("whisper-large-v3-turbo"), "stt");
  assert.equal(modalityFromId("openai/gpt-4o-mini-tts"), "audio");
  assert.equal(modalityFromId("gpt-image-2"), "image");
  assert.equal(modalityFromId("google/veo-3"), "video");
  assert.equal(modalityFromId("embed-english-light-v3.0-image"), "embed");
  assert.equal(modalityFromId("rerank-v5.0-pro"), "rank");
  assert.equal(modalityFromId("thinkingmachines/inkling-2-small"), null);
  assert.equal(modalityFromId("stepaudio-2.5-chat"), null);
  assert.equal(modalityFromId("gemma-4-26b-a4b-it-musica:free"), null);
  assert.equal(modalityFromId("openai/gpt-oss-safeguard-20b"), null);
  assert.equal(modalityFromId("deepseek-v4"), null);

  // Refusal messages
  assert.equal(modalityFromMessage("This model does not serve chat. POST /v1/audio/speech on this host"), "audio");
  assert.equal(modalityFromMessage("Model 'x' is an image generation model and does not support /v1/chat/completions"), "image");
  assert.equal(modalityFromMessage("This model does not serve chat. POST /v1/audio/transcriptions"), "stt");

  // 1. bench ok => chat, even with no catalog entry
  assert.deepEqual(resolveOutputModality({ id: "mystery-model", catalogMatched: false, benchStatus: "ok" }), { v: "chat", src: "bench-ok" });
  // 2. nontext refusal names the kind
  assert.deepEqual(
    resolveOutputModality({ id: "kira-3", catalogMatched: false, benchStatus: "nontext", benchMessage: "is an image generation model. Use POST /v1/images/generations" }),
    { v: "image", src: "bench-msg" },
  );
  // nontext without a named kind => other
  assert.deepEqual(resolveOutputModality({ id: "grok-multi-agent", catalogMatched: false, benchStatus: "nontext", benchMessage: "requests are not allowed on chat completions" }), { v: "other", src: "bench-msg" });
  // a nontext refusal is never chat, even when the catalog says text
  assert.deepEqual(
    resolveOutputModality({ id: "grok-4-multi-agent", entry: { capabilities: { outputModalities: ["text"] } }, benchStatus: "nontext", benchMessage: "Multi Agent requests are not allowed on chat completions" }),
    { v: "other", src: "bench-msg" },
  );
  // 3. catalog default ["text"] (no match) is NOT evidence; unknown stays null
  assert.equal(resolveOutputModality({ id: "mystery-model", entry: { capabilities: { outputModalities: ["text"] } }, catalogMatched: false, benchStatus: "pay" }), null);
  // matched catalog text => chat; mixed [embedding,text] with embed id => embed
  assert.deepEqual(resolveOutputModality({ id: "gpt-4o", entry: { capabilities: { outputModalities: ["text"] } }, benchStatus: "pay" }), { v: "chat", src: "output" });
  assert.deepEqual(resolveOutputModality({ id: "text-embedding-3-large", entry: { capabilities: { outputModalities: ["embedding", "text"] } }, benchStatus: "pay" }), { v: "embed", src: "id" });
  assert.deepEqual(resolveOutputModality({ id: "gemini-3-pro-image", entry: { capabilities: { outputModalities: ["image", "text"] } }, benchStatus: "pay" }), { v: "image", src: "id" });
  assert.deepEqual(resolveOutputModality({ id: "deep-research-preview", entry: { capabilities: { outputModalities: ["image", "text"] } } }), { v: "chat", src: "output" });
  // catalog mode wins over the text list (audio_transcription lists text output)
  assert.deepEqual(resolveOutputModality({ id: "x", entry: { mode: "audio_transcription", capabilities: { outputModalities: ["text"] } } }), { v: "stt", src: "mode" });
  // 4. id hint for an unmatched, unprobed model
  assert.deepEqual(resolveOutputModality({ id: "tts-1-hd", catalogMatched: false, benchStatus: "pay" }), { v: "audio", src: "id" });
});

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
