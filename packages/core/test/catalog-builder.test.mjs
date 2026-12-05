import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CATALOG_SCHEMA_VERSION,
  normalizeModelsDev,
  normalizeLiteLlm,
  normalizeOpenRouter,
  buildPublicCatalog,
  saveCatalog,
  loadCatalog,
  refreshCatalog,
} from "../src/catalog/index.mjs";

const MODELS_DEV_FIXTURE = {
  openai: {
    id: "openai",
    name: "OpenAI",
    models: {
      "gpt-4o-mini": {
        id: "gpt-4o-mini",
        name: "GPT-4o mini",
        reasoning: false,
        tool_call: true,
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 128000, output: 16384 },
        cost: { input: 0.15, output: 0.6 },
      },
    },
  },
};

const LITELLM_FIXTURE = {
  "gpt-4o-mini": {
    litellm_provider: "openai",
    mode: "chat",
    max_input_tokens: 128000,
    max_output_tokens: 16384,
    input_cost_per_token: 0.00000015,
    output_cost_per_token: 0.0000006,
    supports_function_calling: true,
    supports_vision: true,
  },
  "deepseek/deepseek-reasoner": {
    litellm_provider: "deepseek",
    mode: "chat",
    max_input_tokens: 64000,
    max_output_tokens: 8192,
    input_cost_per_token: 0.00000055,
    output_cost_per_token: 0.00000219,
    supports_reasoning: true,
    supports_function_calling: true,
  },
};

const OPENROUTER_FIXTURE = {
  data: [
    {
      id: "openai/gpt-4o-mini",
      name: "OpenAI: GPT-4o-mini",
      context_length: 128000,
      top_provider: { context_length: 128000, max_completion_tokens: 16384 },
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
      supported_parameters: ["tools", "temperature"],
      pricing: { prompt: "0.00000015", completion: "0.0000006" },
    },
  ],
};

function okJson(payload) {
  return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
}

test("normalizers parse models.dev, litellm, and openrouter into intermediate records", () => {
  const a = normalizeModelsDev(MODELS_DEV_FIXTURE);
  const b = normalizeLiteLlm(LITELLM_FIXTURE);
  const c = normalizeOpenRouter(OPENROUTER_FIXTURE);

  assert.equal(a.length, 1);
  assert.equal(a[0].provider, "openai");
  assert.equal(a[0].model, "gpt-4o-mini");
  assert.equal(a[0].limits.contextTokens, 128000);
  assert.equal(a[0].capabilities.toolCalling, true);

  assert.equal(b.length, 2);
  assert.ok(
    b.some(
      (m) =>
        m.provider === "deepseek" &&
        m.model === "deepseek-reasoner" &&
        m.capabilities.reasoning === true,
    ),
  );

  assert.equal(c.length, 1);
  assert.equal(c[0].provider, "openai");
  assert.equal(c[0].model, "gpt-4o-mini");
});

test("buildPublicCatalog merges 3 feeds and degrades gracefully when 1 feed fails", async () => {
  const fakeFetch = async (url) => {
    if (url.includes("models.dev")) return okJson(MODELS_DEV_FIXTURE);
    if (url.includes("litellm")) return { ok: false, status: 503, text: async () => "down" };
    if (url.includes("openrouter")) return okJson(OPENROUTER_FIXTURE);
    throw new Error(`unexpected ${url}`);
  };

  const doc = await buildPublicCatalog({ fetchImpl: fakeFetch });
  assert.equal(doc.schemaVersion, CATALOG_SCHEMA_VERSION);
  assert.equal(doc.models.length, 1);
  assert.equal(doc.models[0].id, "openai/gpt-4o-mini");
  assert.ok(doc.sources.some((s) => s.id === "litellm" && s.status === "error"));
  assert.ok(doc.sources.some((s) => s.id === "models.dev" && s.status === "ok"));
});

test("saveCatalog, loadCatalog, and refreshCatalog preserve existing valid cache if all feeds fail", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-cat-"));
  try {
    const dest = path.join(tmp, "models.json");
    const goodFetch = async (url) => {
      if (url.includes("models.dev")) return okJson(MODELS_DEV_FIXTURE);
      if (url.includes("litellm")) return okJson(LITELLM_FIXTURE);
      return okJson(OPENROUTER_FIXTURE);
    };
    const first = await refreshCatalog({ destFile: dest, fetchImpl: goodFetch });
    assert.equal(first.ok, true);
    assert.ok(first.modelCount >= 2);

    const loaded = loadCatalog(dest);
    assert.ok(loaded.byProvider.has("openai"));

    // All sources failing preserves existing cache
    const failingFetch = async () => ({ ok: false, status: 500, text: async () => "boom" });
    const second = await refreshCatalog({ destFile: dest, fetchImpl: failingFetch });
    assert.equal(second.ok, false);
    assert.equal(second.keptExisting, true);
    assert.ok(loadCatalog(dest).models.length >= 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
