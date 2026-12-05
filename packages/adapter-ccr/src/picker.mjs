// Terminal picker data, filtering, sorting, rendering, and selection applicator
// for Claude Code + CCR (`uwpick`).
import {
  sanitizeCells,
  writeJsonAtomic,
  readJsonOr,
  summarizeProviderHealth,
  summarizeModelHealth,
} from "@uw/core";

const UNHEALTHY_STATUSES = new Set(["dead", "auth", "pay", "gone"]);

/**
 * Project canonical inventory models into terminal picker rows, optionally
 * overlaying live cross-harness provider & per-model health from `@uw/core`'s
 * shared `provider-health.json`.
 */
export function buildPickerRows(inventory, { healthStore = null, nowMs = Date.now() } = {}) {
  const models = Array.isArray(inventory?.models) ? inventory.models : [];
  const providerCache = new Map();

  return models.map((m) => {
    let providerStatus = m.health?.providerStatus ?? "ok";
    let modelStatus = m.health?.modelStatus ?? "unknown";
    let liveSource = m.health?.lastSource ?? null;
    let liveSources = Array.isArray(m.health?.sources) ? [...m.health.sources] : [];
    let liveAt = m.health?.lastAt ?? null;
    let liveTtftMs = m.health?.ttftMs ?? null;
    let liveTokPerSec = m.health?.tokPerSec ?? null;

    if (healthStore) {
      if (!providerCache.has(m.provider)) {
        providerCache.set(m.provider, summarizeProviderHealth(healthStore, m.provider, { nowMs }));
      }
      const ph = providerCache.get(m.provider);
      if (ph?.lastOutcome !== null) providerStatus = ph.providerStatus;

      const mh = summarizeModelHealth(healthStore, m.provider, m.model, { nowMs });
      if (mh.status !== "unknown") {
        modelStatus = mh.status;
        liveSource = mh.lastSource;
        liveSources = mh.sources;
        liveAt = mh.lastAt;
        if (mh.ttftMs !== null) liveTtftMs = mh.ttftMs;
        if (mh.tokPerSec !== null) liveTokPerSec = mh.tokPerSec;
      }
    }

    const benchStatus = m.bench?.primary?.status ?? null;
    const effectiveStatus =
      modelStatus && modelStatus !== "unknown"
        ? modelStatus
        : benchStatus ?? providerStatus ?? "ok";

    return {
      selector: `${m.provider},${m.model}`,
      provider: m.provider,
      model: m.model,
      badge: m.pricing?.badge ?? (m.pricing?.free ? "FREE" : ""),
      free: Boolean(m.pricing?.free),
      contextWindow: m.contextWindow ?? null,
      inputPerMillion: m.pricing?.inputPerMillion ?? null,
      outputPerMillion: m.pricing?.outputPerMillion ?? null,
      toolTier: m.fidelity?.tier ?? "u",
      vision: Boolean(m.capabilities?.vision),
      reasoning: Boolean(m.capabilities?.reasoning),
      benchStatus,
      ttftMs: liveTtftMs ?? m.bench?.primary?.ttftMs ?? null,
      liveTtftMs,
      liveTokPerSec,
      providerStatus,
      modelStatus,
      effectiveStatus,
      liveSource,
      liveSources,
      liveAt,
    };
  });
}

export function filterPickerRows(rows, { query = "", provider = null, freeOnly = false, healthyOnly = false } = {}) {
  const q = String(query ?? "").trim().toLowerCase();
  const prov = provider ? String(provider).trim().toLowerCase() : null;
  return (rows ?? []).filter((r) => {
    if (prov && r.provider.toLowerCase() !== prov) return false;
    if (freeOnly && !r.free) return false;
    if (healthyOnly && (UNHEALTHY_STATUSES.has(r.providerStatus) || UNHEALTHY_STATUSES.has(r.modelStatus))) {
      return false;
    }
    if (q && !`${r.provider}/${r.model}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

const TOOL_ORDER = { v: 0, t: 1, u: 2, x: 3 };

function isRowHealthy(r) {
  if (r.providerStatus !== "ok") return false;
  if (r.modelStatus && r.modelStatus !== "unknown" && r.modelStatus !== "ok") return false;
  return true;
}

export function sortPickerRows(rows, { sortBy = "rank" } = {}) {
  const copy = [...(rows ?? [])];
  copy.sort((a, b) => {
    if (sortBy === "ttft") {
      return (a.ttftMs ?? 999999) - (b.ttftMs ?? 999999);
    }
    if (sortBy === "ctx") {
      return (b.contextWindow ?? 0) - (a.contextWindow ?? 0);
    }
    if (sortBy === "price") {
      const pa = (a.inputPerMillion ?? 9999) + (a.outputPerMillion ?? 9999);
      const pb = (b.inputPerMillion ?? 9999) + (b.outputPerMillion ?? 9999);
      return pa - pb;
    }
    // Default rank: healthy -> verified tools -> free -> larger ctx -> faster ttft
    const ha = isRowHealthy(a) ? 0 : 1;
    const hb = isRowHealthy(b) ? 0 : 1;
    if (ha !== hb) return ha - hb;
    const ta = TOOL_ORDER[a.toolTier] ?? 2;
    const tb = TOOL_ORDER[b.toolTier] ?? 2;
    if (ta !== tb) return ta - tb;
    if (a.free !== b.free) return a.free ? -1 : 1;
    return (b.contextWindow ?? 0) - (a.contextWindow ?? 0);
  });
  return copy;
}

/**
 * Render display-safe fixed-column picker table using `@uw/core`'s `sanitizeCells`.
 */
export function formatPickerTable(rows, { limit = 25 } = {}) {
  const header = "PROVIDER       MODEL                                    CTX    TOOL  STATUS";
  const lines = [header, "-".repeat(header.length)];
  for (const r of (rows ?? []).slice(0, limit)) {
    const prov = sanitizeCells(r.provider, 14).padEnd(14);
    const mod = sanitizeCells(r.model, 40).padEnd(40);
    const ctx = r.contextWindow ? `${Math.round(r.contextWindow / 1000)}k`.padEnd(6) : "?     ";
    const tool = sanitizeCells(r.toolTier ?? "u", 4).padEnd(5);
    const st = sanitizeCells(r.effectiveStatus ?? r.benchStatus ?? r.providerStatus ?? "ok", 10);
    lines.push(`${prov} ${mod} ${ctx} ${tool} ${st}`);
  }
  return lines.join("\n");
}

/**
 * Apply a chosen CCR route (`provider,model`) to a Claude Code Router config file's
 * `Router.default` slot atomically.
 */
export function applyPickerSelection({ configFile, selector, slot = "default" }) {
  if (!configFile) throw new Error("applyPickerSelection requires configFile");
  if (!selector || !String(selector).includes(",")) {
    throw new Error(`Invalid CCR selector "${selector}" (expected "provider,model")`);
  }
  const doc = readJsonOr(configFile, {});
  const next = {
    ...(doc && typeof doc === "object" ? doc : {}),
    Router: {
      ...(doc?.Router && typeof doc.Router === "object" ? doc.Router : {}),
      [slot]: String(selector),
    },
  };
  writeJsonAtomic(configFile, next);
  return { configFile, slot, selector: String(selector) };
}
