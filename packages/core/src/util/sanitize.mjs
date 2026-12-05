// Terminal display sanitization and routing-identifier admission.
//
// Two separate jobs:
//   - `sanitizeDisplay` / `sanitizeCells`: strip ANSI escapes, control chars,
//     and invisible/bidi spoofing characters for safe terminal rendering.
//   - `classifyRefusal` / `admitId`: denylist validation for untrusted provider
//     model/routing identifiers (rejects rather than cosmetically repairing).

// CSI (\x1b[ ... final), OSC (\x1b] ... BEL or ST), and two-character Fe escapes.
const ESC_SEQ = /\x1b(?:\[[0-9;?]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])/g;

// C0 controls (including CR, LF, NUL), DEL, and C1 single-byte control introducers.
const CTRL = /[\x00-\x1f\x7f-\x9f]/g;

// Invisible, zero-width, line/paragraph separator, and bidi override/isolate chars.
const INVISIBLE = /[\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/**
 * Strip ANSI escape sequences, control characters, and invisible/bidi characters
 * for safe terminal display, normalized to NFC and capped by Unicode code points
 * so surrogate pairs are never split.
 */
export function sanitizeDisplay(s, max = 80) {
  const clean = String(s ?? "")
    .replace(ESC_SEQ, "")
    .replace(CTRL, "")
    .replace(INVISIBLE, "")
    .normalize("NFC");
  if (max <= 0) return "";
  if (!Number.isFinite(max)) return clean;
  const cps = [...clean];
  return cps.length <= max ? clean : cps.slice(0, max).join("");
}

const WHITESPACE = /\s/;
const LEADING_SEP = /^[-\/]/;
const BAD_SCOPE = /^@(?![A-Za-z0-9])/;
const MAX_CODE_POINTS = 128;

// Use `.search()` rather than `.test()` on `/g` regexes so `lastIndex` is ignored.
const carries = (re, s) => s.search(re) !== -1;

const REFUSAL_RULES = [
  ["empty",             (s) => s === ""],
  ["escape-sequence",   (s) => carries(ESC_SEQ, s)],
  ["control-char",      (s) => carries(CTRL, s)],
  ["invisible",         (s) => carries(INVISIBLE, s)],
  ["whitespace",        (s) => WHITESPACE.test(s)],
  ["backslash",         (s) => s.includes("\\")],
  ["traversal",         (s) => s.includes("..")],
  ["leading-separator", (s) => LEADING_SEP.test(s)],
  ["bad-scope",         (s) => BAD_SCOPE.test(s)],
  ["too-long",          (s) => [...s].length > MAX_CODE_POINTS],
];

/**
 * Classify why an untrusted identifier is refused, or return `null` when admitted.
 */
export function classifyRefusal(id) {
  const s = String(id ?? "");
  for (const [code, hits] of REFUSAL_RULES) {
    if (hits(s)) return code;
  }
  return null;
}

/**
 * Admit a routing identifier unchanged, or return `null` when refused.
 */
export function admitId(id) {
  const s = String(id ?? "");
  return classifyRefusal(s) === null ? s : null;
}

// Allowlist of single-column Unicode ranges for fixed-width TUI cell rendering.
const ONE_COLUMN = new RegExp(
  "^[" +
  "\\u0020-\\u007E" +
  "\\u00A0-\\u00AC\\u00AE-\\u02FF" +
  "\\u0370-\\u03FF" +
  "\\u0400-\\u0482\\u048A-\\u052F" +
  "\\u1E00-\\u1FFF" +
  "\\u2010-\\u2027\\u202F-\\u205E" +
  "\\u2070-\\u209F\\u20A0-\\u20C0" +
  "\\u2100-\\u218F" +
  "\\u2190-\\u22FF" +
  "\\u2500-\\u25FC\\u25FF" +
  "]$",
  "u",
);
const PLAIN_ASCII = /^[\x20-\x7E]*$/;

/**
 * Sanitize for fixed-width terminal cells: runs `sanitizeDisplay`, then replaces
 * any code point outside the known 1-column ranges with `?`.
 */
export function sanitizeCells(s, max = 80) {
  const clean = sanitizeDisplay(s, max);
  if (PLAIN_ASCII.test(clean)) return clean;
  let out = "";
  for (const ch of clean) out += ONE_COLUMN.test(ch) ? ch : "?";
  return out;
}
