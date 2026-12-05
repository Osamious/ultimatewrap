// Incremental watermark watcher for Claude Code Router usage logs.
// Maps CCR request outcomes into @uw/core's harness-agnostic `provider-health.json`
// (`source: "ccr"`), never reading API keys or logging headers/bodies.
import path from "node:path";
import {
  uwPaths,
  resolveUwHome,
  classifyHttpFailure,
  recordOutcomes,
  isProviderCoolingDown,
  loadHealthStore,
  buildLiveModelStatusIndex,
  writeJsonAtomic,
  readJsonOr,
  redactClip,
} from "@uw/core";

export const CCR_WATCH_SCHEMA = 1;
const TIMEOUT_STATUS = new Set([504, 522, 524]);
const TIMEOUT_TEXT_RE = /\b(timeout|timed out|ETIMEDOUT|ECONNABORTED|ESOCKETTIMEDOUT)\b/i;
const DEFAULT_OK_THROTTLE_MS = 10 * 60_000;

export function defaultWatchStateFile(uwHome = resolveUwHome()) {
  return path.join(uwPaths(uwHome).stateDir, "ccr-health-watch.json");
}

/**
 * Load the unified cross-harness live per-model status view from `@uw/core`'s
 * shared `provider-health.json` (merges CCR and all other harness/core outcomes).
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
 * Classify a single CCR usage row's HTTP status + short failure text into the
 * core health outcome vocabulary.
 */
export function classifyCcrRow(statusCode, failureText = "") {
  const st = Number(statusCode);
  if (Number.isFinite(st) && st >= 200 && st < 300) return "ok";
  const text = String(failureText ?? "");
  if (TIMEOUT_STATUS.has(st) || TIMEOUT_TEXT_RE.test(text)) return "timeout";
  if (!Number.isFinite(st) || st <= 0) return "error";
  return classifyHttpFailure(st, text);
}

/**
 * Detect whether the CCR usage table was truncated/rebuilt under our watermark.
 */
export function wasWatermarkReset(watermark, { maxId = 0, rowAtWatermark = null } = {}) {
  if (!watermark || !Number.isFinite(watermark.id)) return false;
  if (watermark.id > maxId) return true;
  if (watermark.at && rowAtWatermark?.created_at && rowAtWatermark.created_at !== watermark.at) {
    return true;
  }
  return false;
}

export function loadWatcherState(filePath = defaultWatchStateFile()) {
  const doc = readJsonOr(filePath, null);
  if (!doc || doc.schemaVersion !== CCR_WATCH_SCHEMA) {
    return { schemaVersion: CCR_WATCH_SCHEMA, watermark: null, lastOkByModel: {} };
  }
  return {
    schemaVersion: CCR_WATCH_SCHEMA,
    watermark: doc.watermark ?? null,
    lastOkByModel: doc.lastOkByModel && typeof doc.lastOkByModel === "object" ? doc.lastOkByModel : {},
  };
}

export function saveWatcherState(state, filePath = defaultWatchStateFile()) {
  writeJsonAtomic(path.resolve(filePath), {
    schemaVersion: CCR_WATCH_SCHEMA,
    updatedAt: new Date().toISOString(),
    watermark: state.watermark ?? null,
    lastOkByModel: state.lastOkByModel ?? {},
  });
}

/**
 * Process one incremental batch of CCR usage rows into `@uw/core`'s shared
 * `provider-health.json` (`source: "ccr"`).
 *
 * `readBatch({ afterId, limit })` must return `{ maxId, rowAtWatermark, rows }`
 * where each row has `{ id, created_at, provider, model, status_code, failure_text? }`.
 */
export function pollCcrEvents({
  readBatch,
  uwHome = resolveUwHome(),
  stateFile = defaultWatchStateFile(uwHome),
  healthFile = uwPaths(uwHome).healthFile,
  fromStart = false,
  dryRun = false,
  limit = 2000,
  okThrottleMs = DEFAULT_OK_THROTTLE_MS,
  now = () => new Date(),
} = {}) {
  if (typeof readBatch !== "function") {
    throw new TypeError("pollCcrEvents requires a readBatch({ afterId, limit }) function");
  }

  const state = loadWatcherState(stateFile);
  const nowMs = now().getTime();
  const initialPeek = readBatch({
    afterId: state.watermark?.id ?? 0,
    watermarkId: state.watermark?.id ?? null,
    limit,
  });

  const maxId = Number(initialPeek?.maxId ?? 0);
  let reset = false;
  let afterId;

  if (!state.watermark) {
    afterId = fromStart ? 0 : maxId;
  } else if (wasWatermarkReset(state.watermark, { maxId, rowAtWatermark: initialPeek?.rowAtWatermark })) {
    reset = true;
    afterId = 0;
  } else {
    afterId = state.watermark.id;
  }

  const batch =
    afterId === (state.watermark?.id ?? 0) && state.watermark && !reset
      ? initialPeek
      : readBatch({ afterId, watermarkId: null, limit });

  const rows = Array.isArray(batch?.rows) ? batch.rows : [];
  const healthStore = loadHealthStore(healthFile);
  const events = [];
  const nextOkMap = { ...(state.lastOkByModel ?? {}) };
  let lastWm = state.watermark ?? (fromStart ? null : { id: maxId, at: null });

  for (const row of rows) {
    if (!row || !row.provider) continue;
    const kind = classifyCcrRow(row.status_code, row.failure_text ?? "");
    const modelKey = `${row.provider}/${row.model ?? ""}`;
    const cooling = isProviderCoolingDown(healthStore, row.provider, { nowMs }).coolingDown;

    // Throttle redundant OK events unless clearing an active cooldown
    if (kind === "ok" && !cooling) {
      const prevOkMs = Number(nextOkMap[modelKey] ?? 0);
      if (nowMs - prevOkMs < okThrottleMs) {
        lastWm = { id: Number(row.id), at: row.created_at ?? null };
        continue;
      }
      nextOkMap[modelKey] = nowMs;
    }

    const ttftMs = Number.isFinite(row.ttft_ms ?? row.ttftMs) ? Number(row.ttft_ms ?? row.ttftMs) : null;
    const durationMs = Number.isFinite(row.duration_ms ?? row.durationMs)
      ? Number(row.duration_ms ?? row.durationMs)
      : null;
    const outputTokens = Number.isFinite(row.output_tokens ?? row.outputTokens)
      ? Number(row.output_tokens ?? row.outputTokens)
      : null;
    const tokPerSec = Number.isFinite(row.tok_per_sec ?? row.tokPerSec)
      ? Number(row.tok_per_sec ?? row.tokPerSec)
      : null;

    events.push({
      provider: String(row.provider),
      model: row.model ? String(row.model) : null,
      source: "ccr",
      ok: kind === "ok",
      kind,
      at: row.created_at ?? undefined,
      httpStatus: Number.isInteger(row.status_code) ? row.status_code : null,
      message: kind === "ok" ? null : redactClip(row.failure_text ?? "", 160),
      metrics: {
        ttftMs,
        durationMs,
        outputTokens,
        tokPerSec,
      },
    });
    lastWm = { id: Number(row.id), at: row.created_at ?? null };
  }

  if (!dryRun) {
    if (events.length > 0) {
      recordOutcomes(events, { filePath: healthFile, now });
    }
    saveWatcherState({ watermark: lastWm, lastOkByModel: nextOkMap }, stateFile);
  }

  return {
    ok: true,
    reset,
    rowsRead: rows.length,
    eventsRecorded: events.length,
    watermark: lastWm,
    events,
  };
}
