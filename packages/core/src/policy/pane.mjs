// Redesigned, pure, zero-I/O Subagent Policy Pane for UltimateWrap.
//
// Features:
//   - Harness tabs (`dsh`, `ccr`, etc.) with per-tab dirty badges and live status
//   - 1-click Quick Setup presets (`Free+1M`, `Free`, `Tagged`, `Best`, `Same Prov`, `Off`)
//   - Plain-English settings that hide irrelevant controls automatically
//   - Collapsible Advanced section (enforcement, untested tool tier, min model floor)
//   - Contextual hint for the focused row + 2-line live Impact preview with top pick
//   - Single-step confirmation screen with plain-English diff & impact delta
//
// Pure API (usable by CLI commands, terminal pickers, or TUI embeds):
//   state = initPolicyPane({ policies, explicit, activeHarness, inventory, evaluate })
//   { state, action } = policyPaneKey(state, rawKey, { evaluate })
//   state = policyPaneSaved(state, { ok, harness, policy, message })
//   lines = renderPolicyPane(state, { width, ascii, tone })
import { sanitizeCells } from "../util/sanitize.mjs";
import { runPolicyFunnel } from "./funnel.mjs";
import {
  OWNER_DEFAULTS,
  POLICY_PRESETS,
  VALID_POLICY_HARNESSES,
  defaultHarnessPolicy,
  detectPolicyPreset,
  applyPolicyPreset,
  getPolicyPreset,
  validateOwner,
} from "./compiler.mjs";

export const PANE_FRAME_MIN = 72;
export const PANE_FRAME_MAX = 96;

export const PANE_HARNESS_META = Object.freeze({
  dsh: Object.freeze({
    id: "dsh",
    label: "DeepSeek Harness",
    shortLabel: "DSH",
    showEnforcementInMain: false,
  }),
  ccr: Object.freeze({
    id: "ccr",
    label: "Claude Code (CCR)",
    shortLabel: "CCR",
    showEnforcementInMain: true,
  }),
});

export function harnessMeta(id) {
  return (
    PANE_HARNESS_META[id] ?? {
      id: String(id),
      label: String(id).toUpperCase(),
      shortLabel: String(id).toUpperCase(),
      showEnforcementInMain: false,
    }
  );
}

const MODE_OPTIONS = Object.freeze([
  { value: "default", label: "Off", hint: "Let the harness choose subagent models itself (no UW substitution)." },
  { value: "free", label: "Free only", hint: "Route subagents only to free models or free-tier providers." },
  { value: "dynamic", label: "Best available", hint: "Pick the top healthy model across allowed providers (free or paid)." },
  { value: "inherit", label: "Match main", hint: "Keep subagents on the same model as your main session." },
]);

const SOURCE_OPTIONS = Object.freeze([
  { value: "all-providers", label: "All providers", hint: "Allow subagents to route across any configured provider." },
  { value: "same-provider", label: "Same as main", hint: "Restrict subagents to the provider running your main model." },
]);

const FREE_SCOPE_OPTIONS = Object.freeze([
  { value: "providers", label: "Free providers", hint: "Any model on providers whose key tier is free." },
  { value: "models", label: "Free-tagged only", hint: "Strict zero-cost: only models explicitly marked free." },
  { value: "providers+deposit", label: "Free + deposit", hint: "Free providers plus providers with a prepaid deposit balance." },
]);

const CTX_SIMPLE_OPTIONS = Object.freeze([
  { value: "any", label: "Any", hint: "No context window minimum." },
  { value: "128k", label: "128k+", hint: "Require at least 128k context window." },
  { value: "256k", label: "256k+", hint: "Require at least 256k context window." },
  { value: "prefer-256k", label: "Prefer 256k", hint: "Rank 256k+ models first without excluding smaller ones." },
  { value: "prefer-1m", label: "Prefer 1M", hint: "Rank 1M-context models first without excluding smaller ones." },
]);

const CTX_ALL_OPTIONS = Object.freeze([
  { value: "any", label: "Any", hint: "No context window minimum." },
  { value: "128k", label: "128k+", hint: "Require at least 128k context window." },
  { value: "200k", label: "200k+", hint: "Require at least 200k context window." },
  { value: "256k", label: "256k+", hint: "Require at least 256k context window." },
  { value: "512k", label: "512k+", hint: "Require at least 512k context window." },
  { value: "1m", label: "1M+", hint: "Require a full 1M context window." },
  { value: "prefer-256k", label: "Prefer 256k", hint: "Rank 256k+ models first without excluding smaller ones." },
  { value: "prefer-512k", label: "Prefer 512k", hint: "Rank 512k+ models first without excluding smaller ones." },
  { value: "prefer-1m", label: "Prefer 1M", hint: "Rank 1M-context models first without excluding smaller ones." },
]);

const ENFORCE_OPTIONS = Object.freeze([
  { value: "shadow", label: "Shadow (log only)", hint: "Observe what UW would route without changing live subagents." },
  { value: "enforce", label: "Enforce (active)", hint: "Actively route subagents according to this policy." },
]);

const UNVERIFIED_OPTIONS = Object.freeze([
  { value: "allow-warn", label: "Allow (warn)", hint: "Include untested models (ranked below tool-verified ones)." },
  { value: "allow-t", label: "Basic+ only", hint: "Require at least basic tool-calling verification." },
  { value: "pin-only", label: "Verified / pinned", hint: "Allow only fully tool-verified or explicitly pinned models." },
]);

const FIELD_LABELS = Object.freeze({
  preset: "Quick setup",
  mode: "Models",
  source: "Providers",
  freeScope: "Free pool",
  ctx: "Context",
  enforce: "Enforcement",
  unverified: "Untested tools",
  minSet: "Min models",
});

const fmt = (n) =>
  Number.isFinite(n) ? String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",") : "?";
const clean = (s, max = 90) => sanitizeCells(String(s ?? ""), max);

function optionLabel(options, value) {
  return options.find((o) => o.value === value)?.label ?? String(value ?? "");
}

function optionHint(options, value) {
  return options.find((o) => o.value === value)?.hint ?? "";
}

export function formatPolicyFieldValue(field, value) {
  if (field === "mode") return optionLabel(MODE_OPTIONS, value);
  if (field === "source") return optionLabel(SOURCE_OPTIONS, value);
  if (field === "freeScope") return optionLabel(FREE_SCOPE_OPTIONS, value);
  if (field === "ctx") return optionLabel(CTX_ALL_OPTIONS, value);
  if (field === "enforce") return optionLabel(ENFORCE_OPTIONS, value);
  if (field === "unverified") return optionLabel(UNVERIFIED_OPTIONS, value);
  return String(value ?? "");
}

/**
 * Evaluate a policy against canonical inventory models into a concise,
 * user-friendly impact summary for the Policy Pane.
 */
export function summarizePaneImpact(inventory, policy) {
  const models = Array.isArray(inventory)
    ? inventory
    : Array.isArray(inventory?.models)
      ? inventory.models
      : [];
  const validated = validateOwner(policy ?? OWNER_DEFAULTS, { allowHarnesses: false });

  if (validated.mode === "default") {
    return {
      ok: true,
      mode: "default",
      eligible: 0,
      providers: 0,
      verified: 0,
      basic: 0,
      untested: 0,
      freeCount: 0,
      paidCount: 0,
      ctx1mCount: 0,
      topModels: [],
      belowMinSet: false,
      warning: null,
    };
  }

  const res = runPolicyFunnel(models, validated);
  const eligible = res.eligible ?? [];
  const providers = Object.keys(res.byProvider ?? {}).length;
  let verified = 0;
  let basic = 0;
  let untested = 0;
  let freeCount = 0;
  let paidCount = 0;
  let ctx1mCount = 0;

  for (const item of eligible) {
    if (item.toolTier === "v") verified += 1;
    else if (item.toolTier === "t") basic += 1;
    else untested += 1;

    const isFree = item.badgeFree || (item.pin === 0 && item.pout === 0);
    if (isFree) freeCount += 1;
    else paidCount += 1;

    if ((item.effectiveCtx ?? 0) >= 1_000_000) ctx1mCount += 1;
  }

  let warning = null;
  if (eligible.length === 0) {
    warning = "No models match these settings — broaden Free pool, Context, or Models before saving.";
  } else if (res.belowMinSet) {
    warning = `Only ${eligible.length} model(s) match (below your minimum of ${validated.minSet}).`;
  }

  return {
    ok: true,
    mode: validated.mode,
    eligible: eligible.length,
    providers,
    verified,
    basic,
    untested,
    freeCount,
    paidCount,
    ctx1mCount,
    topModels: eligible.slice(0, 3).map((e) => e.selector),
    belowMinSet: Boolean(res.belowMinSet),
    warning,
  };
}

/**
 * Create a memoized impact evaluator from canonical inventory records.
 */
export function createInventoryEvaluator(inventory) {
  const cache = new Map();
  return (_harness, policy) => {
    const key = [
      policy.mode,
      policy.source,
      policy.mode === "free" ? policy.freeScope : "",
      policy.ctx,
      policy.unverified,
      policy.minSet,
      Array.isArray(policy.allow) ? policy.allow.join(",") : "",
    ].join("|");
    if (cache.has(key)) return cache.get(key);
    const summary = summarizePaneImpact(inventory, policy);
    if (cache.size >= 128) cache.delete(cache.keys().next().value);
    cache.set(key, summary);
    return summary;
  };
}

function safeEvaluate(evaluate, harness, policy) {
  if (typeof evaluate !== "function") return null;
  try {
    return evaluate(harness, policy);
  } catch (err) {
    return {
      ok: false,
      mode: policy.mode,
      eligible: 0,
      providers: 0,
      verified: 0,
      basic: 0,
      untested: 0,
      freeCount: 0,
      paidCount: 0,
      ctx1mCount: 0,
      topModels: [],
      belowMinSet: false,
      warning: clean(err?.message ?? "Impact preview unavailable", 90),
    };
  }
}

function ctxOptionsFor(state, policy) {
  if (state.advancedOpen) return CTX_ALL_OPTIONS;
  const inSimple = CTX_SIMPLE_OPTIONS.some((o) => o.value === policy.ctx);
  if (inSimple) return CTX_SIMPLE_OPTIONS;
  // Keep any currently active advanced ctx visible so nothing disappears unexpectedly
  const extra = CTX_ALL_OPTIONS.find((o) => o.value === policy.ctx);
  return extra ? [...CTX_SIMPLE_OPTIONS, extra] : CTX_SIMPLE_OPTIONS;
}

/**
 * Compute the ordered list of interactive rows for the active harness tab.
 * Irrelevant controls are hidden automatically to keep the pane clean.
 */
export function paneRows(state, harness = state.activeHarness) {
  const draft = state.draftByHarness[harness];
  const meta = harnessMeta(harness);
  const rows = ["preset", "mode"];
  if (draft.mode !== "default") {
    if (draft.mode !== "inherit") rows.push("source");
    if (draft.mode === "free") rows.push("freeScope");
    rows.push("ctx");
    if (meta.showEnforcementInMain) rows.push("enforce");
    rows.push("advanced");
    if (state.advancedOpen) {
      if (!meta.showEnforcementInMain) rows.push("enforce");
      rows.push("unverified", "minSet");
    }
  }
  return rows;
}

const COMPARE_FIELDS = ["mode", "source", "freeScope", "ctx", "enforce", "unverified", "minSet"];

/**
 * Return the list of fields that differ between saved and draft for a harness.
 */
export function paneChangedFields(state, harness = state.activeHarness) {
  const base = state.baseByHarness[harness];
  const draft = state.draftByHarness[harness];
  if (!base || !draft) return [];
  if (draft.mode === "default") {
    return base.mode !== "default" ? ["mode"] : [];
  }
  return COMPARE_FIELDS.filter((f) => {
    if (f === "freeScope" && draft.mode !== "free") return false;
    if (f === "source" && draft.mode === "inherit") return false;
    return base[f] !== draft[f];
  });
}

export function paneDirtyHarnesses(state) {
  return state.harnesses.filter((h) => paneChangedFields(state, h).length > 0);
}

/**
 * Initialize the redesigned tabbed Policy Pane state.
 */
export function initPolicyPane({
  policies = {},
  explicit = {},
  activeHarness = "dsh",
  harnesses = VALID_POLICY_HARNESSES,
  inventory = null,
  evaluate = null,
} = {}) {
  const list = Array.isArray(harnesses) && harnesses.length > 0 ? [...harnesses] : [...VALID_POLICY_HARNESSES];
  const active = list.includes(activeHarness) ? activeHarness : list[0];
  const evalFn = evaluate ?? (inventory !== null ? createInventoryEvaluator(inventory) : null);

  const baseByHarness = {};
  const draftByHarness = {};
  const explicitByHarness = {};
  const impactByHarness = {};
  const baseImpactByHarness = {};

  for (const h of list) {
    const basePol = validateOwner(policies[h] ?? defaultHarnessPolicy(h), { allowHarnesses: false });
    baseByHarness[h] = basePol;
    draftByHarness[h] = { ...basePol, allow: [...basePol.allow] };
    explicitByHarness[h] = Boolean(explicit[h]);
    const imp = safeEvaluate(evalFn, h, basePol);
    impactByHarness[h] = imp;
    baseImpactByHarness[h] = imp;
  }

  return {
    harnesses: list,
    activeHarness: active,
    baseByHarness,
    draftByHarness,
    explicitByHarness,
    impactByHarness,
    baseImpactByHarness,
    cursor: "preset",
    advancedOpen: false,
    screen: "edit", // "edit" | "confirm" | "saving"
    confirmDiscard: false,
    toast: null, // { tone: "grn"|"yel"|"red", text: string }
    _evalFn: evalFn,
  };
}

function withActiveDraft(state, nextDraft, evaluate) {
  const h = state.activeHarness;
  const validated = validateOwner(nextDraft, { allowHarnesses: false });
  const evalFn = evaluate ?? state._evalFn;
  const nextState = {
    ...state,
    draftByHarness: { ...state.draftByHarness, [h]: validated },
    impactByHarness: { ...state.impactByHarness, [h]: safeEvaluate(evalFn, h, validated) },
    confirmDiscard: false,
    toast: null,
  };
  const rows = paneRows(nextState, h);
  if (!rows.includes(nextState.cursor)) {
    nextState.cursor = rows.includes("mode") ? "mode" : rows[0];
  }
  return nextState;
}

function switchTab(state, targetHarness) {
  if (!state.harnesses.includes(targetHarness) || targetHarness === state.activeHarness) {
    return { ...state, confirmDiscard: false };
  }
  const next = {
    ...state,
    activeHarness: targetHarness,
    screen: "edit",
    confirmDiscard: false,
    toast: null,
  };
  const rows = paneRows(next, targetHarness);
  if (!rows.includes(next.cursor)) next.cursor = rows[0];
  return next;
}

function cycleList(values, current, step) {
  const idx = values.indexOf(current);
  if (idx === -1) return values[0];
  const nextIdx = (idx + step + values.length) % values.length;
  return values[nextIdx];
}

function stepRow(state, step, evaluate) {
  const h = state.activeHarness;
  const draft = state.draftByHarness[h];
  const row = state.cursor;

  if (row === "advanced") {
    return { ...state, advancedOpen: !state.advancedOpen, confirmDiscard: false, toast: null };
  }
  if (row === "preset") {
    const ids = POLICY_PRESETS.map((p) => p.id);
    const cur = detectPolicyPreset(draft);
    const nextId =
      cur === "custom"
        ? step > 0
          ? ids[0]
          : ids[ids.length - 1]
        : cycleList(ids, cur, step);
    return withActiveDraft(state, applyPolicyPreset(draft, nextId), evaluate);
  }
  if (row === "mode") {
    const vals = MODE_OPTIONS.map((o) => o.value);
    return withActiveDraft(state, { ...draft, mode: cycleList(vals, draft.mode, step) }, evaluate);
  }
  if (row === "source") {
    const vals = SOURCE_OPTIONS.map((o) => o.value);
    return withActiveDraft(state, { ...draft, source: cycleList(vals, draft.source, step) }, evaluate);
  }
  if (row === "freeScope") {
    const vals = FREE_SCOPE_OPTIONS.map((o) => o.value);
    return withActiveDraft(state, { ...draft, freeScope: cycleList(vals, draft.freeScope, step) }, evaluate);
  }
  if (row === "ctx") {
    const opts = ctxOptionsFor(state, draft);
    const vals = opts.map((o) => o.value);
    return withActiveDraft(state, { ...draft, ctx: cycleList(vals, draft.ctx, step) }, evaluate);
  }
  if (row === "enforce") {
    const vals = ENFORCE_OPTIONS.map((o) => o.value);
    return withActiveDraft(state, { ...draft, enforce: cycleList(vals, draft.enforce, step) }, evaluate);
  }
  if (row === "unverified") {
    const vals = UNVERIFIED_OPTIONS.map((o) => o.value);
    return withActiveDraft(state, { ...draft, unverified: cycleList(vals, draft.unverified, step) }, evaluate);
  }
  if (row === "minSet") {
    const nextMin = Math.max(1, Math.min(20, (draft.minSet ?? 3) + step));
    return withActiveDraft(state, { ...draft, minSet: nextMin }, evaluate);
  }
  return state;
}

function saveBlocker(state) {
  const h = state.activeHarness;
  const draft = state.draftByHarness[h];
  const impact = state.impactByHarness[h];
  if (draft.mode !== "default" && impact && impact.ok && impact.eligible === 0) {
    return "Cannot save: 0 models match these settings.";
  }
  return null;
}

/**
 * Pure key reducer for the Policy Pane.
 * Returns `{ state, action }` where `action` is `null | { type: "close" } | { type: "save", harness, policy, changedFields }`.
 */
export function policyPaneKey(state, rawKey, { evaluate = null } = {}) {
  const k = String(rawKey ?? "");
  const out = (s, action = null) => ({ state: s, action });

  if (state.screen === "saving") return out(state);
  if (k === "\x03") return out(state, { type: "close" });

  // ---- Confirm screen (1-step y/Enter to save, n/Esc to return)
  if (state.screen === "confirm") {
    if (k === "\x1b" || k === "n" || k === "N" || k === "q" || k === "Q") {
      return out({ ...state, screen: "edit", toast: null });
    }
    if (k === "\r" || k === "\n" || k === "y" || k === "Y") {
      const h = state.activeHarness;
      const policy = validateOwner(state.draftByHarness[h], { allowHarnesses: false });
      const changedFields = paneChangedFields(state, h);
      return out(
        { ...state, screen: "saving", toast: null },
        { type: "save", harness: h, policy, changedFields },
      );
    }
    return out(state);
  }

  // ---- Close / Escape (gentle guard if unsaved edits exist)
  if (k === "\x1b" || k === "q" || k === "Q") {
    const dirty = paneDirtyHarnesses(state);
    if (dirty.length > 0 && !state.confirmDiscard) {
      return out({
        ...state,
        confirmDiscard: true,
        toast: {
          tone: "yel",
          text: "Unsaved changes — press Esc again to discard, or s to save.",
        },
      });
    }
    return out(state, { type: "close" });
  }

  // ---- Harness tab switching (`1`..`9`, `[`, `]`)
  if (/^[1-9]$/.test(k)) {
    const idx = Number(k) - 1;
    if (idx < state.harnesses.length) return out(switchTab(state, state.harnesses[idx]));
  }
  if (k === "[") {
    const i = state.harnesses.indexOf(state.activeHarness);
    return out(switchTab(state, state.harnesses[(i - 1 + state.harnesses.length) % state.harnesses.length]));
  }
  if (k === "]") {
    const i = state.harnesses.indexOf(state.activeHarness);
    return out(switchTab(state, state.harnesses[(i + 1) % state.harnesses.length]));
  }

  // ---- Row navigation (Up/Down, Tab/Shift-Tab, j/k)
  if (k === "\x1b[B" || k === "\x1bOB" || k === "\t" || k === "j" || k === "J") {
    const rows = paneRows(state);
    const i = Math.max(0, rows.indexOf(state.cursor));
    return out({ ...state, cursor: rows[(i + 1) % rows.length], confirmDiscard: false, toast: null });
  }
  if (k === "\x1b[A" || k === "\x1bOA" || k === "\x1b[Z" || k === "k" || k === "K") {
    const rows = paneRows(state);
    const i = Math.max(0, rows.indexOf(state.cursor));
    return out({ ...state, cursor: rows[(i - 1 + rows.length) % rows.length], confirmDiscard: false, toast: null });
  }

  // ---- Option cycling (Left/Right, h/l, Space)
  if (k === "\x1b[D" || k === "\x1bOD" || k === "h" || k === "H") {
    return out(stepRow(state, -1, evaluate));
  }
  if (k === "\x1b[C" || k === "\x1bOC" || k === "l" || k === "L" || k === " ") {
    return out(stepRow(state, 1, evaluate));
  }

  // ---- Toggle Advanced section
  if (k === "a" || k === "A") {
    const nextOpen = !state.advancedOpen;
    const next = { ...state, advancedOpen: nextOpen, confirmDiscard: false, toast: null };
    const rows = paneRows(next);
    if (!rows.includes(next.cursor)) next.cursor = rows.includes("advanced") ? "advanced" : rows[0];
    return out(next);
  }

  // ---- Revert unsaved edits on active tab
  if (k === "r" || k === "R") {
    const h = state.activeHarness;
    const base = state.baseByHarness[h];
    const next = withActiveDraft(state, { ...base, allow: [...base.allow] }, evaluate);
    return out({
      ...next,
      toast: { tone: "cya", text: `Reverted ${harnessMeta(h).label} to saved settings.` },
    });
  }

  // ---- Reset active tab to built-in recommended default
  if (k === "d" || k === "D") {
    const h = state.activeHarness;
    const defPol = defaultHarnessPolicy(h);
    const next = withActiveDraft(state, defPol, evaluate);
    return out({
      ...next,
      toast: { tone: "cya", text: `Loaded recommended defaults for ${harnessMeta(h).label} (press s to save).` },
    });
  }

  // ---- Save (`s` or `Enter`)
  if (k === "s" || k === "S" || k === "\r" || k === "\n") {
    if ((k === "\r" || k === "\n") && state.cursor === "advanced") {
      return out({ ...state, advancedOpen: !state.advancedOpen, confirmDiscard: false, toast: null });
    }
    const h = state.activeHarness;
    const changed = paneChangedFields(state, h);
    if (changed.length === 0 && state.explicitByHarness[h]) {
      return out({
        ...state,
        confirmDiscard: false,
        toast: { tone: "dim", text: "No unsaved changes on this tab." },
      });
    }
    const why = saveBlocker(state);
    if (why) {
      return out({ ...state, confirmDiscard: false, toast: { tone: "red", text: why } });
    }
    return out({ ...state, screen: "confirm", confirmDiscard: false, toast: null });
  }

  return out(state);
}

/**
 * Apply the result of a host save action back into the pane state.
 */
export function policyPaneSaved(state, { ok = false, harness = state.activeHarness, policy = null, message = "" } = {}) {
  const h = harness ?? state.activeHarness;
  if (!ok) {
    return {
      ...state,
      screen: "edit",
      toast: { tone: "red", text: clean(message || "Save failed.", 84) },
    };
  }
  const saved = validateOwner(policy ?? state.draftByHarness[h], { allowHarnesses: false });
  const impact = safeEvaluate(state._evalFn, h, saved);
  return {
    ...state,
    screen: "edit",
    baseByHarness: { ...state.baseByHarness, [h]: saved },
    draftByHarness: { ...state.draftByHarness, [h]: { ...saved, allow: [...saved.allow] } },
    explicitByHarness: { ...state.explicitByHarness, [h]: true },
    impactByHarness: { ...state.impactByHarness, [h]: impact },
    baseImpactByHarness: { ...state.baseImpactByHarness, [h]: impact },
    confirmDiscard: false,
    toast: {
      tone: "grn",
      text: clean(message || `Saved ${harnessMeta(h).label} policy.`, 84),
    },
  };
}

// ------------------------------------------------------------------ rendering

const GLYPHS = {
  ascii: { tl: "+", tr: "+", bl: "+", br: "+", ml: "+", mr: "+", h: "-", v: "|", dot: "*", info: "i", right: ">", down: "v", sep: " / " },
  unicode: { tl: "╭", tr: "╮", bl: "╰", br: "╯", ml: "├", mr: "┤", h: "─", v: "│", dot: "●", info: "ℹ", right: "▸", down: "▾", sep: " · " },
};

function statusBadge(policy) {
  if (policy.mode === "default") return { text: "OFF", tone: "dim" };
  if (policy.enforce === "enforce") return { text: "ACTIVE", tone: "grn" };
  return { text: "SHADOW", tone: "cya" };
}

function wrapText(text, width) {
  const words = String(text ?? "").split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];
  const lines = [];
  let cur = "";
  for (const w of words) {
    if (!cur) cur = w.slice(0, width);
    else if (cur.length + 1 + w.length <= width) cur += ` ${w}`;
    else {
      lines.push(cur);
      cur = w.slice(0, width);
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function focusHint(state) {
  const h = state.activeHarness;
  const draft = state.draftByHarness[h];
  const row = state.cursor;
  if (row === "preset") {
    const pid = detectPolicyPreset(draft);
    const p = getPolicyPreset(pid);
    return p
      ? `${p.label}: ${p.description}`
      : "Custom settings — use Left/Right here to jump to a preset.";
  }
  if (row === "mode") return optionHint(MODE_OPTIONS, draft.mode);
  if (row === "source") return optionHint(SOURCE_OPTIONS, draft.source);
  if (row === "freeScope") return optionHint(FREE_SCOPE_OPTIONS, draft.freeScope);
  if (row === "ctx") return optionHint(CTX_ALL_OPTIONS, draft.ctx);
  if (row === "enforce") return optionHint(ENFORCE_OPTIONS, draft.enforce);
  if (row === "unverified") return optionHint(UNVERIFIED_OPTIONS, draft.unverified);
  if (row === "minSet") {
    return "Minimum models expected before UW warns that the pool is too narrow.";
  }
  if (row === "advanced") {
    return state.advancedOpen
      ? "Press Enter, Space, or a to collapse advanced options."
      : "Press Enter, Space, or a to show extra context floors, tool filtering, and minimums.";
  }
  return "";
}

function oneLinePolicySummary(policy) {
  const pid = detectPolicyPreset(policy);
  const preset = getPolicyPreset(pid);
  if (preset) {
    if (preset.id === "off") return "Off (Default)";
    return `${preset.label} (${statusBadge(policy).text.toLowerCase()})`;
  }
  return `${formatPolicyFieldValue("mode", policy.mode)}, ${formatPolicyFieldValue("source", policy.source)}, ${formatPolicyFieldValue("ctx", policy.ctx)}`;
}

/**
 * Render the redesigned Policy Pane into an array of fixed-width lines.
 */
export function renderPolicyPane(state, { width = 88, ascii = false, tone = null } = {}) {
  const W = Math.max(PANE_FRAME_MIN, Math.min(PANE_FRAME_MAX, Math.floor(Number(width)) || 88));
  const g = ascii ? GLYPHS.ascii : GLYPHS.unicode;
  const paint =
    typeof tone === "function"
      ? tone
      : tone && typeof tone === "object"
        ? (name, txt) => (typeof tone[name] === "function" ? tone[name](txt) : txt)
        : (_name, txt) => txt;

  const inner = W - 4;
  const lines = [];

  const border = (kind, title = "") => {
    const [l, r] =
      kind === "top" ? [g.tl, g.tr] : kind === "bot" ? [g.bl, g.br] : [g.ml, g.mr];
    const head = title ? `${g.h}${g.h} ${title} ` : "";
    const fill = g.h.repeat(Math.max(0, W - 2 - head.length));
    return l + (head + fill).slice(0, W - 2) + r;
  };

  const row = (...segs) => {
    let out = "";
    let used = 0;
    for (const seg of segs) {
      const [raw, tn] = typeof seg === "string" ? [seg, null] : seg;
      const txt = String(raw ?? "").slice(0, Math.max(0, inner - used));
      out += tn ? paint(tn, txt) : txt;
      used += txt.length;
    }
    lines.push(`${g.v} ${out}${" ".repeat(Math.max(0, inner - used))} ${g.v}`);
  };

  const h = state.activeHarness;
  const meta = harnessMeta(h);
  const draft = state.draftByHarness[h];
  const base = state.baseByHarness[h];
  const changed = new Set(paneChangedFields(state, h));
  const impact = state.impactByHarness[h];
  const baseImpact = state.baseImpactByHarness[h];

  // ---- Top border + Harness tab strip
  const titleSuffix =
    state.screen === "confirm" ? " — Confirm Save" : state.screen === "saving" ? " — Saving" : "";
  lines.push(border("top", `Subagent Policy${titleSuffix}`));

  const tabSegs = [];
  state.harnesses.forEach((hid, idx) => {
    if (idx > 0) tabSegs.push(["   ", null]);
    const m = harnessMeta(hid);
    const active = hid === h;
    const dirty = paneChangedFields(state, hid).length > 0;
    const badge = statusBadge(state.draftByHarness[hid]);
    const star = dirty ? "*" : "";
    const label = `${idx + 1} ${m.label}${star} ${g.dot} ${badge.text}`;
    if (active) {
      tabSegs.push([`[ ${label} ]`, dirty ? "yel" : "bold"]);
    } else {
      tabSegs.push([`  ${label}  `, dirty ? "yel" : "dim"]);
    }
  });
  row(...tabSegs);

  if (state.toast) {
    row([`  ${state.toast.text}`, state.toast.tone]);
  }

  // ---- Saving screen
  if (state.screen === "saving") {
    lines.push(border("mid"));
    row([`  Saving ${meta.label} subagent policy...`, "cya"]);
    lines.push(border("bot"));
    return lines;
  }

  // ---- Confirm screen (1-step review)
  if (state.screen === "confirm") {
    lines.push(border("mid", "Review Changes"));
    row(["  Harness:  ", "dim"], [meta.label, "bold"]);
    const diffFields = paneChangedFields(state, h);
    if (diffFields.length === 0) {
      row(["  Saving current settings as your explicit policy for this harness.", "dim"]);
    } else {
      for (const f of diffFields) {
        const lbl = `${FIELD_LABELS[f] ?? f}:`.padEnd(16);
        const fromVal = formatPolicyFieldValue(f, base[f]);
        const toVal = formatPolicyFieldValue(f, draft[f]);
        row([`  ${lbl}`, "dim"], [fromVal, "dim"], [" -> ", "yel"], [toVal, "bold"]);
      }
    }
    if (impact && impact.ok) {
      lines.push(border("mid", "Impact"));
      if (draft.mode === "default") {
        row(["  UW routing will be turned off; subagents use the harness default.", "grn"]);
      } else {
        const beforeN = baseImpact?.ok ? baseImpact.eligible : null;
        const delta =
          beforeN !== null && beforeN !== impact.eligible
            ? ` (was ${fmt(beforeN)})`
            : "";
        row(
          [`  ${g.dot} `, impact.warning ? "yel" : "grn"],
          [`${fmt(impact.eligible)} models across ${fmt(impact.providers)} providers${delta}`, "bold"],
        );
        if (impact.topModels.length > 0) {
          row(["  Top pick: ", "dim"], [clean(impact.topModels[0], inner - 14), "cya"]);
        }
      }
    }
    lines.push(border("mid"));
    row(["  Enter / y  Save & apply     Esc / n  Back to edit", "bold"]);
    lines.push(border("bot"));
    return lines;
  }

  // ---- Quick Setup (Presets)
  lines.push(border("mid", "Quick Setup"));
  const activePreset = detectPolicyPreset(draft);
  const presetFocused = state.cursor === "preset";
  const presetSegs = [[presetFocused ? "> " : "  ", presetFocused ? "bold" : null]];
  POLICY_PRESETS.forEach((p, idx) => {
    if (idx > 0) presetSegs.push(["  ", null]);
    const selected = p.id === activePreset;
    const text = selected ? `[${p.shortLabel}]` : p.shortLabel;
    presetSegs.push([text, selected ? (presetFocused ? "bold" : "cya") : "dim"]);
  });
  if (activePreset === "custom") {
    presetSegs.push(["  ", null], ["[Custom]", "yel"]);
  }
  row(...presetSegs);

  // ---- Settings
  lines.push(border("mid", "Settings"));
  const LABEL_W = 16;
  const renderSettingRow = (id, label, options, currentValue) => {
    const focused = state.cursor === id;
    const dirty = changed.has(id);
    const prefix = `${focused ? ">" : " "} ${label}${dirty ? "*" : ""}`.padEnd(LABEL_W);
    const segs = [[prefix, focused ? "bold" : null]];
    options.forEach((opt, idx) => {
      if (idx > 0) segs.push([g.sep, "dim"]);
      const sel = opt.value === currentValue;
      const txt = sel ? `[${opt.label}]` : opt.label;
      segs.push([txt, sel ? (dirty ? "yel" : focused ? "bold" : "cya") : "dim"]);
    });
    row(...segs);
  };

  renderSettingRow("mode", "Models", MODE_OPTIONS, draft.mode);

  if (draft.mode === "default") {
    row(
      ["  ", null],
      [`Subagents stay on the model requested by ${meta.label} (no UW routing).`, "dim"],
    );
  } else {
    if (draft.mode !== "inherit") {
      renderSettingRow("source", "Providers", SOURCE_OPTIONS, draft.source);
    }
    if (draft.mode === "free") {
      renderSettingRow("freeScope", "Free pool", FREE_SCOPE_OPTIONS, draft.freeScope);
    }

    const ctxOpts = ctxOptionsFor(state, draft);
    if (ctxOpts.length <= 6) {
      renderSettingRow("ctx", "Context", ctxOpts, draft.ctx);
    } else {
      // Compact current value + left/right indicator when all 9 advanced ctx floors are unlocked
      const focused = state.cursor === "ctx";
      const dirty = changed.has("ctx");
      const prefix = `${focused ? ">" : " "} Context${dirty ? "*" : ""}`.padEnd(LABEL_W);
      row(
        [prefix, focused ? "bold" : null],
        [`< ${optionLabel(ctxOpts, draft.ctx)} >`, dirty ? "yel" : focused ? "bold" : "cya"],
        [`  (${ctxOpts.map((o) => o.label).join(" / ")})`.slice(0, Math.max(0, inner - LABEL_W - 22)), "dim"],
      );
    }

    if (meta.showEnforcementInMain) {
      renderSettingRow("enforce", "Enforcement", ENFORCE_OPTIONS, draft.enforce);
    }

    // Collapsible Advanced row
    const advFocused = state.cursor === "advanced";
    const advMarker = state.advancedOpen ? g.down : g.right;
    const advSummary = !state.advancedOpen
      ? `  ${meta.showEnforcementInMain ? "" : `${formatPolicyFieldValue("enforce", draft.enforce)}${g.sep}`}Tools: ${formatPolicyFieldValue("unverified", draft.unverified)}${g.sep}Min: ${draft.minSet}`
      : "";
    row(
      [`${advFocused ? ">" : " "} ${advMarker} Advanced`, advFocused ? "bold" : "dim"],
      [advSummary, "dim"],
    );

    if (state.advancedOpen) {
      if (!meta.showEnforcementInMain) {
        renderSettingRow("enforce", "  Enforcement", ENFORCE_OPTIONS, draft.enforce);
      }
      renderSettingRow("unverified", "  Untested", UNVERIFIED_OPTIONS, draft.unverified);
      const minFocused = state.cursor === "minSet";
      const minDirty = changed.has("minSet");
      const minPrefix = `${minFocused ? ">" : " "}   Min models${minDirty ? "*" : ""}`.padEnd(LABEL_W);
      row(
        [minPrefix, minFocused ? "bold" : null],
        [`< ${draft.minSet} >`, minDirty ? "yel" : minFocused ? "bold" : "cya"],
        ["  (warn when fewer models match)", "dim"],
      );
    }
  }

  // ---- Contextual Hint
  const hint = focusHint(state);
  if (hint) {
    lines.push(border("mid"));
    for (const line of wrapText(`${g.info} ${hint}`, inner - 2)) {
      row(["  ", null], [line, "dim"]);
    }
  }

  // ---- Impact Preview
  lines.push(border("mid", "Impact"));
  if (draft.mode === "default") {
    row([`  ${g.dot} `, "grn"], ["0 models overridden — harness defaults apply.", "grn"]);
  } else if (!impact) {
    row(["  Impact preview unavailable (run `uw sync` to build inventory).", "dim"]);
  } else if (!impact.ok) {
    row([`  ! ${impact.warning ?? "Impact preview failed"}`, "red"]);
  } else {
    const summaryTone = impact.eligible === 0 ? "red" : impact.belowMinSet ? "yel" : "grn";
    const breakdown = [
      `${fmt(impact.verified)} verified tools`,
      `${fmt(impact.freeCount)} free`,
      ...(impact.ctx1mCount > 0 ? [`${fmt(impact.ctx1mCount)} at 1M ctx`] : []),
    ].join(g.sep);
    row(
      [`  ${g.dot} `, summaryTone],
      [`${fmt(impact.eligible)} models across ${fmt(impact.providers)} providers`, "bold"],
      [`  (${breakdown})`, "dim"],
    );
    if (impact.topModels.length > 0) {
      row(["  Top pick: ", "dim"], [clean(impact.topModels[0], inner - 14), "cya"]);
    }
    if (impact.warning) {
      row([`  ! ${impact.warning}`, impact.eligible === 0 ? "red" : "yel"]);
    }
  }

  // ---- Footer: Other harnesses + Keybinding strip
  lines.push(border("mid"));
  const others = state.harnesses
    .filter((id) => id !== h)
    .map((id) => `${harnessMeta(id).label}: ${oneLinePolicySummary(state.draftByHarness[id])}`);
  if (others.length > 0) {
    row(["  Other: ", "dim"], [clean(others.join("  |  "), inner - 10), "dim"]);
  }
  const dirtyCount = changed.size;
  const saveHint = dirtyCount > 0 ? `s Save (${dirtyCount} change${dirtyCount === 1 ? "" : "s"})` : "s Save";
  const keysLine = ascii
    ? `Up/Dn Move  Lt/Rt Change  1/2 Tab  a Advanced  ${saveHint}  r Revert  Esc Close`
    : `↑↓ Move  ←→ Change  1/2 Tab  a Advanced  ${saveHint}  r Revert  Esc Close`;
  row(["  ", null], [keysLine, dirtyCount > 0 ? "yel" : "dim"]);
  lines.push(border("bot"));
  return lines;
}
