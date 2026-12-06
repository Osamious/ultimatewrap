// Mine model ids a provider NAMES in its own responses (but does not list), then verify each with a real chat probe.
//
// Real cases: Inception's chat endpoint refuses `mercury-decide` with its whitelist ("Model must be one of the following:
// mercury, mercury-2, mercury-2.5, mercury-3, ...") while `/models` lists only mercury-3 and mercury-decide; Fanar answers
// `enum: Input should be 'Fanar', 'Fanar-Agentic', ...`. Stored bench messages are clipped (160 chars), so the miner
// re-calls one source model per provider to read the FULL refusal before extracting names.
import { getBenchRecord, benchKey, classifyHttpFailure, extractErrorMessage, BENCH_PROMPT } from "../bench/bench-data.mjs";

/** A response that enumerates model ids (worth mining). */
export const MENTION_SOURCE_RE =
  /\bone of the following\b|\binput should be '|\b(?:available|supported|valid|allowed) models?\s*(?:are|is|include|:)|\bdid you mean\s*[`'"]|\bplease use (?:model )?[`'"]?[A-Za-z][\w.:/@-]*\d[\w.:/@-]*[`'"]? (?:instead|or)\b/i;

const PLAUSIBLE_ID = /^[A-Za-z0-9][\w.:/@+-]{0,99}$/;
const STOP_WORDS = new Set(["and", "or", "the", "a", "an", "model", "models", "instead", "following", "use", "please", "etc", "none", "null", "true", "false"]);

function cleanToken(t) {
  let s = String(t ?? "").trim().replace(/^[\s`'"([{<]+|[\s`'")\]}>.,;:!?]+$/g, "");
  if (!s || s.endsWith("…") || s.endsWith("...")) return null;          // clipped by the provider or by us: never trust half an id
  if (!PLAUSIBLE_ID.test(s) || STOP_WORDS.has(s.toLowerCase())) return null;
  if (/^https?:/i.test(s) || /^\d+$/.test(s)) return null;
  return s;
}

/** Every model id a response text names, in order, de-duplicated. Pure. */
export function extractMentionedModels(text) {
  const s = String(text ?? "");
  const out = [];
  const push = (t) => { const c = cleanToken(t); if (c && !out.includes(c)) out.push(c); };
  const splitList = (list) => { for (const part of list.split(/\s*,\s*|\s+or\s+|\s+and\s+|\s*\|\s*/)) push(part); };
  // "Model must be one of the following: a, b, c" (stops at a quote/brace/bracket/newline: the end of the JSON string)
  for (const m of s.matchAll(/\bone of the following(?: models)?\s*[:\-]?\s*([^\n"}\]]+)/gi)) splitList(m[1]);
  // Pydantic enum: "Input should be 'a', 'b' or 'c'"
  for (const m of s.matchAll(/\binput should be ((?:\s*(?:,|or)?\s*'[^']+')+)/gi)) for (const q of m[1].matchAll(/'([^']+)'/g)) push(q[1]);
  // "Available models: a, b" / "supported models are [a, b]"
  for (const m of s.matchAll(/\b(?:available|supported|valid|allowed) models?\s*(?:are|is|include)?\s*:?\s*\[?([^\n\]}"]+)/gi)) splitList(m[1]);
  // "Did you mean 'x'?" / "Please use `x` instead"
  for (const m of s.matchAll(/\bdid you mean\s*[`'"]([^`'"]+)[`'"]/gi)) push(m[1]);
  for (const m of s.matchAll(/\bplease use (?:model )?[`'"]?([A-Za-z][\w.:/@-]*\d[\w.:/@-]*)[`'"]? (?:instead|or)\b/gi)) push(m[1]);
  return out;
}

const hasAnswer = (res) => Boolean(res?.ok && ((res.text && res.text.trim()) || (res.reasoningText && res.reasoningText.trim())));

/**
 * For each provider in `inventory` with a stored response that enumerates models, collect the named ids it does NOT
 * list, probe each once (a real chat request, 1024-token budget), and report which answer.
 *
 * Returns `{ providers: { [provider]: { sources, candidates, verified: [{id, preview, res}], rejected: [{id, status, message}] } } }`.
 * Nothing is written: the caller decides what to keep.
 */
export async function mineMentionedModels({
  store,
  inventory,
  extraModels = null,
  transport,
  resolveTarget,
  onlyProviders = null,
  maxCandidatesPerProvider = 40,
  timeoutMs = 45_000,
  verifyMaxTokens = 1024,
  log = null,
} = {}) {
  const models = Array.isArray(inventory?.models) ? inventory.models : [];
  const byProvider = new Map();
  for (const m of models) {
    if (onlyProviders && !onlyProviders.has(m.provider)) continue;
    if (!byProvider.has(m.provider)) byProvider.set(m.provider, []);
    byProvider.get(m.provider).push(m);
  }
  const result = { providers: {} };

  for (const [provider, rows] of byProvider) {
    const listedLower = new Set(rows.map((r) => r.model.toLowerCase()));
    for (const e of extraModels?.providers?.[provider] ?? []) listedLower.add(e.id.toLowerCase());
    const sources = rows.filter((r) => {
      const rec = getBenchRecord(store, benchKey(r.provider, r.model));
      return rec && rec.status !== "ok" && MENTION_SOURCE_RE.test(`${rec.message ?? ""} ${rec.preview ?? ""}`);
    }).slice(0, 2);
    if (sources.length === 0) continue;

    const names = [];
    const evidence = [];
    for (const src of sources) {
      const rec = getBenchRecord(store, benchKey(src.provider, src.model));
      const texts = [`${rec.message ?? ""}`];
      // The stored text is clipped: re-call the source once to read the provider's FULL refusal.
      try {
        const res = await transport.probeChat(await resolveTarget(src), { prompt: BENCH_PROMPT, maxTokens: 96 }, { timeoutMs });
        if (!res.ok && res.errorText) texts.push(String(res.errorText));
      } catch { /* the stored text still counts */ }
      for (const t of texts) {
        for (const id of extractMentionedModels(t)) if (!names.includes(id)) { names.push(id); evidence.push({ id, by: src.model, text: extractErrorMessage(t).slice(0, 200) }); }
      }
    }
    const candidates = names.filter((id) => !listedLower.has(id.toLowerCase())).slice(0, maxCandidatesPerProvider);
    const entry = { sources: sources.map((s) => s.model), candidates, verified: [], rejected: [] };
    result.providers[provider] = entry;
    log?.(`mine ${provider}: ${names.length} named, ${candidates.length} not listed (${candidates.join(", ") || "none"})`);

    const template = sources[0];
    for (const id of candidates) {
      const row = { ...template, model: id, bench: null, fidelity: null };
      let res;
      try {
        res = await transport.probeChat(await resolveTarget(row), { prompt: BENCH_PROMPT, maxTokens: verifyMaxTokens }, { timeoutMs });
      } catch (err) {
        res = { ok: false, httpStatus: null, errorText: String(err?.message ?? err) };
      }
      const ev = evidence.find((e) => e.id === id);
      if (hasAnswer(res)) {
        entry.verified.push({ id, preview: String(res.text || res.reasoningText).trim().slice(0, 80), mentionedBy: ev?.by ?? null, evidence: ev?.text ?? "", res });
        log?.(`  verified ${provider}/${id}: ${String(res.text || res.reasoningText).trim().slice(0, 60)}`);
      } else {
        const status = res.ok ? "empty" : res.timeout ? "timeout" : classifyHttpFailure(res.httpStatus, res.errorText);
        const message = res.ok ? "HTTP 200 but no text" : extractErrorMessage(res.errorText) || `HTTP ${res.httpStatus ?? "network error"}`;
        entry.rejected.push({ id, status, message: message.slice(0, 200) });
        log?.(`  rejected ${provider}/${id}: ${status} ${message.slice(0, 80)}`);
      }
    }
  }
  return result;
}
