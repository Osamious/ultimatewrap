import path from "node:path";
import { writeJsonAtomic, readJsonOr } from "../util/atomic.mjs";

export const DISCOVERED_SCHEMA = 1;
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 15_000;

export const LISTING_DEFAULTS = Object.freeze({
  url: "/models",
  envelope: Object.freeze(["data", "models", "result"]),
  idField: Object.freeze(["id", "name"]),
  method: "GET",
  capabilityField: Object.freeze(["capability", "capabilities", "model_type", "type"]),
  contextField: Object.freeze([
    "context_length",
    "context_window",
    "max_context_length",
    "max_input_tokens",
    "contextTokens",
    "inputTokenLimit",
    "capabilities.limits.max_context_window_tokens",
    "top_provider.context_length",
    "limits.context_window",
    "limits.context_length",
    "limits.max_context_window_tokens",
  ]),
  maxOutputField: Object.freeze([
    "max_output_tokens",
    "max_completion_tokens",
    "outputTokenLimit",
    "top_provider.max_completion_tokens",
    "limits.max_output_tokens",
  ]),
  modalityField: Object.freeze([
    "modality",
    "modalities",
    "input_modalities",
    "output_modalities",
    "architecture.input_modalities",
    "architecture.output_modalities",
  ]),
});

export const OUTCOMES = Object.freeze([
  "ok",
  "empty",
  "unsupported-shape",
  "auth",
  "no-endpoint",
  "error",
]);

export const REASONS = Object.freeze({
  NO_BASE: "no-base-url",
  UNPARSEABLE: "unparseable-url",
  NOT_HTTPS: "non-https",
  QUERY_STRING: "query-string",
  USERINFO: "url-userinfo",
  REDIRECT: "redirect",
  NON_JSON: "non-json",
  TIMEOUT: "timeout",
  NETWORK: "network",
  OVERSIZE: "oversize-body",
  PAYMENT: "payment-required",
  RATE_LIMIT: "rate-limited",
});

export function listingProfileFor(profile) {
  const given = profile?.listing;
  if (given === null) return null;
  if (given === undefined) return { ...LISTING_DEFAULTS };
  return { ...LISTING_DEFAULTS, ...given };
}

export function isLoopbackHost(hostname) {
  const h = String(hostname ?? "").toLowerCase();
  if (h === "localhost" || h === "::1" || h === "[::1]") return true;
  return /^127(?:\.\d{1,3}){3}$/.test(h);
}

/**
 * Resolve the listing endpoint URL with strict safety checks:
 * - HTTPS required unless loopback (e.g. local Ollama)
 * - No URL userinfo
 * - No query string credentials
 */
export function resolveListingUrl(profile, listing) {
  const baseRaw = profile?.baseUrl;
  if (!baseRaw || typeof baseRaw !== "string") {
    return { ok: false, reason: REASONS.NO_BASE };
  }
  const rel = listing?.url ?? LISTING_DEFAULTS.url;
  let u;
  try {
    const base = baseRaw.endsWith("/") ? baseRaw : `${baseRaw}/`;
    if (/^https?:\/\//i.test(rel)) {
      u = new URL(rel);
    } else {
      const cleanRel = rel.startsWith("/") ? rel.slice(1) : rel;
      u = new URL(cleanRel, base);
    }
  } catch {
    return { ok: false, reason: REASONS.UNPARSEABLE };
  }
  if (u.username || u.password) {
    return { ok: false, reason: REASONS.USERINFO };
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopbackHost(u.hostname))) {
    return { ok: false, reason: REASONS.NOT_HTTPS };
  }
  if (u.search && !listing?.allowQuery) {
    return { ok: false, reason: REASONS.QUERY_STRING };
  }
  return { ok: true, url: u.toString() };
}

function getNested(obj, dottedPath) {
  let cur = obj;
  for (const part of String(dottedPath).split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function firstDefined(obj, fields) {
  for (const f of fields ?? []) {
    const v = f.includes(".") ? getNested(obj, f) : obj?.[f];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

function cleanModelId(raw) {
  if (typeof raw !== "string") return null;
  // Strip C0/C1 control chars and ANSI escapes; reject empty or whitespace-only IDs.
  const cleaned = raw
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
    .trim();
  if (!cleaned || cleaned.length > 256 || /\s/.test(cleaned)) return null;
  return cleaned;
}

function positiveInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/**
 * Project a raw JSON listing response into an allowlisted model summary array.
 * Keeps `empty` strictly distinct from `unsupported-shape`.
 */
export function parseListingPayload(payload, listing = LISTING_DEFAULTS) {
  let arr = null;
  let matchedEnvelope = null;

  if (Array.isArray(payload)) {
    arr = payload;
    matchedEnvelope = "$root";
  } else if (payload && typeof payload === "object") {
    for (const key of listing.envelope ?? LISTING_DEFAULTS.envelope) {
      const candidate = key.includes(".") ? getNested(payload, key) : payload[key];
      if (Array.isArray(candidate)) {
        arr = candidate;
        matchedEnvelope = key;
        break;
      }
    }
  }

  if (!arr) {
    const observedKeys = payload && typeof payload === "object" ? Object.keys(payload).slice(0, 20) : [];
    return { outcome: "unsupported-shape", models: [], observedKeys };
  }

  if (arr.length === 0) {
    return { outcome: "empty", models: [], envelope: matchedEnvelope };
  }

  const seen = new Set();
  const models = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const rawId = firstDefined(item, listing.idField ?? LISTING_DEFAULTS.idField);
    let id = cleanModelId(rawId);
    if (!id) continue;
    if (listing.stripPrefix && id.startsWith(listing.stripPrefix)) {
      id = id.slice(listing.stripPrefix.length);
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const ctx = positiveInt(firstDefined(item, listing.contextField ?? LISTING_DEFAULTS.contextField));
    const maxOut = positiveInt(firstDefined(item, listing.maxOutputField ?? LISTING_DEFAULTS.maxOutputField));
    const cap = firstDefined(item, listing.capabilityField ?? LISTING_DEFAULTS.capabilityField);
    const mod = firstDefined(item, listing.modalityField ?? LISTING_DEFAULTS.modalityField);

    const entry = { id };
    if (ctx !== null) entry.contextWindow = ctx;
    if (maxOut !== null) entry.maxOutputTokens = maxOut;
    if (cap !== undefined) entry.capability = typeof cap === "string" ? cap.slice(0, 64) : cap;
    if (mod !== undefined) entry.modality = mod;
    models.push(entry);
  }

  if (models.length === 0) {
    return { outcome: "empty", models: [], envelope: matchedEnvelope };
  }

  return { outcome: "ok", models, envelope: matchedEnvelope };
}

export function buildAuthHeaders(profile, apiKey) {
  const headers = { Accept: "application/json" };
  const wire = String(profile?.wire ?? profile?.protocol ?? "openai-completions").toLowerCase();
  if (apiKey) {
    if (wire === "anthropic" || wire === "anthropic-messages") {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = profile?.anthropicVersion ?? "2023-06-01";
    } else if (wire === "google" || wire === "gemini" || wire === "google-generative-ai") {
      headers["x-goog-api-key"] = apiKey;
    } else {
      headers.Authorization = `Bearer ${apiKey}`;
    }
  }
  if (profile?.extraHeaders && typeof profile.extraHeaders === "object") {
    for (const [k, v] of Object.entries(profile.extraHeaders)) {
      const lower = k.toLowerCase();
      if (lower === "authorization" || lower === "x-api-key" || lower === "x-goog-api-key") continue;
      headers[k] = String(v);
    }
  }
  return headers;
}

async function readBoundedText(response, maxBytes) {
  const len = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(len) && len > maxBytes) {
    return { ok: false, reason: REASONS.OVERSIZE };
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return { ok: false, reason: REASONS.OVERSIZE };
  }
  return { ok: true, text };
}

/**
 * Discover models for a single provider directly (never via a router gateway).
 */
export async function discoverProvider(
  profile,
  apiKey,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = MAX_RESPONSE_BYTES,
    now = () => new Date(),
  } = {},
) {
  const provider = profile?.provider ?? "unknown";
  const checkedAt = now().toISOString();
  const listing = listingProfileFor(profile);
  if (listing === null) {
    return { provider, outcome: "no-endpoint", models: [], checkedAt };
  }

  const urlRes = resolveListingUrl(profile, listing);
  if (!urlRes.ok) {
    return { provider, outcome: "error", reason: urlRes.reason, models: [], checkedAt };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  try {
    const res = await fetchImpl(urlRes.url, {
      method: listing.method ?? "GET",
      headers: buildAuthHeaders(profile, apiKey),
      redirect: "manual",
      signal: controller.signal,
    });
    const durationMs = Date.now() - start;

    if (res.status >= 300 && res.status < 400) {
      return { provider, outcome: "error", reason: REASONS.REDIRECT, status: res.status, models: [], durationMs, checkedAt };
    }
    if (res.status === 401 || res.status === 403) {
      return { provider, outcome: "auth", status: res.status, models: [], durationMs, checkedAt };
    }
    if (res.status === 402) {
      return { provider, outcome: "error", reason: REASONS.PAYMENT, status: res.status, models: [], durationMs, checkedAt };
    }
    if (res.status === 429) {
      return { provider, outcome: "error", reason: REASONS.RATE_LIMIT, status: res.status, models: [], durationMs, checkedAt };
    }
    if (!res.ok) {
      return { provider, outcome: "error", status: res.status, models: [], durationMs, checkedAt };
    }

    const body = await readBoundedText(res, maxBytes);
    if (!body.ok) {
      return { provider, outcome: "error", reason: body.reason, status: res.status, models: [], durationMs, checkedAt };
    }

    let json;
    try {
      json = JSON.parse(body.text);
    } catch {
      return { provider, outcome: "error", reason: REASONS.NON_JSON, status: res.status, models: [], durationMs, checkedAt };
    }

    const parsed = parseListingPayload(json, listing);
    return {
      provider,
      ...parsed,
      status: res.status,
      durationMs,
      checkedAt,
    };
  } catch (err) {
    const durationMs = Date.now() - start;
    const isTimeout = err?.name === "AbortError";
    return {
      provider,
      outcome: "error",
      reason: isTimeout ? REASONS.TIMEOUT : REASONS.NETWORK,
      models: [],
      durationMs,
      checkedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Discover models across multiple providers with bounded concurrency.
 */
export async function discoverAll(
  providers,
  resolveKey,
  {
    concurrency = 6,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = MAX_RESPONSE_BYTES,
    now = () => new Date(),
    previousDoc = null,
  } = {},
) {
  const list = Array.isArray(providers) ? providers : Array.from(providers.values());
  const results = new Array(list.length);
  let cursor = 0;

  async function worker() {
    while (cursor < list.length) {
      const idx = cursor++;
      const profile = list[idx];
      const key = typeof resolveKey === "function" ? await resolveKey(profile) : null;
      results[idx] = await discoverProvider(profile, key, { fetchImpl, timeoutMs, maxBytes, now });
    }
  }

  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(1, list.length)) }, () => worker());
  await Promise.all(workers);

  const byProvider = {};
  for (const r of results) {
    // Preserve last-known-good models on transient error if previousDoc is provided.
    const prev = previousDoc?.providers?.[r.provider];
    if (r.outcome === "error" && prev?.outcome === "ok" && Array.isArray(prev.models) && prev.models.length > 0) {
      byProvider[r.provider] = {
        ...r,
        staleModels: prev.models,
        staleAsOf: prev.checkedAt ?? null,
      };
    } else {
      byProvider[r.provider] = r;
    }
  }

  return {
    schemaVersion: DISCOVERED_SCHEMA,
    generatedAt: now().toISOString(),
    providers: byProvider,
  };
}

export function loadDiscovered(filePath) {
  const doc = readJsonOr(filePath, null);
  if (!doc || doc.schemaVersion !== DISCOVERED_SCHEMA || !doc.providers) return null;
  return doc;
}

export function saveDiscovered(doc, filePath) {
  writeJsonAtomic(filePath, doc);
  return path.resolve(filePath);
}
