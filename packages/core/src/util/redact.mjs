// Credential, identifier, and URL redaction for provider responses and logs.
//
// Order is part of the contract:
//   1. Normalize whitespace controls to spaces, strip control/invisible characters,
//      and NFKC-normalize so fullwidth or NUL-padded secrets cannot evade detection.
//   2. Apply redaction patterns (most specific first).
//   3. Clip AFTER redaction (`redactClip`) so a secret is never sliced into an
//      unmatchable partial fragment.
//
// Idempotent: labels contain nothing any pattern matches, so redacting twice
// produces the exact same string as redacting once.
import { sanitizeDisplay } from "./sanitize.mjs";

const MAX_INPUT = 2048;
const TLD = "com|ai|io|net|org|dev|app|bond|cn|ru|xyz|cloud|info|biz|co|tech|site|online|store|pro|top|vip|club|link|live|page";
const TOK = String.raw`[A-Za-z0-9_-]`;
const PREFIXES = "sk|pk|rk|gsk|csk|nvapi|xai|hf|ghp|gho|ghu|ghs|ghr|xox[abps]";
const URLCH = String.raw`(?:\[email\]|[^\s"'<>)\]\[])`;
const URLEND = String.raw`(?:\[email\]|[^\s"'<>)\]\[.,;:!?])`;

// Rules about WHERE text points or WHO it names.
const LINK_RULES = [
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, "[email]"],
  [new RegExp(String.raw`https?:\/\/${URLCH}*${URLEND}`, "gi"), "[url]"],
  [new RegExp(String.raw`\b(?:[a-z0-9-]+\.)+(?:${TLD})\b(?:/${URLCH}*${URLEND})?`, "gi"), "[url]"],
  [new RegExp(String.raw`\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d{2,5})?/${URLCH}*${URLEND}`, "gi"), "[url]"],
  [new RegExp(String.raw`\b(?:[a-z0-9-]+\.)+[a-z]{2,}:\d{2,5}\b`, "gi"), "[url]"],
  [/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?::\d{2,5})?(?![\d.])/g, "[ip]"],
  [/\[(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}\](?::\d{2,5})?|\[[0-9a-f:]*::[0-9a-f:]*\](?::\d{2,5})?/gi, "[ip]"],
  [/(?<![\w:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![\w:])/gi, "[ip]"],
  [/(?<![\w:])(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?(?![\w:])/gi, "[ip]"],
  [/(?<![\w:])::1(?![\w:])/g, "[ip]"],
];

// Rules about credentials and opaque identifiers.
const SECRET_RULES = [
  // JSON Web Tokens (header.payload.signature)
  [new RegExp(String.raw`\beyJ${TOK}{5,}(?:\.${TOK}{2,}){0,2}`, "g"), "[key]"],
  // Masked credentials (asterisks, bullets, x-masks, trailing clip)
  [/[A-Za-z0-9_-]*(?:\*{3,}|[•●·▪]{2,})[A-Za-z0-9_-]*/g, "[masked-key]"],
  [/[A-Za-z0-9_-]*[a-wyzA-WYZ0-9_-](?:x{6,}|X{6,})[a-wyzA-WYZ0-9_-][A-Za-z0-9_-]*/g, "[masked-key]"],
  [/\b[A-Za-z0-9_-]{4,}\*{1,2}$/g, "[masked-key]"],
  // Ellipsis-elided credentials (`sk-abcd...wxyz`, `7f3a9c...e21d`)
  [new RegExp(String.raw`\b(?:${PREFIXES})[-_]${TOK}{2,}(?:\.{3}|…)${TOK}{2,}`, "gi"), "[masked-key]"],
  [new RegExp(String.raw`\b(?=[A-Za-z0-9_.…-]*\d)${TOK}{3,}(?:\.{3}|…)${TOK}{3,}`, "g"), "[masked-key]"],
  // Query-string secret parameters (`?key=...`, `&token=...`, `?api_key=...`)
  [/([?&](?:api[_-]?key|apikey|key|access[_-]?token|auth[_-]?token|token)=)[^\s&"'<>)\]\[]+/gi, "$1[key]"],
  // Named secrets & headers (`x-api-key`, `api_key`, `secret`, `password`, etc.)
  [new RegExp(String.raw`["']?\b(?:x[_-])?(?:api[_-]?key|apikey|secret(?:[_-]?key)?|password|passwd|access[_-]?key|client[_-]?secret)["']?\s*[=:]\s*["']?[A-Za-z0-9._~+/=-]{8,}["']?`, "gi"), "[key]"],
  // Token / Authorization headers (require a digit for short unquoted values so prose like "token: expired" survives)
  [new RegExp(String.raw`["']?\b(?:token|auth[_-]?token|access[_-]?token|authorization)["']?\s*[=:]\s*["']?(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}["']?`, "gi"), "[key]"],
  [new RegExp(String.raw`["'](?:token|auth[_-]?token|access[_-]?token|authorization)["']\s*:\s*["'][A-Za-z0-9._~+/=-]{16,}["']`, "gi"), "[key]"],
  [new RegExp(String.raw`["']?\b(?:token|auth[_-]?token|access[_-]?token|authorization)["']?\s*[=:]\s*["']?[A-Za-z]{20,}["']?`, "gi"), "[key]"],
  // Bearer / Basic auth tokens
  [/\b(?:Bearer|Basic)\s+(?:(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{6,}|[A-Za-z0-9._~+/=-]{12,})/gi, "[key]"],
  // Well-known prefixed credential shapes
  [/\b(?:sk|pk|rk|gsk|csk|ghp|gho|ghu|ghs|ghr|hf)_[A-Za-z0-9_]{8,}/gi, "[key]"],
  [new RegExp(String.raw`\b(?:sk|pk|rk|gsk|csk|ghp|gho|ghu|ghs|ghr|hf|nvapi|xai|xox[abps])-(?:(?=${TOK}*\d)${TOK}{8,}|${TOK}{16,})`, "gi"), "[key]"],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, "[key]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[key]"],
  // Opaque request / account identifiers, UUIDs, long digit/alnum runs
  [/\b(?:req|msg|resp|toolu|chatcmpl|gen)[_-][A-Za-z0-9]{12,}/g, "[id]"],
  [/\b(?:org|acct|fw|cus)[_-][A-Za-z0-9]{14,}/g, "[id]"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]"],
  [/\b\d{16,}\b/g, "[id]"],
  [/\b(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{28,}\b/g, "[id]"],
];

/**
 * Redact credentials, opaque identifiers, and (by default) URLs, emails, and IPs.
 * Pass `{ links: false }` to preserve URLs/emails/IPs while still redacting secrets.
 */
export function redactMessage(text, { links = true } = {}) {
  let s = sanitizeDisplay(
    sanitizeDisplay(String(text ?? "").replace(/[\t\r\n\v\f]+/g, " "), MAX_INPUT).normalize("NFKC"),
    MAX_INPUT,
  );
  if (links) {
    for (const [re, label] of LINK_RULES) s = s.replace(re, label);
  }
  for (const [re, label] of SECRET_RULES) s = s.replace(re, label);
  return s;
}

/** Alias for `redactMessage`. */
export const redact = redactMessage;

/**
 * Redact first, then clip to `maxChars`, stripping any trailing partial label
 * (e.g. `[masked-k`) that clipping cut in half.
 */
export function redactClip(str, maxChars = 120, opts) {
  return sanitizeDisplay(redactMessage(str, opts), maxChars).replace(/\s*\[[a-z-]*$/, "");
}
