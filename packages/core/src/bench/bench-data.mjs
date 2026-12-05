import { writeJsonAtomic, readJsonOr } from "../util/atomic.mjs";

export const BENCH_SCHEMA = 2;
export const BENCH_PROMPT = "Say hello in 5 words.";
export const BENCH_MAX_TOKENS = 96;
export const PREVIEW_CHARS = 120;
export const MESSAGE_CHARS = 160;

export const STATUSES = Object.freeze([
  "ok",
  "empty",
  "auth",
  "pay",
  "rate",
  "gone",
  "timeout",
  "error",
  "skip",
]);

export const TRANSIENT = new Set(["rate", "timeout", "error", "skip"]);

const stripSuffix = (id) => String(id).replace(/\[1m\]$/i, "");

export const benchKey = (provider, model) => `${provider}/${stripSuffix(model)}`;

// Classification patterns ported from battle-tested UW probe taxonomy.
const PAY_RE =
  /insufficient[_ ](?:(?:account|user|available|wallet) )?(?:credits?|balance|funds|quota)|(?:credit )?limit is insufficient|credits?\b.*\b(used up|exhaust)|requires? (an? )?(active )?(paid|lite|premium)|top[ -]?up|recharge|deposit|billing|payment|tier[_ ]required/i;
const RATE_RE =
  /rate[_ -]?limit|too many requests|requests? per (?:minute|second|hour|day)|rpm|tpm|throttl|try again (?:in|after)|exceeded.*quota/i;
const TRANSIENT_MARK =
  /\b(?:retry|retrying|retries|try again|temporar\w*|worker|pool|cache|shard|replica|queue|reload\w*|capacity|rotation|node|region|unavailable)\b/i;
const GONE_STRONG = new RegExp(
  [
    String.raw`\bno such model\b`,
    String.raw`\bmodel not exist\b`,
    String.raw`\bis not a valid model (?:id|name)\b`,
    String.raw`\bmodels\/[\w.:@-]+ is not found\b`,
    String.raw`\b(?:unsupported|unknown|invalid|deprecated|retired)\s+model\s*[:\`'"]?\s*[a-z0-9._:/-]*[\d.-][a-z0-9._:/-]*`,
    String.raw`\bmodel\s+[\`'"]?[a-z0-9._:/-]*[\d.-][a-z0-9._:/-]*[\`'"]?\s+(?:not found|does not exist|has been deprecated|is retired|is not supported)`,
  ].join("|"),
  "i",
);

export function classifyHttpFailure(httpStatus, errorText = "") {
  const msg = String(errorText ?? "");
  if (httpStatus === 401 || httpStatus === 403) {
    if (PAY_RE.test(msg)) return "pay";
    return "auth";
  }
  if (httpStatus === 402) return "pay";
  if (httpStatus === 429) {
    if (PAY_RE.test(msg) && !RATE_RE.test(msg)) return "pay";
    return "rate";
  }
  if (httpStatus === 404) {
    if (GONE_STRONG.test(msg) || /model/i.test(msg)) return "gone";
    return "gone";
  }
  if (httpStatus >= 500) {
    if (TRANSIENT_MARK.test(msg)) return "error";
    if (GONE_STRONG.test(msg)) return "gone";
    return "error";
  }
  if (httpStatus >= 400) {
    if (PAY_RE.test(msg)) return "pay";
    if (RATE_RE.test(msg)) return "rate";
    if (GONE_STRONG.test(msg)) return "gone";
    return "error";
  }
  return "error";
}

function clipText(text, maxChars) {
  const cleaned = String(text ?? "")
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/g, "[REDACTED]")
    .trim();
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
}

export function cleanBenchRecord(raw) {
  if (!raw || typeof raw !== "object" || !STATUSES.includes(raw.status)) return null;
  const num = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
  return {
    status: raw.status,
    transport: typeof raw.transport === "string" && raw.transport ? raw.transport : "direct",
    at: typeof raw.at === "string" ? raw.at : null,
    httpStatus: num(raw.httpStatus),
    ttftMs: num(raw.ttftMs),
    durationMs: num(raw.durationMs),
    inputTokens: num(raw.inputTokens),
    outputTokens: num(raw.outputTokens),
    costUsd: num(raw.costUsd),
    preview: clipText(raw.preview ?? "", PREVIEW_CHARS),
    message: clipText(raw.message ?? "", MESSAGE_CHARS),
    thinkingOnly: Boolean(raw.thinkingOnly),
    skipReason: typeof raw.skipReason === "string" ? raw.skipReason : null,
  };
}

export function emptyBenchStore() {
  return {
    schemaVersion: BENCH_SCHEMA,
    updatedAt: null,
    records: {},
  };
}

export function loadBenchStore(filePath) {
  const doc = readJsonOr(filePath, null);
  if (!doc || typeof doc !== "object" || !doc.records || typeof doc.records !== "object") {
    return emptyBenchStore();
  }
  const cleanRecords = {};
  for (const [k, entry] of Object.entries(doc.records)) {
    if (!entry || typeof entry !== "object") continue;
    const byTransport = {};
    if (entry.byTransport && typeof entry.byTransport === "object") {
      for (const [tName, rec] of Object.entries(entry.byTransport)) {
        const c = cleanBenchRecord({ ...rec, transport: rec?.transport ?? tName });
        if (c) byTransport[tName] = c;
      }
    } else {
      const single = cleanBenchRecord(entry);
      if (single) byTransport[single.transport] = single;
    }
    if (Object.keys(byTransport).length === 0) continue;
    const primaryTransport =
      typeof entry.primaryTransport === "string" && byTransport[entry.primaryTransport]
        ? entry.primaryTransport
        : Object.keys(byTransport)[0];
    cleanRecords[k] = {
      primaryTransport,
      byTransport,
    };
  }
  return {
    schemaVersion: BENCH_SCHEMA,
    updatedAt: typeof doc.updatedAt === "string" ? doc.updatedAt : null,
    records: cleanRecords,
  };
}

export function setBenchRecord(store, key, record, { setAsPrimary = true } = {}) {
  const clean = cleanBenchRecord(record);
  if (!clean) throw new Error(`Invalid bench record for ${key}`);
  const existing = store.records[key] ?? { primaryTransport: clean.transport, byTransport: {} };
  existing.byTransport[clean.transport] = clean;
  if (setAsPrimary || !existing.primaryTransport || !existing.byTransport[existing.primaryTransport]) {
    existing.primaryTransport = clean.transport;
  }
  store.records[key] = existing;
  store.updatedAt = clean.at ?? new Date().toISOString();
  return clean;
}

export function getBenchRecord(store, key, transport = null) {
  const entry = store?.records?.[key];
  if (!entry) return null;
  if (transport) return entry.byTransport?.[transport] ?? null;
  return entry.byTransport?.[entry.primaryTransport] ?? null;
}

export function saveBenchStore(store, filePath) {
  writeJsonAtomic(filePath, {
    schemaVersion: BENCH_SCHEMA,
    updatedAt: store.updatedAt ?? new Date().toISOString(),
    records: store.records ?? {},
  });
}

export function isFreshForTtl(record, { ttlDays = 6, nowMs = Date.now() } = {}) {
  if (!record || !record.at) return false;
  if (TRANSIENT.has(record.status)) return false;
  const ts = Date.parse(record.at);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts < ttlDays * 86_400_000;
}
