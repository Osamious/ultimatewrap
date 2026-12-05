// Standalone 3-feed public model catalog builder (`schemaVersion: 2`).
//
// Fetches and merges public metadata from:
//   1. models.dev (`https://models.dev/api.json`)
//   2. LiteLLM (`https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`)
//   3. OpenRouter (`https://openrouter.ai/api/v1/models`)
//
// Pure normalizers are exported individually for deterministic offline testing.
// Network fetching supports injectable `fetchImpl`, per-source timeouts, and
// graceful degradation when one or more (but not all) sources fail.

export const CATALOG_SCHEMA_VERSION = 2;
export const CATALOG_GENERATOR = "@uw/core/catalog-builder";
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

export const PUBLIC_CATALOG_SOURCES = Object.freeze([
  Object.freeze({
    id: "models.dev",
    name: "models.dev API",
    url: "https://models.dev/api.json",
  }),
  Object.freeze({
    id: "litellm",
    name: "LiteLLM model prices and context window",
    url: "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
  }),
  Object.freeze({
    id: "openrouter",
    name: "OpenRouter models API",
    url: "https://openrouter.ai/api/v1/models",
  }),
]);

const SOURCE_PRIORITY = Object.freeze({
  "models.dev": 0,
  "litellm": 1,
  "openrouter": 2,
});

const LITELLM_PROVIDER_ALIASES = Object.freeze({
  "vertex_ai-language-models": "vertex_ai",
  "vertex_ai-vision-models": "vertex_ai",
  "vertex_ai-embedding-models": "vertex_ai",
  "vertex_ai-text-models": "vertex_ai",
  "vertex_ai-chat-models": "vertex_ai",
  "vertex_ai-code-text-models": "vertex_ai",
  "vertex_ai-code-chat-models": "vertex_ai",
  "vertex_ai-anthropic_models": "vertex_ai",
  "vertex_ai-llama_models": "vertex_ai",
  "vertex_ai-mistral_models": "vertex_ai",
  "text-completion-openai": "openai",
  "text-completion-codestral": "mistral",
  "codestral": "mistral",
  "gemini": "google",
  "azure_ai": "azure",
  "azure_text": "azure",
  "bedrock_converse": "bedrock",
  "fireworks_ai": "fireworks",
  "together_ai": "together",
  "cloudflare": "cloudflare",
  "xai": "xai",
});

function roundPrice(n) {
  return Math.round(n * 1e6) / 1e6;
}

function nonNegFinite(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function nonNegInt(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function posInt(v) {
  const n = nonNegInt(v);
  return n !== null && n > 0 ? n : null;
}

function cleanSlug(s) {
  return String(s ?? "").trim().toLowerCase();
}

function normModalities(arr) {
  if (!Array.isArray(arr)) return [];
  const set = new Set();
  for (const item of arr) {
    if (typeof item !== "string") continue;
    const v = item.trim().toLowerCase();
    if (v) set.add(v);
  }
  return [...set].sort();
}

function parseModalityArrow(str) {
  if (typeof str !== "string" || !str.includes("->")) return { input: [], output: [] };
  const [lhs, rhs] = str.split("->", 2);
  const split = (part) =>
    part
      .split(/[+,/\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  return {
    input: [...new Set(split(lhs))].sort(),
    output: [...new Set(split(rhs))].sort(),
  };
}

function makeOffer(provider, inputPerMillion, outputPerMillion, source) {
  if (inputPerMillion === null || outputPerMillion === null) return null;
  const inn = roundPrice(inputPerMillion);
  const out = roundPrice(outputPerMillion);
  return {
    provider,
    inputPerMillion: inn,
    outputPerMillion: out,
    source,
    per1MTokens: { input: inn, output: out },
  };
}

/**
 * Normalize a `models.dev` API payload (`{ [provider]: { id, name, models: { [id]: ... } } }`)
 * into intermediate catalog records.
 */
export function normalizeModelsDev(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const records = [];

  for (const [providerKey, providerObj] of Object.entries(payload)) {
    if (!providerObj || typeof providerObj !== "object") continue;
    const provider = cleanSlug(providerObj.id ?? providerKey);
    if (!provider) continue;
    const modelsMap = providerObj.models;
    if (!modelsMap || typeof modelsMap !== "object") continue;

    for (const [modelKey, raw] of Object.entries(modelsMap)) {
      if (!raw || typeof raw !== "object") continue;
      const rawModelId = String(raw.id ?? modelKey).trim();
      if (!rawModelId) continue;

      let model = rawModelId;
      const aliases = new Set();
      if (rawModelId.toLowerCase().startsWith(`${provider}/`)) {
        model = rawModelId.slice(provider.length + 1);
        aliases.add(rawModelId);
      }
      if (!model) continue;

      const id = `${provider}/${model}`;
      aliases.add(id);
      if (modelKey !== model && modelKey.includes("/")) aliases.add(modelKey);

      const inputModalities = normModalities(raw.modalities?.input);
      const outputModalities = normModalities(raw.modalities?.output);
      const contextTokens = nonNegInt(raw.limit?.context ?? raw.limits?.contextTokens);
      const maxOutputTokens = posInt(raw.limit?.output ?? raw.limits?.maxOutputTokens ?? raw.limits?.outputTokens);

      const costIn = nonNegFinite(raw.cost?.input);
      const costOut = nonNegFinite(raw.cost?.output);
      const offer = makeOffer(provider, costIn, costOut, "models.dev");

      records.push({
        source: "models.dev",
        provider,
        model,
        displayName: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : model,
        providers: [provider],
        aliases: [...aliases],
        mode: null,
        limits: {
          contextTokens,
          maxOutputTokens,
        },
        capabilities: {
          reasoning: Boolean(raw.reasoning),
          toolCalling: Boolean(raw.tool_call ?? raw.toolCalling),
          vision: inputModalities.includes("image") || Boolean(raw.vision),
          audioInput: inputModalities.includes("audio"),
          imageOutput: outputModalities.includes("image"),
          inputModalities,
          outputModalities,
        },
        offers: offer ? [offer] : [],
        sourceRecord: {
          source: "models.dev",
          provider,
          model,
          ...(providerObj.name ? { providerName: String(providerObj.name) } : {}),
          ...(providerObj.api ? { providerApi: String(providerObj.api) } : {}),
        },
      });
    }
  }

  return records;
}

function normalizeLiteLlmProvider(rawProvider) {
  const p = cleanSlug(rawProvider);
  if (!p) return "";
  if (Object.hasOwn(LITELLM_PROVIDER_ALIASES, p)) return LITELLM_PROVIDER_ALIASES[p];
  if (p.startsWith("vertex_ai-")) return "vertex_ai";
  return p;
}

/**
 * Normalize a LiteLLM `model_prices_and_context_window.json` payload
 * into intermediate catalog records.
 */
export function normalizeLiteLlm(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const records = [];

  for (const [rawKey, raw] of Object.entries(payload)) {
    if (rawKey === "sample_spec" || !raw || typeof raw !== "object" || Array.isArray(raw)) {
      continue;
    }

    const key = String(rawKey).trim();
    if (!key) continue;

    const declaredProvider = normalizeLiteLlmProvider(raw.litellm_provider);
    const aliases = new Set();
    const providers = new Set();

    let provider = declaredProvider;
    let model = key;
    let offerProvider = declaredProvider;

    const slashIdx = key.indexOf("/");
    if (slashIdx > 0) {
      const head = cleanSlug(key.slice(0, slashIdx));
      const rest = key.slice(slashIdx + 1).trim();
      aliases.add(key);

      if (declaredProvider === "openrouter" || head === "openrouter") {
        // e.g. `openrouter/anthropic/claude-3.5-sonnet`
        const inner = head === "openrouter" ? rest : key;
        const innerSlash = inner.indexOf("/");
        if (innerSlash > 0) {
          provider = cleanSlug(inner.slice(0, innerSlash));
          model = inner.slice(innerSlash + 1).trim();
          aliases.add(`${provider}/${model}`);
        } else {
          provider = "openrouter";
          model = inner;
        }
        offerProvider = "openrouter";
        providers.add("openrouter");
      } else if (!provider) {
        provider = normalizeLiteLlmProvider(head);
        model = rest;
        offerProvider = provider;
      } else if (head === provider || normalizeLiteLlmProvider(head) === provider) {
        model = rest;
      } else {
        // Preserve full model path when provider is an aggregator/platform (e.g. groq/meta-llama/...)
        model = rest && head === declaredProvider ? rest : key;
      }
    }

    if (!provider || !model) continue;
    providers.add(provider);
    if (offerProvider) providers.add(offerProvider);
    aliases.add(`${provider}/${model}`);

    const mode = typeof raw.mode === "string" && raw.mode.trim() ? raw.mode.trim().toLowerCase() : null;

    const maxInput = nonNegInt(raw.max_input_tokens);
    const maxTokens = nonNegInt(raw.max_tokens);
    const maxOutputExplicit = posInt(raw.max_output_tokens);
    const contextTokens = maxInput ?? maxTokens;
    const maxOutputTokens = maxOutputExplicit ?? (maxInput !== null && maxTokens !== null && maxTokens > 0 ? maxTokens : null);

    const inputModalities = new Set();
    const outputModalities = new Set();
    if (mode === "chat" || mode === "completion" || mode === "responses" || mode === "moderation" || mode === "rerank") {
      inputModalities.add("text");
      outputModalities.add(mode === "rerank" ? "score" : "text");
    } else if (mode === "embedding") {
      inputModalities.add("text");
      outputModalities.add("embedding");
    } else if (mode === "image_generation" || mode === "image_edit") {
      inputModalities.add("text");
      if (mode === "image_edit") inputModalities.add("image");
      outputModalities.add("image");
    } else if (mode === "audio_speech") {
      inputModalities.add("text");
      outputModalities.add("audio");
    } else if (mode === "audio_transcription") {
      inputModalities.add("audio");
      outputModalities.add("text");
    } else if (mode === "video_generation") {
      inputModalities.add("text");
      outputModalities.add("video");
    }

    const vision = Boolean(raw.supports_vision);
    const audioInput = Boolean(raw.supports_audio_input);
    const audioOutput = Boolean(raw.supports_audio_output);
    const pdfInput = Boolean(raw.supports_pdf_input);
    if (vision) inputModalities.add("image");
    if (audioInput) inputModalities.add("audio");
    if (pdfInput) inputModalities.add("pdf");
    if (audioOutput) outputModalities.add("audio");

    const inPerTok = nonNegFinite(raw.input_cost_per_token);
    const outPerTok = nonNegFinite(raw.output_cost_per_token);
    const inPerM = inPerTok !== null ? inPerTok * 1_000_000 : null;
    const outPerM = outPerTok !== null ? outPerTok * 1_000_000 : null;
    const offer = makeOffer(offerProvider || provider, inPerM, outPerM, "litellm");

    const inputModArr = [...inputModalities].sort();
    const outputModArr = [...outputModalities].sort();

    records.push({
      source: "litellm",
      provider,
      model,
      displayName: model,
      providers: [...providers].sort(),
      aliases: [...aliases],
      mode,
      limits: {
        contextTokens,
        maxOutputTokens,
      },
      capabilities: {
        reasoning: Boolean(raw.supports_reasoning),
        toolCalling: Boolean(
          raw.supports_function_calling ||
          raw.supports_parallel_function_calling ||
          raw.supports_tool_choice,
        ),
        vision: vision || inputModArr.includes("image"),
        audioInput: audioInput || inputModArr.includes("audio"),
        imageOutput: outputModArr.includes("image"),
        inputModalities: inputModArr,
        outputModalities: outputModArr,
      },
      offers: offer ? [offer] : [],
      sourceRecord: {
        source: "litellm",
        provider: offerProvider || provider,
        model: key,
        ...(mode ? { mode } : {}),
      },
    });
  }

  return records;
}

/**
 * Normalize an OpenRouter `/api/v1/models` payload (`{ data: [...] }` or `[...]`)
 * into intermediate catalog records.
 */
export function normalizeOpenRouter(payload) {
  const items = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : [];
  const records = [];

  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const rawId = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!rawId) continue;

    const slashIdx = rawId.indexOf("/");
    const provider = slashIdx > 0 ? cleanSlug(rawId.slice(0, slashIdx)) : "openrouter";
    const model = slashIdx > 0 ? rawId.slice(slashIdx + 1).trim() : rawId;
    if (!provider || !model) continue;

    const aliases = new Set([`${provider}/${model}`, rawId, `openrouter/${rawId}`]);
    if (typeof raw.canonical_slug === "string" && raw.canonical_slug.trim()) {
      aliases.add(raw.canonical_slug.trim());
    }

    const providers = [...new Set([provider, "openrouter"])].sort();

    const parsedMod = parseModalityArrow(raw.architecture?.modality);
    const inputModalities = normModalities(raw.architecture?.input_modalities);
    const outputModalities = normModalities(raw.architecture?.output_modalities);
    const inMods = inputModalities.length > 0 ? inputModalities : parsedMod.input;
    const outMods = outputModalities.length > 0 ? outputModalities : parsedMod.output;

    const supportedParams = Array.isArray(raw.supported_parameters)
      ? new Set(raw.supported_parameters.map((p) => String(p).toLowerCase()))
      : new Set();

    const contextTokens = nonNegInt(raw.top_provider?.context_length ?? raw.context_length);
    const maxOutputTokens = posInt(raw.top_provider?.max_completion_tokens ?? raw.max_completion_tokens);

    const promptPerTok = nonNegFinite(raw.pricing?.prompt);
    const completionPerTok = nonNegFinite(raw.pricing?.completion);
    const inPerM = promptPerTok !== null ? promptPerTok * 1_000_000 : null;
    const outPerM = completionPerTok !== null ? completionPerTok * 1_000_000 : null;
    const offer = makeOffer("openrouter", inPerM, outPerM, "openrouter");

    records.push({
      source: "openrouter",
      provider,
      model,
      displayName: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : model,
      providers,
      aliases: [...aliases],
      mode: null,
      limits: {
        contextTokens,
        maxOutputTokens,
      },
      capabilities: {
        reasoning: supportedParams.has("reasoning") || supportedParams.has("include_reasoning"),
        toolCalling: supportedParams.has("tools") || supportedParams.has("tool_choice"),
        vision: inMods.includes("image"),
        audioInput: inMods.includes("audio"),
        imageOutput: outMods.includes("image"),
        inputModalities: inMods,
        outputModalities: outMods,
      },
      offers: offer ? [offer] : [],
      sourceRecord: {
        source: "openrouter",
        provider: "openrouter",
        model: rawId,
        metadata: {
          topProvider: raw.top_provider ?? null,
        },
      },
    });
  }

  return records;
}

function sourceRank(src) {
  return Object.hasOwn(SOURCE_PRIORITY, src) ? SOURCE_PRIORITY[src] : 99;
}

/**
 * Merge normalized records from one or more public feeds into a canonical
 * `schemaVersion: 2` catalog document.
 */
export function mergeCatalogRecords(
  records,
  {
    sources = PUBLIC_CATALOG_SOURCES,
    generatedAt = new Date().toISOString(),
  } = {},
) {
  const ordered = [...(records ?? [])].sort((a, b) => {
    const r = sourceRank(a.source) - sourceRank(b.source);
    if (r !== 0) return r;
    const ka = `${a.provider}/${a.model}`.toLowerCase();
    const kb = `${b.provider}/${b.model}`.toLowerCase();
    return ka.localeCompare(kb);
  });

  const groups = new Map();

  for (const rec of ordered) {
    if (!rec?.provider || !rec?.model) continue;
    const key = `${rec.provider.toLowerCase()}/${rec.model.toLowerCase()}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        provider: rec.provider.toLowerCase(),
        model: rec.model,
        displayName: rec.displayName || rec.model,
        displayNameRank: rec.displayName && rec.displayName !== rec.model ? sourceRank(rec.source) : 999,
        sources: new Set(),
        providers: new Set(),
        aliases: new Set(),
        mode: null,
        contextTokens: null,
        contextRank: 999,
        maxOutputTokens: null,
        maxOutputRank: 999,
        reasoning: false,
        toolCalling: false,
        vision: false,
        audioInput: false,
        imageOutput: false,
        inputModalities: new Set(),
        outputModalities: new Set(),
        offerMap: new Map(),
        sourceRecords: [],
      };
      groups.set(key, g);
    }

    const rank = sourceRank(rec.source);
    g.sources.add(rec.source);
    for (const p of rec.providers ?? [rec.provider]) {
      if (p) g.providers.add(cleanSlug(p));
    }
    for (const a of rec.aliases ?? []) {
      if (typeof a === "string" && a.trim()) g.aliases.add(a.trim());
    }
    g.aliases.add(`${g.provider}/${g.model}`);

    if (rec.displayName && rec.displayName !== rec.model && rank < g.displayNameRank) {
      g.displayName = rec.displayName;
      g.displayNameRank = rank;
    }

    if (!g.mode && rec.mode) g.mode = rec.mode;

    if (rec.limits?.contextTokens !== null && rec.limits?.contextTokens !== undefined) {
      if (g.contextTokens === null || rank < g.contextRank) {
        g.contextTokens = rec.limits.contextTokens;
        g.contextRank = rank;
      }
    }
    if (rec.limits?.maxOutputTokens !== null && rec.limits?.maxOutputTokens !== undefined) {
      if (g.maxOutputTokens === null || rank < g.maxOutputRank) {
        g.maxOutputTokens = rec.limits.maxOutputTokens;
        g.maxOutputRank = rank;
      }
    }

    g.reasoning = g.reasoning || Boolean(rec.capabilities?.reasoning);
    g.toolCalling = g.toolCalling || Boolean(rec.capabilities?.toolCalling);
    g.vision = g.vision || Boolean(rec.capabilities?.vision);
    g.audioInput = g.audioInput || Boolean(rec.capabilities?.audioInput);
    g.imageOutput = g.imageOutput || Boolean(rec.capabilities?.imageOutput);

    for (const m of rec.capabilities?.inputModalities ?? []) g.inputModalities.add(m);
    for (const m of rec.capabilities?.outputModalities ?? []) g.outputModalities.add(m);

    for (const offer of rec.offers ?? []) {
      const offerKey = `${offer.provider}::${offer.source}`;
      if (!g.offerMap.has(offerKey)) g.offerMap.set(offerKey, offer);
    }

    if (rec.sourceRecord) g.sourceRecords.push(rec.sourceRecord);
  }

  const models = [];
  const allProviders = new Set();
  const sourceCounts = {};
  let pricingOfferCount = 0;
  let modelsWithPricing = 0;
  let modelsWith1MContext = 0;
  let modelsWithVision = 0;
  let modelsWithImageOutput = 0;
  let modelsWithAudioInput = 0;
  let modelsWithToolCalling = 0;
  let modelsWithReasoning = 0;

  for (const g of groups.values()) {
    const id = `${g.provider}/${g.model}`;
    const srcArr = [...g.sources].sort();
    const provArr = [...g.providers].sort();
    const aliasArr = [...g.aliases].sort();
    const inputModalities = [...g.inputModalities].sort();
    const outputModalities = [...g.outputModalities].sort();
    const offers = [...g.offerMap.values()].sort((a, b) => {
      const pc = a.provider.localeCompare(b.provider);
      if (pc !== 0) return pc;
      return sourceRank(a.source) - sourceRank(b.source);
    });

    const primaryOffer =
      offers.find((o) => o.provider === g.provider && (o.inputPerMillion > 0 || o.outputPerMillion > 0)) ??
      offers.find((o) => o.provider === g.provider) ??
      offers.find((o) => o.inputPerMillion > 0 || o.outputPerMillion > 0) ??
      offers[0] ??
      null;

    const vision = g.vision || inputModalities.includes("image");
    const audioInput = g.audioInput || inputModalities.includes("audio");
    const imageOutput = g.imageOutput || outputModalities.includes("image");
    const supports1M = Number.isInteger(g.contextTokens) && g.contextTokens >= 1_000_000;

    for (const s of srcArr) sourceCounts[s] = (sourceCounts[s] ?? 0) + 1;
    allProviders.add(g.provider);
    pricingOfferCount += offers.length;
    if (offers.length > 0) modelsWithPricing += 1;
    if (supports1M) modelsWith1MContext += 1;
    if (vision) modelsWithVision += 1;
    if (imageOutput) modelsWithImageOutput += 1;
    if (audioInput) modelsWithAudioInput += 1;
    if (g.toolCalling) modelsWithToolCalling += 1;
    if (g.reasoning) modelsWithReasoning += 1;

    models.push({
      id,
      provider: g.provider,
      model: g.model,
      displayName: g.displayName,
      sources: srcArr,
      providers: provArr,
      aliases: aliasArr,
      ...(g.mode ? { mode: g.mode } : {}),
      limits: {
        contextTokens: g.contextTokens,
        maxOutputTokens: g.maxOutputTokens,
        supports1MContext: supports1M,
      },
      modalities: {
        input: inputModalities,
        output: outputModalities,
      },
      capabilities: {
        reasoning: g.reasoning,
        toolCalling: g.toolCalling,
        vision,
        audioInput,
        imageOutput,
        inputModalities,
        outputModalities,
      },
      pricing: {
        inputPerMillion: primaryOffer ? primaryOffer.inputPerMillion : null,
        outputPerMillion: primaryOffer ? primaryOffer.outputPerMillion : null,
        offers,
      },
      sourceRecords: g.sourceRecords,
    });
  }

  models.sort((a, b) => a.id.localeCompare(b.id));

  return {
    schemaVersion: CATALOG_SCHEMA_VERSION,
    generatedAt,
    generatedBy: CATALOG_GENERATOR,
    sources,
    summary: {
      modelCount: models.length,
      rawRecordCount: ordered.length,
      mergedRecordCount: Math.max(0, ordered.length - models.length),
      providerCount: allProviders.size,
      sourceCounts,
      pricingOfferCount,
      modelsWithPricing,
      modelsWithoutPricing: models.length - modelsWithPricing,
      modelsWith1MContext,
      modelsWithVision,
      modelsWithImageOutput,
      modelsWithAudioInput,
      modelsWithToolCalling,
      modelsWithReasoning,
    },
    models,
  };
}

const NORMALIZERS = Object.freeze({
  "models.dev": normalizeModelsDev,
  "litellm": normalizeLiteLlm,
  "openrouter": normalizeOpenRouter,
});

async function fetchSourceJson(source, { fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(source.url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res?.ok) {
      throw new Error(`HTTP ${res?.status ?? "error"} fetching ${source.id}`);
    }
    return await res.json();
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error(`timeout after ${timeoutMs}ms fetching ${source.id}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch and merge the 3 public catalog feeds into a `schemaVersion: 2` catalog document.
 * Degrades gracefully when 1+ feeds fail as long as at least 1 feed succeeds.
 * Throws an Error (with `.errors` array) when ALL feeds fail.
 */
export async function buildPublicCatalog({
  fetchImpl = globalThis.fetch,
  sources = PUBLIC_CATALOG_SOURCES,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  now = () => new Date(),
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new TypeError("buildPublicCatalog requires a fetchImpl function");
  }

  const resolvedSources = (Array.isArray(sources) ? sources : PUBLIC_CATALOG_SOURCES).map((src) => {
    if (typeof src === "string") {
      const found = PUBLIC_CATALOG_SOURCES.find((p) => p.id === src);
      return found ?? { id: src, name: src, url: null };
    }
    return src;
  });

  const results = await Promise.all(
    resolvedSources.map(async (src) => {
      const normalize = typeof src.normalize === "function" ? src.normalize : NORMALIZERS[src.id];
      if (!normalize) {
        return {
          source: src,
          ok: false,
          records: [],
          error: `unknown catalog source "${src.id}"`,
        };
      }
      try {
        const payload = await fetchSourceJson(src, { fetchImpl, timeoutMs });
        const records = normalize(payload);
        return { source: src, ok: true, records, error: null };
      } catch (err) {
        return {
          source: src,
          ok: false,
          records: [],
          error: String(err?.message ?? err),
        };
      }
    }),
  );

  const succeeded = results.filter((r) => r.ok);
  const errors = results
    .filter((r) => !r.ok)
    .map((r) => ({ source: r.source.id, url: r.source.url, error: r.error }));

  if (succeeded.length === 0) {
    const err = new Error(
      `All ${results.length} catalog feed(s) failed: ${errors.map((e) => `${e.source}: ${e.error}`).join("; ")}`,
    );
    err.errors = errors;
    throw err;
  }

  const allRecords = [];
  const sourceMetadata = results.map((r) => {
    if (r.ok) allRecords.push(...r.records);
    return {
      id: r.source.id,
      name: r.source.name,
      url: r.source.url,
      status: r.ok ? "ok" : "error",
      recordCount: r.records.length,
      ...(r.error ? { error: r.error } : {}),
    };
  });

  const generatedAt = typeof now === "function" ? now().toISOString() : new Date(now).toISOString();
  return mergeCatalogRecords(allRecords, { sources: sourceMetadata, generatedAt });
}
