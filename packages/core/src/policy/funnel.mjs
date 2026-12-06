// Harness-neutral pure eligibility funnel, sibling context inference, and
// candidate ranking for model routing and subagent selection.
//
// Zero I/O and zero harness coupling — operates purely on canonical inventory
// records and policy toggles.
import { freeScopeOf, isExcludedTier, isProvenanceVerified } from "../catalog/tiers.mjs";

/** Pool aliases whose underlying model changes dynamically (neither lend nor borrow context). */
export const POOL_ALIAS_RE = /(^|\/)(auto|router|default|free|copilot-fusion)$/i;

/** Free tag delimited by `:`, `/`, `_`, `.`, `-` or string boundaries on the bare model id. */
export const FREE_TAG = /(^|[:/_.-])free($|[:/_.-])/i;

export const SELECTOR_MAX = 160;
export const SELECTOR_RE = new RegExp(`^[A-Za-z0-9_./:@+~-]{1,${SELECTOR_MAX}}$`);
export const SUBSTITUTE_FLOOR = 128000;
export const ONE_M = 1000000;

export const CTX_FLOORS = Object.freeze({
  "128k": 128000,
  "200k": 200000,
  "256k": 256000,
  "512k": 512000,
  "1m": ONE_M,
});
export const CTX_PREFERS = Object.freeze({
  "prefer-256k": 256000,
  "prefer-512k": 512000,
  "prefer-1m": ONE_M,
});
export const CTX_VALUES = Object.freeze([
  "any",
  ...Object.keys(CTX_FLOORS),
  ...Object.keys(CTX_PREFERS),
]);
export const CTX_CLASS_FLOORS = Object.freeze([
  [ONE_M, "1M"],
  [512000, "512k"],
  [256000, "256k"],
  [200000, "200k"],
  [SUBSTITUTE_FLOOR, "128k"],
]);

export const ctxSpec = (ctx) => ({
  hard: Object.hasOwn(CTX_FLOORS, ctx) ? CTX_FLOORS[ctx] : 0,
  prefer: Object.hasOwn(CTX_PREFERS, ctx) ? CTX_PREFERS[ctx] : 0,
});
export const hintCapOf = (ctx) => Math.max(SUBSTITUTE_FLOOR, ctxSpec(ctx).hard);
export const ctxClassOf = (c) => {
  const i = CTX_CLASS_FLOORS.findIndex(([v]) => c >= v);
  return i < 0 ? CTX_CLASS_FLOORS.length : i;
};
export const ctxLabel = (ctx) => (ctx === "1m" ? "1M" : ctx);

const NON_AGENT_RE =
  /(^|[^a-z])(safety|safeguard|(nemo|ass)?guard|embed[a-z]*|rerank|reranker|ocr|lora|moderation|transcribe|nvclip|melotts|sentence-transformers|image|imagen|translate|translation|search|deepsearch)($|[^a-z])|(^|[^a-z0-9])(asr|tts|whisper|clip|colbert|bge|e5)($|[^a-z0-9])/i;
const TINY_B_RE = /(^|[-_/:@])(\d+(?:\.\d+)?)b($|[-_/:@])/gi;
export const TINY_MODEL_B = 4;

export const REFUSAL_REMOVED_RE = /abliterat|uncensor|unfilter|jailbreak|heretic/i;
const judged = (x) =>
  x
    .normalize("NFKC")
    .replace(
      /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0]/gu,
      "",
    );

export function refusalRemovedReason(...names) {
  for (const x of names) {
    if (typeof x === "string" && REFUSAL_REMOVED_RE.test(judged(x))) return "refusal-removed";
  }
  return null;
}

export function nonAgentReason(bare) {
  const id = String(bare);
  if (NON_AGENT_RE.test(id)) return "non-agent-model";
  for (const m of id.matchAll(TINY_B_RE)) {
    if (Number(m[2]) < TINY_MODEL_B) return "non-agent-model";
  }
  return null;
}

export const PREMIUM_RULE = Object.freeze({
  families: Object.freeze(["opus", "fable"]),
  outUsdPerM: 20,
});
export const FREE_SCOPES = Object.freeze(["models", "providers", "providers+deposit"]);
export const SCOPE_NAMES = Object.freeze({
  models: "free models",
  providers: "free providers",
  "providers+deposit": "free providers + deposit",
});
export const DEFAULT_MIN_SET = 3;
export const SUBSTITUTE_K = 3;

const FAMILY_RE = new RegExp(`(^|[^a-z])(${PREMIUM_RULE.families.join("|")})([^a-z]|$)`, "i");
const OPUS_MT = /(^|[^a-z])opus-mt(?=[^a-z]|$)/gi;

const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

export const stripOneM = (id) => String(id).replace(/\[1m\]$/i, "");

export const providerOf = (sel) => {
  const s = String(sel);
  const i = s.indexOf("/");
  return i < 0 ? s : s.slice(0, i);
};

/**
 * Normalize a bare model id into its cross-provider sibling identity key
 * (strips `[1m]`, `@region`, `:free`/`-free`, and trailing date stamps).
 */
export const nameKey = (bare) =>
  String(bare)
    .split("/")
    .pop()
    .toLowerCase()
    .replace(/\[1m\]$/, "")
    .replace(/@[a-z]{2,6}$/, "")
    .replace(/[:_-]free$/, "")
    .replace(/[-_]?(\d{4}-\d{2}-\d{2}|\d{8})$/, "");

export const vendorOf = (bare) => String(bare).toLowerCase().split("/").slice(0, -1).join("/");

/** Re-upload namespaces where matching file names do not prove identical models. */
export const REUPLOAD = /^(community|users?|hf|huggingface|uploads?)$/i;

export function fnv1a32(str) {
  let h = 2166136261;
  for (const b of new TextEncoder().encode(String(str))) {
    h ^= b;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export function priceText(pin, pout) {
  const a = num(pin);
  const b = num(pout);
  if (a === null && b === null) return "$?";
  if (a === 0 && b === 0) return "free";
  const fmt = (v) => (v === null ? "?" : `$${Number(v.toFixed(4))}`);
  return `${fmt(a)}/${fmt(b)}`;
}

export const priceSum = (pin, pout) => {
  const a = num(pin);
  const b = num(pout);
  return a === null && b === null ? null : (a ?? 0) + (b ?? 0);
};

export const isPremium = (bareId, pout) =>
  FAMILY_RE.test(String(bareId).replace(OPUS_MT, "$1")) ||
  (num(pout) !== null && num(pout) >= PREMIUM_RULE.outUsdPerM);

export function toolEligible(tier, unverified = "allow-warn", pinned = false) {
  if (tier === "x") return false;
  if (tier === "v") return true;
  if (pinned) return true;
  if (unverified === "pin-only") return false;
  if (unverified === "allow-t") return tier === "t";
  return true;
}

/**
 * Infer a floor-only context prior (clamped to `SUBSTITUTE_FLOOR = 128k`) for
 * models with unknown context using the smallest known context among same-name,
 * compatible-vendor siblings. Pool aliases and re-upload namespaces never lend
 * or borrow.
 */
export function inferSiblingContexts(groups) {
  const canInfer = (g) =>
    !POOL_ALIAS_RE.test(g.bare) &&
    !String(g.bare)
      .split("/")
      .slice(0, -1)
      .some((seg) => REUPLOAD.test(seg));

  const byName = new Map();
  for (const g of groups) {
    if (!canInfer(g)) continue;
    const k = nameKey(g.bare);
    let bucket = byName.get(k);
    if (!bucket) {
      bucket = [];
      byName.set(k, bucket);
    }
    bucket.push(g);
  }

  for (const sibs of byName.values()) {
    if (sibs.length < 2) continue;
    for (const g of sibs) {
      if (g.ctxMeasured > 0) continue;
      const vg = vendorOf(g.bare);
      const known = sibs
        .filter((x) => x !== g && x.ctxMeasured > 0 && (!vg || !vendorOf(x.bare) || vendorOf(x.bare) === vg))
        .map((x) => x.ctxMeasured);
      if (known.length > 0) {
        g.ctxInferred = Math.min(SUBSTITUTE_FLOOR, Math.min(...known));
      }
    }
  }
  return groups;
}

function isChatRecord(rec) {
  const outMods = rec?.capabilities?.outputModalities;
  if (Array.isArray(outMods) && outMods.length > 0) {
    return outMods.includes("text");
  }
  if (rec?.outputKind === "nontext") return false;
  return true;
}

function resolveToolTier(rec) {
  const ft = rec?.fidelity?.tier;
  if (ft === "v" || ft === "pass") return "v";
  if (ft === "t") return "t";
  if (ft === "x" || ft === "fail" || ft === "no-tool-call" || ft === "bad-args") return "x";
  if (isProvenanceVerified(rec?.keyTier)) return "v";
  if (rec?.capabilities?.toolCalling === true) return "t";
  if (rec?.capabilities?.toolCalling === false) return "x";
  return "u";
}

function isFreeEligible(g, freeScope) {
  const freeModel = g.badgeFree || FREE_TAG.test(g.bare) || (g.pin === 0 && g.pout === 0);
  if (freeScope === "models") return freeModel;
  const scope = freeScopeOf(g.keyTier);
  if (freeScope === "providers") return scope === "providers" || freeModel;
  if (freeScope === "providers+deposit") return scope === "providers" || scope === "deposit" || freeModel;
  return freeModel;
}

const TOOL_RANK = { v: 0, t: 1, u: 2 };

/**
 * Run the pure eligibility funnel and ranking over canonical inventory records.
 */
export function runPolicyFunnel(
  records = [],
  toggles = {},
) {
  const T = {
    source: "same-provider",
    mode: "dynamic",
    freeScope: "providers",
    ctx: "any",
    unverified: "allow-warn",
    allow: [],
    minSet: DEFAULT_MIN_SET,
    ...toggles,
  };
  const allow = new Set(T.allow ?? []);
  const spec = ctxSpec(T.ctx);

  const counts = {
    universe: 0,
    chatCapable: 0,
    collapsed: 0,
    idRejected: 0,
    refusalRemoved: 0,
    nonAgent: 0,
    excludedTier: 0,
    manualOnly: 0,
    unhealthyExcluded: 0,
    toolsExcluded: 0,
    scopeExcluded: 0,
    ctxExcluded: 0,
    eligible: 0,
  };
  const dropped = new Map();
  const groupMap = new Map();

  for (const rec of records) {
    if (!rec || !rec.provider || !rec.model) continue;
    counts.universe += 1;
    const provider = String(rec.provider);
    const rawId = String(rec.model);
    const bare = stripOneM(rawId);
    const selector = `${provider}/${bare}`;

    if (isExcludedTier(rec.keyTier)) {
      counts.excludedTier += 1;
      dropped.set(selector, "excluded-tier");
      continue;
    }
    // Manual-pick-only provider (providers.json `autoRoute: false`, an owner decision): never
    // auto-routed -- no subagent allowlist/default, no failover candidate, no default model.
    // Unconditional, like an excluded tier: an `allow` pin does not override it. The provider
    // stays listed and pickable in every model menu; only automatic selection skips it.
    if (rec.autoRoute === false) {
      counts.manualOnly += 1;
      dropped.set(selector, "manual-only");
      continue;
    }
    if (!isChatRecord(rec)) {
      dropped.set(selector, "not-chat-capable");
      continue;
    }
    counts.chatCapable += 1;

    if (refusalRemovedReason(bare, rec.displayName)) {
      counts.refusalRemoved += 1;
      dropped.set(selector, "refusal-removed");
      continue;
    }
    if (nonAgentReason(bare)) {
      counts.nonAgent += 1;
      dropped.set(selector, "non-agent-model");
      continue;
    }
    if (POOL_ALIAS_RE.test(bare) && !allow.has(selector)) {
      counts.nonAgent += 1;
      dropped.set(selector, "pool-alias");
      continue;
    }
    if (!SELECTOR_RE.test(selector)) {
      counts.idRejected += 1;
      dropped.set(selector, "id-rejected");
      continue;
    }

    let g = groupMap.get(selector);
    if (!g) {
      g = {
        selector,
        provider,
        bare,
        keyTier: rec.keyTier ?? null,
        ctxMeasured: 0,
        ctxInferred: 0,
        tag1m: false,
        pin: num(rec?.pricing?.inputPerMillion),
        pout: num(rec?.pricing?.outputPerMillion),
        badgeFree:
          rec?.pricing?.free === true ||
          rec?.pricing?.badge === "FREE" ||
          rec?.pricing?.badge === "FREE?",
        toolTier: resolveToolTier(rec),
        benchStatus: rec?.bench?.primary?.status ?? rec?.bench?.status ?? null,
        ttftMs: num(rec?.health?.ttftMs ?? rec?.bench?.primary?.ttftMs ?? rec?.bench?.ttftMs),
        healthStatus: rec?.health?.providerStatus ?? "ok",
        modelHealthStatus: rec?.health?.modelStatus ?? "unknown",
        cooldownUntil: rec?.health?.cooldownUntil ?? null,
      };
      groupMap.set(selector, g);
    }

    const c = num(rec.contextWindow) ?? 0;
    if (c > g.ctxMeasured) g.ctxMeasured = c;
    if (bare !== rawId) {
      g.tag1m = true;
      if (ONE_M > g.ctxMeasured) g.ctxMeasured = ONE_M;
    }
  }

  const groups = Array.from(groupMap.values());
  counts.collapsed = groups.length;
  inferSiblingContexts(groups);

  // Default / Off mode delegates subagent model selection to the harness itself
  // without UW substitution.
  if (T.mode === "default") {
    return {
      toggles: T,
      counts,
      eligible: [],
      byProvider: Object.create(null),
      dropped: Object.fromEntries(dropped),
      belowMinSet: false,
    };
  }

  const eligible = [];
  for (const g of groups) {
    const pinned = allow.has(g.selector);
    const effectiveCtx = g.ctxMeasured > 0 ? g.ctxMeasured : g.ctxInferred;
    g.effectiveCtx = effectiveCtx;

    // Exclude definitively broken bench states (gone / auth / pay / empty) unless pinned? No, gone is dead.
    if (g.benchStatus === "gone" || g.benchStatus === "auth" || g.benchStatus === "pay") {
      counts.unhealthyExcluded += 1;
      dropped.set(g.selector, `bench-${g.benchStatus}`);
      continue;
    }
    if (g.healthStatus === "dead" || g.healthStatus === "auth") {
      counts.unhealthyExcluded += 1;
      dropped.set(g.selector, `health-${g.healthStatus}`);
      continue;
    }
    if (
      g.modelHealthStatus === "gone" ||
      g.modelHealthStatus === "dead" ||
      g.modelHealthStatus === "auth" ||
      g.modelHealthStatus === "pay"
    ) {
      counts.unhealthyExcluded += 1;
      dropped.set(g.selector, `model-health-${g.modelHealthStatus}`);
      continue;
    }
    if (!toolEligible(g.toolTier, T.unverified, pinned)) {
      counts.toolsExcluded += 1;
      dropped.set(g.selector, `tool-tier-${g.toolTier}`);
      continue;
    }
    if (T.mode === "free" && !pinned && !isFreeEligible(g, T.freeScope)) {
      counts.scopeExcluded += 1;
      dropped.set(g.selector, "not-in-free-scope");
      continue;
    }
    if (spec.hard > 0 && effectiveCtx < spec.hard) {
      counts.ctxExcluded += 1;
      dropped.set(g.selector, `ctx-below-${T.ctx}`);
      continue;
    }
    eligible.push(g);
  }

  eligible.sort((a, b) => {
    const trA = TOOL_RANK[a.toolTier] ?? 3;
    const trB = TOOL_RANK[b.toolTier] ?? 3;
    if (trA !== trB) return trA - trB;

    const okA =
      (a.benchStatus === "ok" || a.modelHealthStatus === "ok") &&
      a.healthStatus === "ok" &&
      a.modelHealthStatus !== "degraded" &&
      a.modelHealthStatus !== "rate"
        ? 0
        : 1;
    const okB =
      (b.benchStatus === "ok" || b.modelHealthStatus === "ok") &&
      b.healthStatus === "ok" &&
      b.modelHealthStatus !== "degraded" &&
      b.modelHealthStatus !== "rate"
        ? 0
        : 1;
    if (okA !== okB) return okA - okB;

    if (spec.prefer > 0) {
      const pA = a.effectiveCtx >= spec.prefer ? 0 : 1;
      const pB = b.effectiveCtx >= spec.prefer ? 0 : 1;
      if (pA !== pB) return pA - pB;
    }

    const prA = priceSum(a.pin, a.pout);
    const prB = priceSum(b.pin, b.pout);
    const freeA = prA === 0 || a.badgeFree ? 0 : prA !== null ? 1 : 2;
    const freeB = prB === 0 || b.badgeFree ? 0 : prB !== null ? 1 : 2;
    if (freeA !== freeB) return freeA - freeB;

    const ccA = ctxClassOf(a.effectiveCtx);
    const ccB = ctxClassOf(b.effectiveCtx);
    if (ccA !== ccB) return ccA - ccB;

    const ttA = a.ttftMs ?? Number.POSITIVE_INFINITY;
    const ttB = b.ttftMs ?? Number.POSITIVE_INFINITY;
    if (ttA !== ttB) return ttA - ttB;

    if (prA !== null && prB !== null && prA !== prB) return prA - prB;
    return a.selector.localeCompare(b.selector);
  });

  counts.eligible = eligible.length;

  const byProvider = Object.create(null);
  for (const item of eligible) {
    if (!byProvider[item.provider]) byProvider[item.provider] = [];
    byProvider[item.provider].push(item);
  }

  return {
    toggles: T,
    counts,
    eligible,
    byProvider,
    dropped: Object.fromEntries(dropped),
    belowMinSet: eligible.length < T.minSet,
  };
}

export const funnel = runPolicyFunnel;
