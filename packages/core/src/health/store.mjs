// Harness-agnostic provider & model health store (`$UW_HOME/state/provider-health.json`).
//
// Adapters (DSH runtime observer, optional CCR log watcher) and core pipelines
// (direct discovery, bench sweeps) all push normalized outcome events here.
// Core never reads any harness-specific SQLite DB or RPC surface directly.
import path from "node:path";
import { writeJsonAtomic, readJsonOr } from "../util/atomic.mjs";
import { redactClip } from "../util/redact.mjs";
import { uwPaths } from "../config/paths.mjs";
import { classifyHttpFailure } from "../bench/bench-data.mjs";

export const HEALTH_SCHEMA_VERSION = 1;
export const DEFAULT_WINDOW_MS = 60 * 60_000; // 1 hour rolling window
export const MAX_EVENTS_PER_BUCKET = 64;

export const DEFAULT_COOLDOWN_MS = Object.freeze({
  rate: 60_000,
  timeout: 30_000,
  error: 30_000,
  auth: 15 * 60_000,
  pay: 30 * 60_000,
  gone: 60 * 60_000,
});

export function emptyHealthStore() {
  return {
    schemaVersion: HEALTH_SCHEMA_VERSION,
    updatedAt: null,
    providers: {},
    models: {},
  };
}

/**
 * Classify a normalized outcome event into the closed health outcome vocabulary.
 */
export function classifyOutcome(event) {
  if (!event || typeof event !== "object") return "error";
  if (event.ok === true || event.kind === "ok" || event.status === "ok") return "ok";
  if (typeof event.kind === "string" && ["ok", "rate", "auth", "pay", "gone", "timeout", "error"].includes(event.kind)) {
    return event.kind;
  }
  if (event.timeout === true) return "timeout";
  if (Number.isInteger(event.httpStatus)) {
    return classifyHttpFailure(event.httpStatus, event.errorText ?? event.message ?? "");
  }
  const msg = String(event.errorText ?? event.message ?? "");
  if (/timeout|timed out|abort/i.test(msg)) return "timeout";
  if (/rate.?limit|429|too many requests/i.test(msg)) return "rate";
  if (/unauthorized|forbidden|invalid api key|401|403/i.test(msg)) return "auth";
  if (/insufficient|credits|balance|billing|402/i.test(msg)) return "pay";
  return "error";
}

export function loadHealthStore(filePath = uwPaths().healthFile) {
  const doc = readJsonOr(filePath, null);
  if (!doc || doc.schemaVersion !== HEALTH_SCHEMA_VERSION) return emptyHealthStore();
  return {
    schemaVersion: HEALTH_SCHEMA_VERSION,
    updatedAt: typeof doc.updatedAt === "string" ? doc.updatedAt : null,
    providers: doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers) ? doc.providers : {},
    models: doc.models && typeof doc.models === "object" && !Array.isArray(doc.models) ? doc.models : {},
  };
}

export function saveHealthStore(store, filePath = uwPaths().healthFile) {
  const target = path.resolve(filePath);
  writeJsonAtomic(target, {
    schemaVersion: HEALTH_SCHEMA_VERSION,
    updatedAt: store.updatedAt ?? new Date().toISOString(),
    providers: store.providers ?? {},
    models: store.models ?? {},
  });
  return target;
}

const finiteNonNeg = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

function extractTelemetry(ev, kind) {
  const m = ev?.metrics && typeof ev.metrics === "object" ? ev.metrics : {};
  const httpStatus = Number.isInteger(ev?.httpStatus) ? ev.httpStatus : null;
  const rawErr = kind === "ok" ? null : (ev?.message ?? ev?.errorText ?? null);
  const error = rawErr ? redactClip(String(rawErr), 180) : null;
  const ttftMs = finiteNonNeg(m.ttftMs ?? ev?.ttftMs);
  const durationMs = finiteNonNeg(m.durationMs ?? ev?.durationMs);
  let tokPerSec = finiteNonNeg(m.tokPerSec ?? ev?.tokPerSec);
  if (tokPerSec === null) {
    const outTok = finiteNonNeg(m.outputTokens ?? ev?.outputTokens);
    if (outTok !== null && outTok > 0 && durationMs !== null && durationMs > 0) {
      tokPerSec = Math.round((outTok / (durationMs / 1000)) * 10) / 10;
    }
  }
  return { httpStatus, error, ttftMs, durationMs, tokPerSec };
}

function updateBucket(existing, kind, source, atMs, { windowMs, cooldownMs, telemetry = null }) {
  const events = Array.isArray(existing?.events)
    ? existing.events.filter((e) => Number.isFinite(e.atMs) && atMs - e.atMs <= windowMs)
    : [];
  events.push({ kind, source, atMs });
  if (events.length > MAX_EVENTS_PER_BUCKET) {
    events.splice(0, events.length - MAX_EVENTS_PER_BUCKET);
  }

  let consecutiveFailures = kind === "ok" ? 0 : (existing?.consecutiveFailures ?? 0) + 1;
  let cooldownUntilMs = existing?.cooldownUntilMs ?? null;
  let cooldownReason = existing?.cooldownReason ?? null;

  if (kind === "ok") {
    cooldownUntilMs = null;
    cooldownReason = null;
  } else {
    const baseCd = cooldownMs[kind] ?? DEFAULT_COOLDOWN_MS[kind] ?? 30_000;
    const backoff = kind === "rate" || kind === "error" || kind === "timeout"
      ? Math.min(4, Math.max(1, consecutiveFailures))
      : 1;
    const candidateUntil = atMs + baseCd * backoff;
    if (!cooldownUntilMs || candidateUntil > cooldownUntilMs) {
      cooldownUntilMs = candidateUntil;
      cooldownReason = kind;
    }
  }

  const atIso = new Date(atMs).toISOString();
  const prevBySource =
    existing?.bySource && typeof existing.bySource === "object" && !Array.isArray(existing.bySource)
      ? { ...existing.bySource }
      : {};
  const prevSrc = prevBySource[source] ?? null;

  const t = telemetry ?? {};
  const lastOkAt = kind === "ok" ? atIso : (existing?.lastOkAt ?? null);
  const lastHttpStatus = t.httpStatus ?? (kind === "ok" ? null : (existing?.lastHttpStatus ?? null));
  const lastError = kind === "ok" ? null : (t.error ?? existing?.lastError ?? null);
  const lastTtftMs = t.ttftMs ?? existing?.lastTtftMs ?? null;
  const lastDurationMs = t.durationMs ?? existing?.lastDurationMs ?? null;
  const lastTokPerSec = t.tokPerSec ?? existing?.lastTokPerSec ?? null;

  prevBySource[source] = {
    lastKind: kind,
    lastAt: atIso,
    lastOkAt: kind === "ok" ? atIso : (prevSrc?.lastOkAt ?? null),
    httpStatus: t.httpStatus ?? (kind === "ok" ? null : (prevSrc?.httpStatus ?? null)),
    ttftMs: t.ttftMs ?? prevSrc?.ttftMs ?? null,
    durationMs: t.durationMs ?? prevSrc?.durationMs ?? null,
    tokPerSec: t.tokPerSec ?? prevSrc?.tokPerSec ?? null,
    error: kind === "ok" ? null : (t.error ?? prevSrc?.error ?? null),
  };

  return {
    lastKind: kind,
    lastSource: source,
    lastAt: atIso,
    lastOkAt,
    lastHttpStatus,
    lastError,
    lastTtftMs,
    lastDurationMs,
    lastTokPerSec,
    consecutiveFailures,
    cooldownUntilMs,
    cooldownUntil: cooldownUntilMs ? new Date(cooldownUntilMs).toISOString() : null,
    cooldownReason,
    bySource: prevBySource,
    events,
  };
}

/**
 * Record one or more outcome events from any source (`dsh`, `ccr`, `bench`, `discover`, etc.).
 */
export function recordOutcomes(
  events,
  {
    filePath = uwPaths().healthFile,
    store = null,
    now = () => new Date(),
    windowMs = DEFAULT_WINDOW_MS,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    persist = true,
  } = {},
) {
  const list = Array.isArray(events) ? events : [events];
  const targetStore = store ?? loadHealthStore(filePath);
  const nowDate = now();

  for (const ev of list) {
    if (!ev || !ev.provider) continue;
    const provider = String(ev.provider);
    const source = String(ev.source ?? "core");
    const kind = classifyOutcome(ev);
    const explicitMs = Number.isFinite(ev.atMs) ? Number(ev.atMs) : NaN;
    const parsedAt = Number.isFinite(explicitMs) ? explicitMs : ev.at ? Date.parse(ev.at) : NaN;
    const atMs = Number.isFinite(parsedAt) ? parsedAt : nowDate.getTime();
    const telemetry = extractTelemetry(ev, kind);

    // Model-level tracking (unified cross-harness per-model live status + telemetry)
    if (ev.model) {
      const mKey = `${provider}/${ev.model}`;
      targetStore.models[mKey] = updateBucket(targetStore.models[mKey], kind, source, atMs, {
        windowMs,
        cooldownMs,
        telemetry,
      });
    }

    // Provider-level tracking: model-specific `gone` does not mark the whole provider dead
    if (kind !== "gone" || !ev.model) {
      targetStore.providers[provider] = updateBucket(targetStore.providers[provider], kind, source, atMs, {
        windowMs,
        cooldownMs,
        telemetry: { httpStatus: telemetry.httpStatus, error: telemetry.error },
      });
    }
  }

  targetStore.updatedAt = nowDate.toISOString();
  if (persist) saveHealthStore(targetStore, filePath);
  return targetStore;
}

export function modelHealthKey(provider, model) {
  return `${String(provider)}/${String(model)}`;
}

export function isProviderCoolingDown(store, provider, { nowMs = Date.now() } = {}) {
  const bucket = store?.providers?.[provider];
  if (!bucket || !Number.isFinite(bucket.cooldownUntilMs) || bucket.cooldownUntilMs <= nowMs) {
    return { coolingDown: false, reason: null, untilMs: null, remainingMs: 0 };
  }
  return {
    coolingDown: true,
    reason: bucket.cooldownReason ?? bucket.lastKind ?? "error",
    untilMs: bucket.cooldownUntilMs,
    remainingMs: bucket.cooldownUntilMs - nowMs,
  };
}

export function isModelCoolingDown(store, provider, model, { nowMs = Date.now() } = {}) {
  const key = model ? modelHealthKey(provider, model) : String(provider);
  const bucket = store?.models?.[key];
  if (!bucket || !Number.isFinite(bucket.cooldownUntilMs) || bucket.cooldownUntilMs <= nowMs) {
    return { coolingDown: false, reason: null, untilMs: null, remainingMs: 0 };
  }
  return {
    coolingDown: true,
    reason: bucket.cooldownReason ?? bucket.lastKind ?? "error",
    untilMs: bucket.cooldownUntilMs,
    remainingMs: bucket.cooldownUntilMs - nowMs,
  };
}

/**
 * Summarize unified cross-harness live health and latency telemetry for a single
 * model (`provider/model`) from `provider-health.json`.
 */
export function summarizeModelHealth(
  store,
  provider,
  model,
  { nowMs = Date.now(), windowMs = DEFAULT_WINDOW_MS } = {},
) {
  const key = model ? modelHealthKey(provider, model) : String(provider);
  const bucket = store?.models?.[key];
  if (!bucket) {
    return {
      status: "unknown",
      cooldownUntil: null,
      cooldownReason: null,
      consecutiveFailures: 0,
      recentOk: 0,
      recentFail: 0,
      lastOutcome: null,
      lastSource: null,
      lastAt: null,
      lastOkAt: null,
      lastHttpStatus: null,
      lastError: null,
      ttftMs: null,
      durationMs: null,
      tokPerSec: null,
      sources: [],
      bySource: {},
    };
  }

  const recent = (bucket.events ?? []).filter((e) => Number.isFinite(e.atMs) && nowMs - e.atMs <= windowMs);
  let recentOk = 0;
  let recentFail = 0;
  const sources = new Set(Object.keys(bucket.bySource ?? {}));
  for (const e of recent) {
    if (e.source) sources.add(e.source);
    if (e.kind === "ok") recentOk += 1;
    else recentFail += 1;
  }
  if (bucket.lastSource) sources.add(bucket.lastSource);

  const cd = isModelCoolingDown(store, key, null, { nowMs });
  let status = "ok";
  if (cd.coolingDown) {
    if (cd.reason === "auth") status = "auth";
    else if (cd.reason === "pay") status = "pay";
    else if (cd.reason === "rate") status = "rate";
    else if (cd.reason === "gone") status = "gone";
    else if ((bucket.consecutiveFailures ?? 0) >= 5) status = "dead";
    else status = "degraded";
  } else if ((bucket.consecutiveFailures ?? 0) >= 3) {
    status = "degraded";
  }

  return {
    status,
    cooldownUntil: cd.coolingDown ? new Date(cd.untilMs).toISOString() : null,
    cooldownReason: cd.coolingDown ? cd.reason : null,
    consecutiveFailures: bucket.consecutiveFailures ?? 0,
    recentOk,
    recentFail,
    lastOutcome: bucket.lastKind ?? null,
    lastSource: bucket.lastSource ?? null,
    lastAt: bucket.lastAt ?? null,
    lastOkAt: bucket.lastOkAt ?? null,
    lastHttpStatus: bucket.lastHttpStatus ?? null,
    lastError: bucket.lastError ?? null,
    ttftMs: bucket.lastTtftMs ?? null,
    durationMs: bucket.lastDurationMs ?? null,
    tokPerSec: bucket.lastTokPerSec ?? null,
    sources: Array.from(sources).sort(),
    bySource: bucket.bySource && typeof bucket.bySource === "object" ? { ...bucket.bySource } : {},
  };
}

/**
 * Build a unified per-model live status map (`{ "provider/model": summary }`)
 * across all harness sources recorded in `provider-health.json`.
 */
export function buildLiveModelStatusIndex(
  store,
  { nowMs = Date.now(), windowMs = DEFAULT_WINDOW_MS } = {},
) {
  const out = {};
  for (const key of Object.keys(store?.models ?? {})) {
    out[key] = summarizeModelHealth(store, key, null, { nowMs, windowMs });
  }
  return out;
}

export function summarizeProviderHealth(
  store,
  provider,
  { nowMs = Date.now(), windowMs = DEFAULT_WINDOW_MS } = {},
) {
  const bucket = store?.providers?.[provider];
  if (!bucket) {
    return {
      providerStatus: "ok",
      cooldownUntil: null,
      consecutiveFailures: 0,
      recentOk: 0,
      recentFail: 0,
      lastOutcome: null,
      lastAt: null,
      sources: [],
    };
  }

  const recent = (bucket.events ?? []).filter((e) => Number.isFinite(e.atMs) && nowMs - e.atMs <= windowMs);
  let recentOk = 0;
  let recentFail = 0;
  const sources = new Set();
  for (const e of recent) {
    if (e.source) sources.add(e.source);
    if (e.kind === "ok") recentOk += 1;
    else recentFail += 1;
  }

  const cd = isProviderCoolingDown(store, provider, { nowMs });
  let providerStatus = "ok";
  if (cd.coolingDown) {
    if (cd.reason === "auth") providerStatus = "auth";
    else if (cd.reason === "pay") providerStatus = "pay";
    else if (cd.reason === "rate") providerStatus = "rate";
    else if (bucket.consecutiveFailures >= 5) providerStatus = "dead";
    else providerStatus = "degraded";
  } else if (bucket.consecutiveFailures >= 3) {
    providerStatus = "degraded";
  }

  return {
    providerStatus,
    cooldownUntil: cd.coolingDown ? new Date(cd.untilMs).toISOString() : null,
    consecutiveFailures: bucket.consecutiveFailures ?? 0,
    recentOk,
    recentFail,
    lastOutcome: bucket.lastKind ?? null,
    lastAt: bucket.lastAt ?? null,
    sources: Array.from(sources).sort(),
  };
}
