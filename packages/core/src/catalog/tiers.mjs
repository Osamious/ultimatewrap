// Key tier vocabulary as pure immutable data.
//
// `freeScope`:
//   "providers" -> every working model of the provider is eligible for free-provider scopes
//   "deposit"   -> only free-tagged working models are eligible for free+deposit scopes
//   null        -> not in any free scope
// `excluded`: skipped by routing and benchmarking (`management` keys)
// `provenanceVerified`: capability verified by subscription/relay provenance rather than probe

export const TIERS = Object.freeze({
  "free":         Object.freeze({ freeScope: "providers", excluded: false, provenanceVerified: false }),
  "free-deposit": Object.freeze({ freeScope: "deposit",   excluded: false, provenanceVerified: false }),
  "paid":         Object.freeze({ freeScope: "deposit",   excluded: false, provenanceVerified: false }),
  "sub":          Object.freeze({ freeScope: null,        excluded: false, provenanceVerified: true }),
  "management":   Object.freeze({ freeScope: null,        excluded: true,  provenanceVerified: false }),
});

export const isTier = (t) => typeof t === "string" && Object.hasOwn(TIERS, t);
export const tierList = () => Object.keys(TIERS);
export const freeScopeOf = (t) => (isTier(t) ? TIERS[t].freeScope : undefined);
export const isExcludedTier = (t) => isTier(t) && TIERS[t].excluded;
export const isProvenanceVerified = (t) => isTier(t) && TIERS[t].provenanceVerified;

export const RELAY_BUCKET = "relay";
export const RELAY_TIER = "sub";
export const RELAY_TIER_WORD = "subscription";
export const RELAY_KEY_ID = `${RELAY_BUCKET}.anthropic.${RELAY_TIER}`;
