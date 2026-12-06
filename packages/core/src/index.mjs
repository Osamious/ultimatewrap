// @uw/core unified entrypoint — zero third-party dependencies, zero harness coupling.
export const CORE_VERSION = "0.1.0";

export * as util from "./util/index.mjs";
export * as config from "./config/index.mjs";
export * as vault from "./vault/index.mjs";
export * as catalog from "./catalog/index.mjs";
export * as discovery from "./discovery/index.mjs";
export * as bench from "./bench/index.mjs";
export * as health from "./health/index.mjs";
export * as inventory from "./inventory/index.mjs";
export * as policy from "./policy/index.mjs";
export * as extensions from "./extensions/index.mjs";
export * as migrate from "./migrate/index.mjs";

export * from "./util/index.mjs";
export * from "./config/index.mjs";
export * from "./vault/index.mjs";
export * from "./discovery/index.mjs";
export * from "./bench/index.mjs";
export * from "./health/index.mjs";
export * from "./inventory/index.mjs";
export * from "./policy/index.mjs";
export * from "./extensions/index.mjs";
export * from "./migrate/index.mjs";

// Re-export catalog symbols excluding the 4 display-sanitization helpers already exported by `./util/index.mjs`.
export {
  CATALOG_SCHEMA_VERSION,
  CATALOG_GENERATOR,
  DEFAULT_FETCH_TIMEOUT_MS,
  PUBLIC_CATALOG_SOURCES,
  normalizeModelsDev,
  normalizeLiteLlm,
  normalizeOpenRouter,
  mergeCatalogRecords,
  buildPublicCatalog,
  assertCatalogSchema,
  indexCatalog,
  loadCatalog,
  saveCatalog,
  refreshCatalog,
  NON_VENDOR_HEAD,
  isQualified,
  buildJoinIndex,
  joinCatalogEntry,
  priceOf,
  hasPricedOffer,
  inferPricingTier,
  isFreeSuffixed,
  isTextOutput,
  badgeOf,
  hasAggregateContextClaim,
  trustedContextTokens,
  resolvedContextTokens,
  RESERVED,
  UW_ALIAS,
  isReserved,
  admitRemoteModels,
  MODALITY_WORDS,
  MODALITY_SRCS,
  MODALITY_COLOURS,
  outputKindOf,
  outputModalityOf,
  modalityWord,
  modalityFromId,
  modalityFromMessage,
  resolveOutputModality,
  TIERS,
  isTier,
  tierList,
  freeScopeOf,
  isExcludedTier,
  isProvenanceVerified,
  RELAY_BUCKET,
  RELAY_TIER,
  RELAY_TIER_WORD,
  RELAY_KEY_ID,
} from "./catalog/index.mjs";
