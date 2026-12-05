// Provider profile schema, wire-protocol normalization, extra-field validation,
// and curated public provider templates loader.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonStrict } from "../util/atomic.mjs";

export const CANONICAL_WIRES = Object.freeze([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]);

export const WIRE_ALIASES = Object.freeze({
  openai: "openai-completions",
  "openai-completions": "openai-completions",
  responses: "openai-responses",
  "openai-responses": "openai-responses",
  anthropic: "anthropic-messages",
  "anthropic-messages": "anthropic-messages",
  google: "google-generative-ai",
  gemini: "google-generative-ai",
  "google-generative-ai": "google-generative-ai",
});

/** Auth headers must never be stuffed into non-secret `extraHeaders` JSON files. */
export const AUTH_HEADER_RE = /^(authorization|x-api-key|x-goog-api-key|api-key|proxy-authorization)$/i;

export class ProviderValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ProviderValidationError";
    this.code = code;
  }
}

export function resolveWireProtocol(profile) {
  const wireApi =
    !profile?.wire && typeof profile?.wireApi === "string" && profile.wireApi.trim()
      ? profile.wireApi.trim().toLowerCase()
      : null;
  const raw = String(profile?.wire ?? wireApi ?? profile?.protocol ?? "openai-completions")
    .trim()
    .toLowerCase();
  const mapped = WIRE_ALIASES[raw];
  if (!mapped) {
    throw new ProviderValidationError(
      "E_PROVIDER_WIRE",
      `Unsupported wire protocol ${JSON.stringify(raw)} for provider ${profile?.provider ?? "(unknown)"}`,
    );
  }
  return mapped;
}

export function validateExtraFields(profile) {
  const label = profile?.provider ?? "(unknown)";
  if (profile?.extraHeaders !== undefined && profile.extraHeaders !== null) {
    if (typeof profile.extraHeaders !== "object" || Array.isArray(profile.extraHeaders)) {
      throw new ProviderValidationError("E_EXTRA_HEADERS", `${label}: extraHeaders must be a plain object`);
    }
    for (const [k, v] of Object.entries(profile.extraHeaders)) {
      if (AUTH_HEADER_RE.test(k)) {
        throw new ProviderValidationError(
          "E_AUTH_HEADER_FORBIDDEN",
          `${label}: auth header "${k}" is forbidden in extraHeaders (store secrets in the OS vault instead)`,
        );
      }
      if (typeof v !== "string") {
        throw new ProviderValidationError("E_EXTRA_HEADERS", `${label}: extraHeaders["${k}"] must be a string`);
      }
    }
  }
  if (profile?.extraBody !== undefined && profile.extraBody !== null) {
    if (typeof profile.extraBody !== "object" || Array.isArray(profile.extraBody)) {
      throw new ProviderValidationError("E_EXTRA_BODY", `${label}: extraBody must be a plain object`);
    }
  }
  if (profile?.maxTokensParam !== undefined && profile.maxTokensParam !== null) {
    if (typeof profile.maxTokensParam !== "string" || !profile.maxTokensParam.trim()) {
      throw new ProviderValidationError("E_MAX_TOKENS_PARAM", `${label}: maxTokensParam must be a non-empty string`);
    }
  }
  return true;
}

export function validateProviderProfile(profile) {
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    throw new ProviderValidationError("E_PROVIDER_INVALID", "Provider profile must be an object");
  }
  const provider = String(profile.provider ?? "").trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(provider)) {
    throw new ProviderValidationError("E_PROVIDER_NAME", `Invalid provider name: ${JSON.stringify(profile.provider)}`);
  }
  const baseUrl = String(profile.baseUrl ?? "").trim();
  let parsedUrl;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new ProviderValidationError("E_PROVIDER_URL", `${provider}: invalid baseUrl ${JSON.stringify(baseUrl)}`);
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new ProviderValidationError("E_PROVIDER_URL", `${provider}: baseUrl must use http(s)`);
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new ProviderValidationError("E_PROVIDER_URL", `${provider}: baseUrl must not embed credentials`);
  }

  const wire = resolveWireProtocol(profile);
  validateExtraFields(profile);

  return {
    ...profile,
    provider,
    baseUrl,
    wire,
  };
}

/**
 * Validate `catalogAs` alias links across a map/object/array of provider profiles:
 * no self-references, no unknown targets (unless referencing an external catalog provider),
 * and no circular chains.
 */
export function validateCatalogAs(providers) {
  const byName = new Map();
  if (Array.isArray(providers)) {
    for (const p of providers) if (p?.provider) byName.set(p.provider, p);
  } else if (providers && typeof providers === "object") {
    for (const [k, v] of Object.entries(providers)) byName.set(k, { provider: k, ...v });
  }

  for (const [name, p] of byName.entries()) {
    if (!p.catalogAs) continue;
    if (typeof p.catalogAs !== "string" || !p.catalogAs.trim()) {
      throw new ProviderValidationError("E_CATALOG_AS", `${name}: catalogAs must be a non-empty string`);
    }
    if (p.catalogAs === name) {
      throw new ProviderValidationError("E_CATALOG_AS_SELF", `${name}: catalogAs cannot reference itself`);
    }
    // Cycle detection across local provider profiles
    const seen = new Set([name]);
    let cur = p.catalogAs;
    while (cur && byName.has(cur)) {
      if (seen.has(cur)) {
        throw new ProviderValidationError("E_CATALOG_AS_CYCLE", `${name}: circular catalogAs chain involving "${cur}"`);
      }
      seen.add(cur);
      cur = byName.get(cur)?.catalogAs ?? null;
    }
  }
  return true;
}

const DEFAULT_TEMPLATES_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "templates",
  "providers",
  "index.json",
);

/**
 * Load the curated public provider templates shipped with UltimateWrap.
 */
export function loadProviderTemplates(templatesPath = DEFAULT_TEMPLATES_PATH) {
  const doc = readJsonStrict(templatesPath);
  if (!doc || !Array.isArray(doc.providers)) {
    throw new ProviderValidationError("E_TEMPLATES_INVALID", "Provider templates file must contain a providers array");
  }
  return doc;
}
