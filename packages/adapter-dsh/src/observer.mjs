// DeepSeek Harness runtime outcome observer.
//
// Captures request outcomes emitted by the DSH provider plugin, redacts error
// text, debounces writes, and records them into @uw/core's harness-agnostic
// `provider-health.json` (source: "dsh") plus an optional lightweight
// `observed-dsh.json` overlay for DSH TUI live status indicators.
import path from "node:path";
import {
  uwPaths,
  resolveUwHome,
  recordOutcomes,
  loadHealthStore,
  buildLiveModelStatusIndex,
  classifyHttpFailure,
  redactClip,
  writeJsonAtomic,
  readJsonOr,
  benchKey,
} from "@uw/core";

export const OBSERVED_DSH_SCHEMA = 1;
const EMBEDDED_STATUS_RE = /\b([45]\d{2})\b/;
const MAX_OVERLAY_MODELS = 2000;

export function defaultObservedDshFile(uwHome = resolveUwHome()) {
  return path.join(uwPaths(uwHome).stateDir, "observed-dsh.json");
}

/**
 * Load the unified cross-harness live per-model status view from `@uw/core`'s
 * shared `provider-health.json` (merges outcomes across all enabled harnesses,
 * bench sweeps, and live discovery).
 */
export function loadUnifiedModelStatus({
  uwHome = resolveUwHome(),
  healthFile = uwPaths(uwHome).healthFile,
  nowMs = Date.now(),
} = {}) {
  const store = loadHealthStore(healthFile);
  return {
    updatedAt: store.updatedAt,
    models: buildLiveModelStatusIndex(store, { nowMs }),
  };
}

/**
 * Normalize a DSH provider outcome event into a core health outcome.
 */
export function normalizeDshOutcome(event) {
  const status = String(event?.status ?? "").toLowerCase();
  let httpStatus = Number.isInteger(event?.httpStatus) ? event.httpStatus : null;
  const rawMessage = String(event?.message ?? "");

  if (httpStatus === null && rawMessage) {
    const m = EMBEDDED_STATUS_RE.exec(rawMessage);
    if (m) httpStatus = Number(m[1]);
  }

  const redactedMsg = rawMessage ? redactClip(rawMessage, 180) : null;
  let kind;
  if (status === "ok" || event?.ok === true) {
    kind = "ok";
  } else if (status === "timeout") {
    kind = "timeout";
  } else if (httpStatus !== null) {
    kind = classifyHttpFailure(httpStatus, rawMessage);
  } else if (["rate", "auth", "pay", "gone", "error"].includes(status)) {
    kind = status;
  } else {
    kind = "error";
  }

  const outputTokens = Number.isFinite(event?.outputTokens) ? Number(event.outputTokens) : null;
  const durationMs = Number.isFinite(event?.durationMs) ? Number(event.durationMs) : null;
  const ttftMs = Number.isFinite(event?.ttftMs) ? Number(event.ttftMs) : null;
  const tokPerSec =
    outputTokens && durationMs && durationMs > 0
      ? Math.round((outputTokens / (durationMs / 1000)) * 10) / 10
      : null;

  return {
    provider: String(event?.provider ?? "").trim(),
    model: event?.model ? String(event.model).trim() : null,
    source: "dsh",
    ok: kind === "ok",
    kind,
    httpStatus,
    message: redactedMsg,
    atMs: Number.isFinite(event?.nowMs) ? Number(event.nowMs) : Date.now(),
    metrics: {
      ttftMs,
      durationMs,
      outputTokens,
      tokPerSec,
    },
  };
}

function updateOverlayFile(overlayFile, events) {
  const existing = readJsonOr(overlayFile, {
    schemaVersion: OBSERVED_DSH_SCHEMA,
    updatedAt: null,
    models: {},
  });
  const models =
    existing && typeof existing.models === "object" && !Array.isArray(existing.models)
      ? { ...existing.models }
      : {};

  for (const ev of events) {
    if (!ev.provider || !ev.model) continue;
    const key = benchKey(ev.provider, ev.model);
    models[key] = {
      status: ev.kind,
      at: new Date(ev.atMs).toISOString(),
      httpStatus: ev.httpStatus,
      ttftMs: ev.metrics.ttftMs,
      tokPerSec: ev.metrics.tokPerSec,
      message: ev.ok ? null : ev.message,
    };
  }

  // Cap overlay size by keeping the most recent entries
  const entries = Object.entries(models);
  if (entries.length > MAX_OVERLAY_MODELS) {
    entries.sort((a, b) => String(b[1].at ?? "").localeCompare(String(a[1].at ?? "")));
    const trimmed = Object.fromEntries(entries.slice(0, MAX_OVERLAY_MODELS));
    writeJsonAtomic(overlayFile, {
      schemaVersion: OBSERVED_DSH_SCHEMA,
      updatedAt: new Date().toISOString(),
      models: trimmed,
    });
    return;
  }

  writeJsonAtomic(overlayFile, {
    schemaVersion: OBSERVED_DSH_SCHEMA,
    updatedAt: new Date().toISOString(),
    models,
  });
}

/**
 * Create a debounced DSH outcome observer that flushes cleanly into
 * `@uw/core`'s `provider-health.json` and optionally `observed-dsh.json`.
 */
export function createDshObserver({
  uwHome = resolveUwHome(),
  healthFile = uwPaths(uwHome).healthFile,
  overlayFile = defaultObservedDshFile(uwHome),
  writeOverlay = true,
  debounceMs = 250,
  now = () => new Date(),
} = {}) {
  let queue = [];
  let timer = null;

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (queue.length === 0) return { flushed: 0 };
    const batch = queue;
    queue = [];

    const valid = batch.filter((e) => e.provider);
    if (valid.length === 0) return { flushed: 0 };

    recordOutcomes(valid, { filePath: healthFile, now });
    if (writeOverlay && overlayFile) {
      updateOverlayFile(overlayFile, valid);
    }
    return { flushed: valid.length };
  }

  function record(rawEvent) {
    const normalized = normalizeDshOutcome(rawEvent);
    if (!normalized.provider) return null;
    queue.push(normalized);
    if (debounceMs <= 0) {
      flush();
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        flush();
      }, debounceMs);
      timer.unref?.();
    }
    return normalized;
  }

  function dispose() {
    return flush();
  }

  return {
    record,
    flush,
    dispose,
    pendingCount: () => queue.length,
  };
}
