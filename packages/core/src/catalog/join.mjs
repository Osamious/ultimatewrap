// Pure catalog join ladder, pricing extraction, and context-window resolution.
//
// Matches a live `(provider, modelId)` pair against an indexed `schemaVersion: 2`
// public catalog without cross-provider bare-name false positives. A miss returns
// `null`, never a guess.

/**
 * Build the lookup maps required by `joinCatalogEntry`.
 * Accepts either an indexed catalog (`{ byProvider, byAlias }`) from `loadCatalog`
 * or a raw catalog document (`{ models }`).
 */
export function buildJoinIndex(catalog) {
  const byId = new Map();
  const byTail = new Map();
  const byIdLower = new Map();
  const byTailLower = new Map();
  const byAlias = new Map();
  const byAliasLower = new Map();

  const indexEntry = (e) => {
    if (!e || typeof e !== "object") return;
    if (typeof e.id === "string" && e.id) {
      if (!byId.has(e.id)) byId.set(e.id, e);
      const li = e.id.toLowerCase();
      if (!byIdLower.has(li)) byIdLower.set(li, e);
    }
    if (typeof e.model === "string" && e.model) {
      if (!byTail.has(e.model)) byTail.set(e.model, []);
      byTail.get(e.model).push(e);
      const lt = e.model.toLowerCase();
      if (!byTailLower.has(lt)) byTailLower.set(lt, []);
      byTailLower.get(lt).push(e);
    }
    if (Array.isArray(e.aliases)) {
      for (const alias of e.aliases) {
        if (typeof alias === "string" && alias && !byAlias.has(alias)) {
          byAlias.set(alias, e);
        }
      }
    }
  };

  if (catalog?.byProvider instanceof Map) {
    for (const entries of catalog.byProvider.values()) {
      for (const e of entries ?? []) indexEntry(e);
    }
  } else if (Array.isArray(catalog?.models)) {
    for (const e of catalog.models) indexEntry(e);
  }

  if (catalog?.byAlias instanceof Map) {
    for (const [alias, e] of catalog.byAlias) {
      if (typeof alias === "string" && alias && !byAlias.has(alias)) {
        byAlias.set(alias, e);
      }
    }
  }

  for (const [alias, e] of byAlias) {
    const la = String(alias).toLowerCase();
    if (!byAliasLower.has(la)) byAliasLower.set(la, e);
  }

  return { byId, byAlias, byTail, byIdLower, byAliasLower, byTailLower };
}

// Rung 2 normalizations: strip `models/` prefix, `:free`/`:batch` suffix, and `.` -> `-`.
function normalise(id) {
  let s = id;
  if (s.startsWith("models/")) s = s.slice("models/".length);
  s = s.replace(/:(free|batch)$/i, "");
  return s.replace(/\./g, "-");
}

// Rung 5 shape strips: leading `~+`, Fireworks resource path, trailing `[...]` context suffix.
function stripShapes(id) {
  let s = id.replace(/^~+/, "");
  s = s.replace(/^accounts\/[^/]+\/models\//, "");
  return s.replace(/\[[^\]]*\]$/, "");
}

// Resource-path heads that carry slashes but do NOT name a vendor.
export const NON_VENDOR_HEAD = /^(?:models\/|accounts\/[^/]+\/models\/)/;

// Bare-name guard: a key without a vendor prefix may only match `${provider}/${key}`.
export function isQualified(key) {
  if (NON_VENDOR_HEAD.test(key)) return false;
  return key.includes("/");
}

// Rungs 1-3: exact match (provider-scoped first, then global only when vendor-qualified).
function exact(index, provider, key, ci) {
  const byId = ci ? index.byIdLower : index.byId;
  const byAlias = ci ? index.byAliasLower : index.byAlias;
  const k = ci ? key.toLowerCase() : key;
  const p = ci ? provider.toLowerCase() : provider;
  const scoped = `${p}/${k}`;
  const hit = byId.get(scoped) ?? byAlias.get(scoped);
  if (hit) return hit;
  if (!isQualified(key)) return null;
  return byId.get(k) ?? byAlias.get(k) ?? null;
}

// Rung 4: vendor-qualified tail match with deterministic tie-breaking:
// caller's own provider -> vendor named in key -> catalog order.
function tail(index, provider, key, ci) {
  if (!isQualified(key)) return null;
  const t = key.slice(key.lastIndexOf("/") + 1);
  if (!t) return null;
  const vendor = key.slice(0, key.indexOf("/"));
  const bucket = (ci ? index.byTailLower : index.byTail).get(ci ? t.toLowerCase() : t);
  if (!bucket?.length) return null;
  const eq = ci
    ? (a, b) => a?.toLowerCase() === b.toLowerCase()
    : (a, b) => a === b;
  return (
    bucket.find((e) => eq(e.provider, provider)) ??
    bucket.find((e) => eq(e.provider, vendor)) ??
    bucket[0]
  );
}

/**
 * Join a live `(provider, id)` pair to its catalog entry, or `null`.
 *
 * Ladder order:
 *   1. exact (provider-scoped, then vendor-qualified global / alias)
 *   2. normalization (`models/`, `:free`/`:batch`, `.` -> `-`)
 *   3. case-insensitive (raw, then normalized)
 *   4. vendor-qualified tail (raw, normalized, case-insensitive)
 *   5. shape strip (`~`, `accounts/.../models/`, `[...]`) + recursive retry
 *
 * @param {object} index from `buildJoinIndex`
 * @param {string} provider live provider root
 * @param {string} id provider-listed model id
 * @returns {object|null}
 */
export function joinCatalogEntry(index, provider, id) {
  if (!index?.byId || typeof provider !== "string" || typeof id !== "string") return null;
  const p = provider.trim();
  const raw = id.trim();
  if (!p || !raw) return null;

  const norm = normalise(raw);
  const hit =
    exact(index, p, raw, false) ??
    exact(index, p, norm, false) ??
    exact(index, p, raw, true) ??
    exact(index, p, norm, true) ??
    tail(index, p, raw, false) ??
    tail(index, p, norm, false) ??
    tail(index, p, raw, true) ??
    tail(index, p, norm, true);
  if (hit) return hit;

  const stripped = stripShapes(raw);
  return stripped === raw ? null : joinCatalogEntry(index, p, stripped);
}

function readOfferPrices(offer) {
  if (!offer || typeof offer !== "object") return null;
  const p = offer.per1MTokens;
  if (p && Number.isFinite(Number(p.input)) && Number.isFinite(Number(p.output))) {
    return { in: Number(p.input), out: Number(p.output) };
  }
  if (
    offer.inputPerMillion != null &&
    offer.outputPerMillion != null &&
    Number.isFinite(Number(offer.inputPerMillion)) &&
    Number.isFinite(Number(offer.outputPerMillion))
  ) {
    return { in: Number(offer.inputPerMillion), out: Number(offer.outputPerMillion) };
  }
  return null;
}

/**
 * Extract `{ in, out }` USD per 1M tokens for `providerName` from a catalog entry's
 * `pricing.offers`. Never falls back to an unrelated host's offer when `providerName`
 * is specified. Supports both `per1MTokens.{input,output}` and `{inputPerMillion,outputPerMillion}`.
 *
 * @param {object|null|undefined} entry
 * @param {string|null} [providerName=null]
 * @returns {{ in: number, out: number }|null}
 */
export function priceOf(entry, providerName = null) {
  const offers = entry?.pricing?.offers;
  if (!Array.isArray(offers)) return null;

  if (providerName) {
    const mine = offers.find((o) => o?.provider === providerName && readOfferPrices(o) !== null);
    return mine ? readOfferPrices(mine) : null;
  }

  const usables = offers.map(readOfferPrices).filter(Boolean);
  return usables.length === 1 ? usables[0] : null;
}

/**
 * Whether any usable offer on the entry carries a non-zero price.
 * Used to distinguish a genuine `0/0` free tier (contrasting with a paid offer on the same
 * model) from an unpriced record encoded as `0/0`.
 *
 * @param {object|null|undefined} entry
 * @returns {boolean}
 */
export function hasPricedOffer(entry) {
  const offers = entry?.pricing?.offers;
  if (!Array.isArray(offers)) return false;
  return offers.some((o) => {
    const p = readOfferPrices(o);
    return p !== null && (p.in !== 0 || p.out !== 0);
  });
}

/**
 * Classify pricing tier for `(entry, providerName)` as `"free" | "paid" | "unknown"`.
 * All-zero offers without a contrasting priced offer stay `"unknown"`.
 */
export function inferPricingTier(entry, providerName = null) {
  const price = priceOf(entry, providerName);
  if (!price) return "unknown";
  if (price.in !== 0 || price.out !== 0) return "paid";
  return hasPricedOffer(entry) ? "free" : "unknown";
}

const FREE_SUFFIX_RE = /(?:^|[:\-/])free$/i;

/**
 * Whether a model ID carries an explicit `:free`, `-free`, `/free`, or bare `free` tail
 * (ignoring any trailing `[1m]` context suffix).
 */
export function isFreeSuffixed(id) {
  if (typeof id !== "string") return false;
  return FREE_SUFFIX_RE.test(id.replace(/\[1m\]$/i, ""));
}

/**
 * Whether a catalog entry produces text output (or declares no output modalities).
 * Non-text models (audio/image/embedding billed per unit) are never token-free.
 */
export function isTextOutput(entry) {
  const out = entry?.capabilities?.outputModalities ?? entry?.modalities?.output;
  return !Array.isArray(out) || out.length === 0 || out.includes("text");
}

/**
 * Compute the per-model pricing badge from catalog evidence and provider-vouched ID tails.
 * Returns one of the closed vocabulary values: `"FREE" | "FREE?" | "PLAN" | "PAID" | ""`.
 *
 * Provider vault key tier (`keyTier === "free"`) is intentionally NOT an input: it describes
 * an account's free-tier pool for policy routing, not whether an individual model is priced $0.
 */
export function badgeOf(
  entry,
  { cadence = "", planCovered = false, providerName = null, id = "", vouched = false } = {},
) {
  if (planCovered) return "PLAN";
  const p = priceOf(entry, providerName);
  if (!p) {
    return isFreeSuffixed(id) && isTextOutput(entry) && vouched ? "FREE?" : "";
  }
  if (p.in === 0 && p.out === 0) {
    if (!isTextOutput(entry)) return "";
    if (!hasPricedOffer(entry)) return isFreeSuffixed(id) ? "FREE?" : "";
    if (cadence === "recurring") return "FREE";
    if (cadence === "one-time" || cadence === "none") return "";
    return "FREE?";
  }
  return "PAID";
}

/**
 * Whether `limits.contextTokens` for this row is an OpenRouter multi-backend aggregate
 * "top provider" claim rather than a per-backend guarantee. Scoped strictly to
 * `provider === "openrouter"`.
 */
export function hasAggregateContextClaim(provider, entry) {
  if (String(provider ?? "").toLowerCase() !== "openrouter") return false;
  if (entry?.limits?.aggregateClaim === true) return true;
  const recs = entry?.sourceRecords;
  return Array.isArray(recs) && recs.some((r) => r?.metadata?.topProvider != null);
}

/**
 * Return `entry.limits.contextTokens`, withheld (`null`) when it is only an OpenRouter
 * aggregate claim for an OpenRouter row. Passes through `undefined` when absent.
 */
export function trustedContextTokens(provider, entry) {
  if (hasAggregateContextClaim(provider, entry)) return null;
  return entry?.limits?.contextTokens;
}

const AGGREGATE_LISTING_PROVIDERS = new Set(["openrouter"]);

/**
 * Resolve a row's context window: provider listing first, catalog only caps it when smaller
 * (including a catalog `0` for non-text models). Aggregate-listing providers keep the
 * catalog-only answer.
 */
export function resolvedContextTokens(provider, entry, listingCtx) {
  const bundle = trustedContextTokens(provider, entry);
  const listing =
    Number.isInteger(listingCtx) &&
    listingCtx > 0 &&
    !AGGREGATE_LISTING_PROVIDERS.has(String(provider ?? "").toLowerCase())
      ? listingCtx
      : null;
  if (listing === null) return bundle;
  return Number.isInteger(bundle) && bundle >= 0 && bundle < listing ? bundle : listing;
}
