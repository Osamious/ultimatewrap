// Model-id sanitization, admission denylist, and reserved-shape predicates.
//
// Two deliberately separated jobs:
//   - sanitizeDisplay / sanitizeCells: strips escape sequences, control characters,
//     and invisible/bidi format code points for safe terminal or log rendering.
//   - admitId / classifyRefusal / admitRemoteModels: denylist-based admission for
//     routing and catalog identifiers. Rejects provably unsafe ids while admitting
//     legitimate provider conventions (leading `~`, `[1m]` suffixes, `@cf/` scopes, `*`).

const ESC_SEQ = /\x1b(?:\[[0-9;?]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])/g;
const CTRL = /[\x00-\x1f\x7f-\x9f]/g;
const INVISIBLE = /[\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const WHITESPACE = /\s/;
const LEADING_SEP = /^[-\/]/;
const BAD_SCOPE = /^@(?![A-Za-z0-9])/;
const MAX_CODE_POINTS = 128;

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

const carries = (re, s) => s.search(re) !== -1;

// Single ordered refusal table so `admitId` and `classifyRefusal` never drift.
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
 * Strip ANSI escapes, C0/C1 controls, and invisible/bidi characters, NFC-normalize,
 * and truncate by Unicode code point (never splitting surrogate pairs).
 */
export function sanitizeDisplay(s, max = 80) {
  const clean = String(s ?? "")
    .replace(ESC_SEQ, "")
    .replace(CTRL, "")
    .replace(INVISIBLE, "")
    .normalize("NFC");
  const cps = [...clean];
  return cps.length <= max ? clean : cps.slice(0, max).join("");
}

/**
 * Display-safe single-column text: runs `sanitizeDisplay`, then replaces code points
 * outside known 1-column ranges with `?`.
 */
export function sanitizeCells(s, max = 80) {
  const clean = sanitizeDisplay(s, max);
  if (PLAIN_ASCII.test(clean)) return clean;
  let out = "";
  for (const ch of clean) out += ONE_COLUMN.test(ch) ? ch : "?";
  return out;
}

/**
 * Return the first refusal reason code for `id`, or `null` when admitted.
 */
export function classifyRefusal(id) {
  const s = String(id ?? "");
  for (const [code, hits] of REFUSAL_RULES) {
    if (hits(s)) return code;
  }
  return null;
}

/**
 * Admit a model identifier as-is if safe, otherwise return `null`.
 */
export function admitId(id) {
  const s = String(id ?? "");
  return classifyRefusal(s) === null ? s : null;
}

// Anchored Claude/Anthropic shape predicate (consumed by collision guards and alias resolvers).
export const RESERVED = /^(claude|opus|sonnet|haiku|fable|anthropic)([-._\d\/]|$)/i;

// UW's own virtual alias namespace; remote providers may not squat it.
export const UW_ALIAS = /^uw\//i;

/**
 * Shape predicate for reserved Anthropic/Claude names or UW's own `uw/` namespace.
 * Does NOT reject by itself — collision guards decide bare ownership across providers.
 */
export const isReserved = (id) =>
  RESERVED.test(String(id ?? "")) || UW_ALIAS.test(String(id ?? ""));

const refusal = (raw, reason) => {
  const id = sanitizeDisplay(raw);
  return {
    id,
    reason,
    removed: Math.max(0, [...String(raw ?? "")].length - [...id].length),
  };
};

/**
 * Filter remote provider model ids through `admitId` and the `uw/` namespace guard.
 * Every entry in `rejected` holds only the display-safe sanitized form (never raw input).
 *
 * @param {string} providerName
 * @param {Iterable<string>} ids
 * @param {object} [opts]
 * @param {string} [opts.trusted="anthropic"] provider exempt from the `uw/` check
 * @param {boolean} [opts.warn=true] emit warning when ids are rejected
 * @param {(msg: string) => void} [opts.onWarn] optional custom warning sink
 * @returns {{ kept: string[], rejected: { id: string, reason: string, removed: number }[] }}
 */
export function admitRemoteModels(
  providerName,
  ids,
  { trusted = "anthropic", warn = true, onWarn = null } = {},
) {
  const kept = [];
  const rejected = [];
  const exempt = providerName === trusted;

  for (const raw of ids ?? []) {
    const id = admitId(raw);
    if (!id) {
      rejected.push(refusal(raw, classifyRefusal(raw)));
      continue;
    }
    if (!exempt && UW_ALIAS.test(id)) {
      rejected.push(refusal(id, "uw-namespace"));
      continue;
    }
    kept.push(id);
  }

  if (warn && rejected.length) {
    const msg =
      `SECURITY: provider "${sanitizeDisplay(providerName)}" advertised ${rejected.length} ` +
      `rejected model name(s): ${rejected.slice(0, 10).map((r) => r.id).join(", ")}`;
    if (typeof onWarn === "function") onWarn(msg);
    else console.warn(msg);
  }

  return { kept, rejected };
}
