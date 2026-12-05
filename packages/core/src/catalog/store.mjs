// Local catalog cache store (`$UW_HOME/catalog/models.json`, `schemaVersion: 2`).
//
// Reads, validates, indexes, saves atomically, and refreshes the public 3-feed
// catalog while preserving an existing valid cache if all network fetches fail.

import fs from "node:fs";
import path from "node:path";
import { writeAtomic, readJsonStrict } from "../util/atomic.mjs";
import { uwPaths } from "../config/paths.mjs";
import {
  CATALOG_SCHEMA_VERSION,
  PUBLIC_CATALOG_SOURCES,
  DEFAULT_FETCH_TIMEOUT_MS,
  buildPublicCatalog,
} from "./builder.mjs";

/**
 * Validate a parsed catalog document against `schemaVersion: 2`.
 */
export function assertCatalogSchema(doc) {
  if (!doc || typeof doc !== "object" || doc.schemaVersion !== CATALOG_SCHEMA_VERSION) {
    throw new Error(
      `catalog schema mismatch: expected schemaVersion ${CATALOG_SCHEMA_VERSION}, got ${doc?.schemaVersion}`,
    );
  }
  if (!Array.isArray(doc.models)) {
    throw new Error("catalog schema mismatch: expected models array");
  }
  return doc;
}

/**
 * Index a validated catalog document into `{ schemaVersion, generatedAt, models, byProvider, byAlias }`,
 * the exact shape expected by `buildJoinIndex`.
 */
export function indexCatalog(doc) {
  assertCatalogSchema(doc);
  const byProvider = new Map();
  const byAlias = new Map();

  for (const m of doc.models) {
    if (!m || typeof m !== "object" || !m.provider || !m.model) continue;
    if (!byProvider.has(m.provider)) byProvider.set(m.provider, []);
    byProvider.get(m.provider).push(m);
    for (const alias of m.aliases ?? []) {
      if (typeof alias === "string" && alias && !byAlias.has(alias)) {
        byAlias.set(alias, m);
      }
    }
  }

  return {
    schemaVersion: doc.schemaVersion,
    generatedAt: doc.generatedAt ?? null,
    generatedBy: doc.generatedBy ?? null,
    sources: Array.isArray(doc.sources) ? doc.sources : [],
    summary: doc.summary ?? null,
    models: doc.models,
    byProvider,
    byAlias,
  };
}

/**
 * Load and index a `schemaVersion: 2` catalog file from disk.
 */
export function loadCatalog(filePath = uwPaths().catalogModelsFile) {
  const doc = readJsonStrict(filePath);
  return indexCatalog(doc);
}

/**
 * Validate and atomically save a `schemaVersion: 2` catalog document to disk.
 */
export function saveCatalog(doc, filePath = uwPaths().catalogModelsFile) {
  assertCatalogSchema(doc);
  const target = path.resolve(filePath);
  writeAtomic(target, `${JSON.stringify(doc, null, 2)}\n`);
  return target;
}

function hasValidCatalogCache(filePath) {
  if (!fs.existsSync(filePath)) return false;
  try {
    assertCatalogSchema(readJsonStrict(filePath));
    return true;
  } catch {
    return false;
  }
}

/**
 * Fetch and merge the public catalog feeds and atomically update `destFile`.
 * When all feeds fail and `fallbackToExisting` is true, keeps any existing valid
 * cache untouched and returns `{ ok: false, keptExisting: true, path, errors }`.
 */
export async function refreshCatalog({
  destFile = uwPaths().catalogModelsFile,
  fetchImpl = globalThis.fetch,
  sources = PUBLIC_CATALOG_SOURCES,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  now = () => new Date(),
  fallbackToExisting = true,
} = {}) {
  const target = path.resolve(destFile);
  try {
    const catalog = await buildPublicCatalog({ fetchImpl, sources, timeoutMs, now });
    saveCatalog(catalog, target);
    const partialErrors = (catalog.sources ?? [])
      .filter((s) => s.status === "error")
      .map((s) => ({ source: s.id, url: s.url, error: s.error }));
    return {
      ok: true,
      keptExisting: false,
      path: target,
      modelCount: catalog.models.length,
      sources: catalog.sources,
      errors: partialErrors,
      catalog,
    };
  } catch (err) {
    const errors = Array.isArray(err?.errors)
      ? err.errors
      : [{ source: "catalog", error: String(err?.message ?? err) }];
    const keptExisting = Boolean(fallbackToExisting && hasValidCatalogCache(target));
    return {
      ok: false,
      keptExisting,
      path: target,
      errors,
    };
  }
}
