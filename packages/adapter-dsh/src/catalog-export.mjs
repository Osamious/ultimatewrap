// DeepSeek Harness `catalog-export.json` projection built from @uw/core's
// harness-neutral canonical inventory and compiled policy.
//
// Zero plaintext secrets ever enter this file — `credentialTarget` is only the
// opaque vault reference string (`LLMKEY:<id>`).
import fs from "node:fs";
import path from "node:path";
import {
  writeJsonAtomic,
  readJsonOr,
  uwPaths,
  resolveUwHome,
  validateExtraFields,
  compilePolicy,
  HARNESS_POLICY_DEFAULTS,
  detectPolicyPreset,
  POOL_ALIAS_RE,
  stripOneM,
  nameKey,
  vendorOf,
  REUPLOAD,
  resolveOutputModality,
} from "@uw/core";

/**
 * The route's display modality (one closed word + its evidence source) from every signal the
 * inventory holds: the probe's own result and refusal sentence, the catalog entry (never the
 * inventory's `["text"]` default), and the model id.
 */
export function displayModalityOf(m) {
  const caps = m?.capabilities ?? {};
  const bench = m?.bench?.primary ?? null;
  const catalogMatched = caps.outputModalitiesSource
    ? caps.outputModalitiesSource === "catalog" || Boolean(caps.mode)
    : Boolean(m?.provenance?.catalogId);
  const res = resolveOutputModality({
    id: m?.model ?? "",
    entry: { mode: caps.mode ?? null, capabilities: { outputModalities: caps.outputModalities ?? [] } },
    catalogMatched,
    benchStatus: bench?.status ?? null,
    benchMessage: `${bench?.message ?? ""}\n${bench?.preview ?? ""}`,
  });
  return res ? { outModality: res.v, outModalitySrc: res.src } : { outModality: null, outModalitySrc: null };
}

export const CATALOG_EXPORT_SCHEMA = 1;

/** Canonical @uw/core wire names mapped to DSH catalog-export's closed vocabulary. */
export const WIRE_TO_DSH = Object.freeze({
  "openai-completions": "openai",
  "openai-responses": "responses",
  "anthropic-messages": "anthropic",
  "google-generative-ai": "gemini",
});

export const LIMIT_SENTINEL_MIN = 50_000_000;
export const LIMIT_DEFAULTS = Object.freeze({
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
});

export const DSH_POLICY_DEFAULTS = HARNESS_POLICY_DEFAULTS.dsh;

export function defaultCatalogExportFile(uwHome = resolveUwHome()) {
  return path.join(uwPaths(uwHome).stateDir, "catalog-export.json");
}

/** A limit worth trusting (> 0 and below sentinel), else null. */
export function plausibleLimit(v) {
  return Number.isFinite(v) && v > 0 && v < LIMIT_SENTINEL_MIN ? Math.floor(v) : null;
}

function limitLends(bare) {
  return (
    !POOL_ALIAS_RE.test(bare) &&
    !String(bare)
      .split("/")
      .slice(0, -1)
      .some((seg) => REUPLOAD.test(seg))
  );
}

/**
 * Compute graded/boolean reasoning descriptor with precedence:
 * `catalog` > `probed` > `inferred`.
 */
export function reasoningOf(modelRow, probed = null) {
  const caps = modelRow?.capabilities ?? {};
  if (Array.isArray(caps.reasoningEfforts) && caps.reasoningEfforts.length > 0) {
    return {
      graded: true,
      supported: true,
      levels: [...caps.reasoningEfforts],
      source: "catalog",
    };
  }
  if (caps.thinkingLevelMap && typeof caps.thinkingLevelMap === "object") {
    const levels = Object.keys(caps.thinkingLevelMap);
    if (levels.length > 0) {
      return {
        graded: true,
        supported: true,
        levels,
        source: "catalog",
      };
    }
  }
  if (probed && typeof probed === "object") {
    if (Array.isArray(probed.levels) && probed.levels.length > 0) {
      return {
        graded: true,
        supported: true,
        levels: [...probed.levels],
        source: "probed",
      };
    }
    if (typeof probed.supported === "boolean") {
      return {
        graded: false,
        supported: probed.supported,
        levels: null,
        source: "probed",
      };
    }
  }
  return {
    graded: false,
    supported: Boolean(caps.reasoning),
    levels: null,
    source: "inferred",
  };
}

/**
 * Conservatively backfill null `contextWindow` and `maxOutputTokens` from
 * catalog-known sibling donors (same normalized `nameKey` and vendor, never
 * pool aliases or re-upload namespaces; minimum on disagreement), falling back
 * to `LIMIT_DEFAULTS`, and clamping `maxOutputTokens <= contextWindow`.
 */
export function backfillLimits(records) {
  const ctxDonors = new Map();
  const outDonors = new Map();

  for (const rec of records) {
    const bare = stripOneM(rec.model);
    if (!limitLends(bare)) continue;
    const key = `${vendorOf(bare) ?? ""}::${nameKey(bare)}`;
    if (rec.limitsSource?.contextWindow === "catalog" && rec.contextWindow !== null) {
      const prev = ctxDonors.get(key);
      if (!prev || rec.contextWindow < prev.value) {
        ctxDonors.set(key, { value: rec.contextWindow, from: `${rec.provider}/${rec.model}` });
      }
    }
    if (rec.limitsSource?.maxOutputTokens === "catalog" && rec.maxOutputTokens !== null) {
      const prev = outDonors.get(key);
      if (!prev || rec.maxOutputTokens < prev.value) {
        outDonors.set(key, { value: rec.maxOutputTokens, from: `${rec.provider}/${rec.model}` });
      }
    }
  }

  for (const rec of records) {
    const bare = stripOneM(rec.model);
    const key = `${vendorOf(bare) ?? ""}::${nameKey(bare)}`;
    const canBorrow = limitLends(bare);

    if (rec.contextWindow === null) {
      const donor = canBorrow ? ctxDonors.get(key) : null;
      if (donor) {
        rec.contextWindow = donor.value;
        rec.limitsSource.contextWindow = `borrowed:${donor.from}`;
      } else {
        rec.contextWindow = LIMIT_DEFAULTS.contextWindow;
        rec.limitsSource.contextWindow = "inferred";
      }
    }

    if (rec.maxOutputTokens === null) {
      const donor = canBorrow ? outDonors.get(key) : null;
      if (donor) {
        rec.maxOutputTokens = donor.value;
        rec.limitsSource.maxOutputTokens = `borrowed:${donor.from}`;
      } else {
        rec.maxOutputTokens = LIMIT_DEFAULTS.maxOutputTokens;
        rec.limitsSource.maxOutputTokens = "inferred";
      }
    }

    if (rec.maxOutputTokens > rec.contextWindow) {
      rec.maxOutputTokens = rec.contextWindow;
      rec.limitsSource.maxOutputTokens = "clamped";
    }
  }

  return records;
}

function indexPolicy(compiled) {
  const rankMap = new Map();
  const list = Array.isArray(compiled?.lists?.all)
    ? compiled.lists.all
    : Object.values(compiled?.lists?.byProvider ?? {}).flat();
  for (let i = 0; i < list.length; i += 1) {
    if (!rankMap.has(list[i])) rankMap.set(list[i], i + 1);
  }
  return {
    eligibleOf: (sel) => rankMap.has(sel),
    rankOf: (sel) => rankMap.get(sel) ?? null,
  };
}

/**
 * Project canonical @uw/core inventory into DSH's `catalog-export.json` document.
 */
export function buildCatalogExport({
  inventory,
  compiledPolicy = null,
  dshPolicyOwner = DSH_POLICY_DEFAULTS,
  reasoningProbes = null,
  now = () => new Date(),
} = {}) {
  const models = Array.isArray(inventory?.models) ? inventory.models : [];
  const mainPol = indexPolicy(compiledPolicy);
  const dshCompiled = compilePolicy({ owner: dshPolicyOwner, inventory: models, now, allowEmpty: true });
  const dshPol = indexPolicy(dshCompiled);

  const records = [];
  const errors = [];

  for (const m of models) {
    const wire = WIRE_TO_DSH[m.wire] ?? WIRE_TO_DSH["openai-completions"];
    try {
      validateExtraFields({
        provider: m.provider,
        extraHeaders: m.extraHeaders,
        extraBody: m.extraBody,
        maxTokensParam: m.maxTokensParam,
      });
    } catch (err) {
      errors.push({ provider: m.provider, model: m.model, message: err.message });
      continue;
    }

    const selector = `${m.provider}/${m.model}`;
    const ctx = plausibleLimit(m.contextWindow);
    const maxOut = plausibleLimit(m.maxOutputTokens);
    const probed = reasoningProbes?.models?.[selector] ?? null;
    const primaryBench = m.bench?.primary ?? null;

    records.push({
      provider: m.provider,
      model: m.model,
      wire,
      baseUrl: m.baseUrl,
      credentialTarget: m.credentialTarget,
      weeklyRefresh: m.weeklyRefresh !== false,
      autoRoute: m.autoRoute !== false,
      extraHeaders: m.extraHeaders ?? null,
      extraBody: m.extraBody ?? null,
      thinkingFormat: m.thinkingFormat ?? null,
      searchTool: m.searchTool ?? null,
      maxTokensParam: m.maxTokensParam ?? "max_tokens",
      contextWindow: ctx,
      maxOutputTokens: maxOut,
      limitsSource: {
        contextWindow: ctx !== null ? "catalog" : null,
        maxOutputTokens: maxOut !== null ? "catalog" : null,
      },
      reasoning: reasoningOf(m, probed),
      toolTier: m.fidelity?.tier ?? "u",
      free: Boolean(m.pricing?.free),
      benchStatus: primaryBench?.status ?? null,
      benchAt: primaryBench?.at ?? null,
      benchSkipReason: primaryBench?.skipReason ?? null,
      providerStatus: m.health?.providerStatus ?? "ok",
      modelStatus: m.health?.modelStatus ?? "unknown",
      liveSource: m.health?.lastSource ?? null,
      liveSources: Array.isArray(m.health?.sources) ? [...m.health.sources] : [],
      liveAt: m.health?.lastAt ?? null,
      liveOkAt: m.health?.lastOkAt ?? null,
      liveTtftMs: m.health?.ttftMs ?? null,
      liveTokPerSec: m.health?.tokPerSec ?? null,
      policy: {
        eligible: mainPol.eligibleOf(selector),
        rank: mainPol.rankOf(selector),
      },
      dshPolicy: {
        eligible: dshPol.eligibleOf(selector),
        rank: dshPol.rankOf(selector),
      },
      display: {
        pin: m.pricing?.inputPerMillion ?? null,
        pout: m.pricing?.outputPerMillion ?? null,
        badge: m.pricing?.badge ?? "",
        tools: m.capabilities?.toolCalling ?? null,
        vision: m.capabilities?.vision ?? null,
        reason: m.capabilities?.reasoning ?? null,
        ...displayModalityOf(m),
        outModalities: Array.isArray(m.capabilities?.outputModalities)
          ? [...m.capabilities.outputModalities]
          : null,
        provenance: m.provenance?.catalogId ?? null,
      },
    });
  }

  backfillLimits(records);

  const builtAt = now().toISOString();
  return {
    schema: CATALOG_EXPORT_SCHEMA,
    schemaVersion: CATALOG_EXPORT_SCHEMA,
    builtAt,
    generatedAt: builtAt,
    dshPolicyOwner: dshCompiled.owner,
    summary: {
      total: records.length,
      providers: new Set(records.map((r) => r.provider)).size,
      dshEligible: records.filter((r) => r.dshPolicy.eligible).length,
      dshPolicyMode: dshCompiled.owner.mode,
      dshPolicyPreset: detectPolicyPreset(dshCompiled.owner),
      errors: errors.length,
    },
    records,
    errors,
  };
}

export function saveCatalogExport(doc, filePath = defaultCatalogExportFile()) {
  const version = doc?.schemaVersion ?? doc?.schema;
  if (!doc || version !== CATALOG_EXPORT_SCHEMA || !Array.isArray(doc.records)) {
    throw new Error(`Invalid catalog-export document (expected schemaVersion ${CATALOG_EXPORT_SCHEMA})`);
  }
  const target = path.resolve(filePath);
  writeJsonAtomic(target, doc);
  return target;
}

export function loadCatalogExport(filePath = defaultCatalogExportFile()) {
  const doc = readJsonOr(filePath, null);
  const version = doc?.schemaVersion ?? doc?.schema;
  if (!doc || version !== CATALOG_EXPORT_SCHEMA || !Array.isArray(doc.records)) {
    return null;
  }
  return doc;
}

/**
 * Stat-only freshness comparison between `catalog-export.json` and `inventory.json`.
 */
export function checkCatalogExportFreshness({
  uwHome = resolveUwHome(),
  exportFile = defaultCatalogExportFile(uwHome),
  inventoryFile = uwPaths(uwHome).inventoryFile,
} = {}) {
  if (!fs.existsSync(exportFile)) {
    return { fresh: false, reason: "missing-export", exportFile, inventoryFile };
  }
  if (!fs.existsSync(inventoryFile)) {
    return { fresh: true, reason: "no-inventory-to-compare", exportFile, inventoryFile };
  }
  const expMtime = fs.statSync(exportFile).mtimeMs;
  const invMtime = fs.statSync(inventoryFile).mtimeMs;
  if (invMtime > expMtime) {
    return { fresh: false, reason: "stale-export", exportFile, inventoryFile, expMtime, invMtime };
  }
  return { fresh: true, reason: "up-to-date", exportFile, inventoryFile, expMtime, invMtime };
}
