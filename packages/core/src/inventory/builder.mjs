// Canonical, harness-neutral model inventory builder (`$UW_HOME/catalog/inventory.json`).
//
// Joins ONLY core inputs — zero harness RPCs or gateway configs:
//   - Vault provider profiles & chosen keys
//   - Merged 3-feed public catalog (`models.json`)
//   - Direct provider discovery cache (`discovered.json`)
//   - Optional multi-transport bench & tool-fidelity stores
//   - Harness-agnostic provider health store (`provider-health.json`)
import path from "node:path";
import { writeJsonAtomic, readJsonOr } from "../util/atomic.mjs";
import { uwPaths } from "../config/paths.mjs";
import {
  buildJoinIndex,
  joinCatalogEntry,
  priceOf,
  badgeOf,
  resolvedContextTokens,
} from "../catalog/join.mjs";
import { admitRemoteModels } from "../catalog/denylist.mjs";
import { resolveWireProtocol } from "../vault/providers.mjs";
import { credentialTarget } from "../vault/backend.mjs";
import { benchKey, getBenchRecord } from "../bench/bench-data.mjs";
import { summarizeProviderHealth, summarizeModelHealth } from "../health/store.mjs";

export const INVENTORY_SCHEMA = 1;

/**
 * The provider listing's OWN chat declaration for one model: `true`/`false` when its
 * `/models` entry carries a boolean `completion_chat` (Mistral `capabilities.completion_chat`,
 * the Vibe catalog's `capabilities.completion_chat`), else `null` (the listing says nothing).
 */
export function listedChatOf(capability) {
  if (!capability || typeof capability !== "object" || Array.isArray(capability)) return null;
  return typeof capability.completion_chat === "boolean" ? capability.completion_chat : null;
}

function resolveProviderModelList(providerName, profile, discoveredDoc, catalogIndex) {
  const discEntry = discoveredDoc?.providers?.[providerName];
  if (discEntry) {
    const rawList =
      discEntry.outcome === "ok" && Array.isArray(discEntry.models)
        ? discEntry.models
        : Array.isArray(discEntry.staleModels)
          ? discEntry.staleModels
          : null;
    if (rawList) {
      const { kept } = admitRemoteModels(
        providerName,
        rawList.map((m) => (typeof m === "string" ? m : m.id)),
        { warn: false },
      );
      const byId = new Map(rawList.map((m) => [typeof m === "string" ? m : m.id, m]));
      return kept.map((id) => {
        const meta = byId.get(id);
        return typeof meta === "object" && meta !== null
          ? { id, ...meta, _discovered: true, _vouched: true }
          : { id, _discovered: true, _vouched: true };
      });
    }
  }

  // Static fallback: explicit profile.models list, or catalog entries matching provider / catalogAs
  if (Array.isArray(profile?.models) && profile.models.length > 0) {
    return admitRemoteModels(providerName, profile.models, { warn: false }).kept.map((id) => ({
      id,
      _discovered: false,
      _vouched: true,
    }));
  }

  const lookupProvider = profile?.catalogAs ?? providerName;
  const catModels = catalogIndex?.byProvider?.get?.(lookupProvider) ?? [];
  return catModels.map((m) => ({ id: m.model, _discovered: false, _vouched: false }));
}

/**
 * Build the canonical harness-neutral inventory document.
 */
export function buildInventory({
  providers = {},
  chosenKeys = {},
  catalog = null,
  discovered = null,
  benchStore = null,
  fidelityStore = null,
  healthStore = null,
  scheduleExcludedKeys = null,
  extraModels = null,
  now = () => new Date(),
} = {}) {
  const nowDate = now();
  const nowMs = nowDate.getTime();
  const joinIndex = catalog ? buildJoinIndex(catalog) : null;
  const excludedKeySet = new Set(
    Array.isArray(scheduleExcludedKeys)
      ? scheduleExcludedKeys.map((k) => String(k ?? "").trim().replace(/^LLMKEY:/, "")).filter(Boolean)
      : scheduleExcludedKeys instanceof Set
        ? [...scheduleExcludedKeys].map((k) => String(k ?? "").trim().replace(/^LLMKEY:/, "")).filter(Boolean)
        : [],
  );

  const models = [];
  const providerSummaries = {};

  for (const [providerName, keyEntry] of Object.entries(chosenKeys ?? {})) {
    const profile = providers?.[providerName];
    if (!profile) continue;

    const wire = resolveWireProtocol({ provider: providerName, ...profile });
    const credTarget = keyEntry.credentialTarget ?? credentialTarget(keyEntry.id);
    const weeklyRefresh = !excludedKeySet.has(String(keyEntry.id ?? "").trim());
    const catalogProvider = profile.catalogAs ?? providerName;
    const health = summarizeProviderHealth(healthStore, providerName, { nowMs });
    const rawModels = resolveProviderModelList(providerName, profile, discovered, catalog);
    // Models the provider SERVES but does not LIST (catalog/extra-models.json): appended, never duplicated.
    const extras = Array.isArray(extraModels?.providers?.[providerName]) ? extraModels.providers[providerName] : [];
    if (extras.length) {
      const have = new Set(rawModels.map((m) => m.id));
      const { kept } = admitRemoteModels(providerName, extras.map((e) => e.id), { warn: false });
      const ok = new Set(kept);
      for (const e of extras) {
        if (!ok.has(e.id) || have.has(e.id)) continue;
        have.add(e.id);
        rawModels.push({ id: e.id, _discovered: false, _vouched: true, _extra: e.source ?? "manual" });
      }
    }

    let count = 0;
    for (const raw of rawModels) {
      const modelId = raw.id;
      const catEntry = joinIndex ? joinCatalogEntry(joinIndex, catalogProvider, modelId) : null;

      const listingCtx = Number.isInteger(raw.contextWindow) && raw.contextWindow > 0 ? raw.contextWindow : null;
      const resolvedCtx = resolvedContextTokens(catalogProvider, catEntry, listingCtx);
      const contextWindow = Number.isInteger(resolvedCtx) && resolvedCtx > 0 ? resolvedCtx : null;

      const maxOutputTokens =
        (Number.isInteger(raw.maxOutputTokens) && raw.maxOutputTokens > 0 ? raw.maxOutputTokens : null) ??
        (Number.isInteger(catEntry?.limits?.maxOutputTokens) && catEntry.limits.maxOutputTokens > 0
          ? catEntry.limits.maxOutputTokens
          : null);

      const limitsSource =
        listingCtx && catEntry?.limits?.contextTokens
          ? "both"
          : listingCtx
            ? "listing"
            : catEntry?.limits?.contextTokens
              ? "catalog"
              : "unknown";

      const price = priceOf(catEntry, catalogProvider);
      const cadence = typeof profile.grantCadence === "string" ? profile.grantCadence : "";
      const planCovered = Boolean(profile.planCovered);
      const badge = badgeOf(catEntry, {
        cadence,
        planCovered,
        providerName: catalogProvider,
        id: modelId,
        vouched: Boolean(raw._vouched),
      });
      const isFree = badge === "FREE" || badge === "FREE?";

      const bKey = benchKey(providerName, modelId);
      const benchEntry = benchStore?.records?.[bKey] ?? null;
      const primaryBench = getBenchRecord(benchStore, bKey);
      const fidEntry = fidelityStore?.models?.[bKey] ?? null;
      const modelHealth = summarizeModelHealth(healthStore, providerName, modelId, { nowMs });

      const inputModalities =
        Array.isArray(catEntry?.capabilities?.inputModalities) && catEntry.capabilities.inputModalities.length > 0
          ? catEntry.capabilities.inputModalities
          : ["text"];
      const hasCatalogOutput =
        Array.isArray(catEntry?.capabilities?.outputModalities) && catEntry.capabilities.outputModalities.length > 0;
      const outputModalities = hasCatalogOutput ? catEntry.capabilities.outputModalities : ["text"];
      const listedChat = listedChatOf(raw.capability ?? raw.capabilities);

      models.push({
        provider: providerName,
        model: modelId,
        displayName: catEntry?.displayName ?? modelId,
        keyId: keyEntry.id,
        keyTier: keyEntry.tier ?? "paid",
        credentialTarget: credTarget,
        weeklyRefresh,
        // providers.json `autoRoute: false` = manual-pick-only: excluded from every automatic
        // selection (policy funnel), still listed and pickable. Absent = true (auto-routable).
        autoRoute: profile.autoRoute !== false,
        baseUrl: profile.baseUrl,
        wire,
        extraHeaders: profile.extraHeaders ?? null,
        extraBody: profile.extraBody ?? null,
        thinkingFormat: profile.thinkingFormat ?? null,
        searchTool: profile.searchTool ?? null,
        maxTokensParam: profile.maxTokensParam ?? null,
        contextWindow,
        maxOutputTokens,
        limitsSource,
        capabilities: {
          reasoning: Boolean(catEntry?.capabilities?.reasoning),
          ...(Array.isArray(catEntry?.capabilities?.reasoningEfforts)
            ? { reasoningEfforts: [...catEntry.capabilities.reasoningEfforts] }
            : {}),
          ...(catEntry?.capabilities?.thinkingLevelMap &&
          typeof catEntry.capabilities.thinkingLevelMap === "object"
            ? { thinkingLevelMap: { ...catEntry.capabilities.thinkingLevelMap } }
            : {}),
          toolCalling: catEntry?.capabilities?.toolCalling ?? null,
          vision: Boolean(catEntry?.capabilities?.vision || inputModalities.includes("image")),
          inputModalities,
          outputModalities,
          // `default`: no catalog entry said anything, `outputModalities` is the ["text"] fallback (NOT evidence).
          outputModalitiesSource: hasCatalogOutput ? "catalog" : "default",
          ...(typeof catEntry?.mode === "string" && catEntry.mode ? { mode: catEntry.mode } : {}),
          // The provider's own listing declared chat support (true/false); absent = it said nothing.
          ...(listedChat !== null ? { listedChat } : {}),
        },
        pricing: {
          free: isFree,
          badge: badge || null,
          inputPerMillion: price ? price.in : null,
          outputPerMillion: price ? price.out : null,
        },
        bench: {
          primary: primaryBench,
          byTransport: benchEntry?.byTransport ?? {},
        },
        fidelity: fidEntry
          ? {
              tier: fidEntry.tier ?? fidEntry.t ?? "u",
              transport: fidEntry.transport ?? "direct",
              at: fidEntry.at ?? null,
            }
          : { tier: null, transport: null, at: null },
        health: {
          providerStatus: health.providerStatus,
          cooldownUntil: health.cooldownUntil,
          modelStatus: modelHealth.status,
          modelCooldownUntil: modelHealth.cooldownUntil,
          lastOutcome: modelHealth.lastOutcome,
          lastSource: modelHealth.lastSource,
          lastAt: modelHealth.lastAt,
          lastOkAt: modelHealth.lastOkAt,
          ttftMs: modelHealth.ttftMs,
          tokPerSec: modelHealth.tokPerSec,
          sources: modelHealth.sources,
        },
        provenance: {
          discovered: Boolean(raw._discovered),
          ...(raw._extra ? { extra: raw._extra } : {}),
          catalogId: catEntry?.id ?? null,
          catalogSources: Array.isArray(catEntry?.sources) ? catEntry.sources : [],
        },
      });
      count += 1;
    }

    providerSummaries[providerName] = {
      keyId: keyEntry.id,
      keyTier: keyEntry.tier ?? "paid",
      weeklyRefresh,
      wire,
      modelCount: count,
      healthStatus: health.providerStatus,
    };
  }

  return {
    schemaVersion: INVENTORY_SCHEMA,
    generatedAt: nowDate.toISOString(),
    summary: {
      providerCount: Object.keys(providerSummaries).length,
      modelCount: models.length,
    },
    providers: providerSummaries,
    models,
  };
}

export function loadInventory(filePath = uwPaths().inventoryFile) {
  const doc = readJsonOr(filePath, null);
  if (!doc || doc.schemaVersion !== INVENTORY_SCHEMA || !Array.isArray(doc.models)) return null;
  return doc;
}

export function saveInventory(doc, filePath = uwPaths().inventoryFile) {
  if (!doc || doc.schemaVersion !== INVENTORY_SCHEMA || !Array.isArray(doc.models)) {
    throw new Error(`Invalid inventory document (expected schemaVersion ${INVENTORY_SCHEMA})`);
  }
  const target = path.resolve(filePath);
  writeJsonAtomic(target, doc);
  return target;
}
