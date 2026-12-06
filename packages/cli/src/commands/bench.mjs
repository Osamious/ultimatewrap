// `uw bench` and `uw fidelity` — transport-agnostic benchmarking & tool-fidelity probes.
import {
  loadConfig,
  loadExtensions,
  collectSyntheticProviders,
  createCredentialLookup,
  loadInventory,
  loadBenchStore,
  getBenchRecord,
  saveBenchStore,
  emptyBenchStore,
  runBenchSweep,
  probeToolFidelity,
  benchKey,
  normalizeScheduleKeyId,
  redactClip,
  uwPaths,
  writeJsonAtomic,
  readJsonOr,
} from "@uw/core";
import { loadEnabledAdapters, buildTransportRegistry } from "../adapters.mjs";

export const DEFAULT_PROGRESS_EVERY_COUNT = 25;
export const DEFAULT_PROGRESS_EVERY_MS = 30_000;

function formatDurationShort(ms) {
  const safe = Math.max(0, Number(ms) || 0);
  if (safe < 1000) return `${Math.round(safe)}ms`;
  const totalSec = Math.floor(safe / 1000);
  if (totalSec < 60) return `${(safe / 1000).toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m${String(secs).padStart(2, "0")}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h${String(remMins).padStart(2, "0")}m`;
}

function resolveProgressLogger({ log, flags, ctx }) {
  if (typeof log === "function") return log;
  if (typeof ctx?.onLog === "function") return ctx.onLog;
  if (!flags?.json && (flags?.verbose || flags?.progress)) {
    return (msg) => {
      try {
        process.stderr.write(`${ctx.now().toISOString()}  ${redactClip(String(msg ?? ""), 400)}\n`);
      } catch {
        // best-effort stderr progress
      }
    };
  }
  return null;
}

function resolvePositiveInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === "" || typeof raw === "boolean") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function formatBenchModelLine(key, rec, meta, loggedProviderSkips) {
  const prefix = `bench [${meta.index}/${meta.total}] ${key}`;
  if (rec.status === "skip") {
    const reason = rec.skipReason ?? "skipped";
    if (
      reason === "provider-auth" ||
      reason === "provider-pay" ||
      reason === "provider-unfunded" ||
      reason === "provider-rate"
    ) {
      const muteKey = `${meta.provider}\0${reason}`;
      if (loggedProviderSkips.has(muteKey)) return null;
      loggedProviderSkips.add(muteKey);
      return `${prefix}: skip (${reason}; muting further skips for ${meta.provider})`;
    }
    return `${prefix}: skip (${reason})`;
  }
  const details = [];
  if (rec.httpStatus != null && rec.status !== "ok") details.push(`http=${rec.httpStatus}`);
  if (rec.ttftMs != null) details.push(`ttft=${Math.round(rec.ttftMs)}ms`);
  if (rec.durationMs != null) details.push(`dur=${Math.round(rec.durationMs)}ms`);
  if (rec.costUsd != null && rec.costUsd > 0) details.push(`cost=$${rec.costUsd.toFixed(4)}`);
  if (rec.status !== "ok" && rec.message) details.push(`msg=${redactClip(rec.message, 80)}`);
  return `${prefix}: ${rec.status}${details.length ? ` (${details.join(", ")})` : ""}`;
}

function formatFidelityModelLine(key, res, index, total) {
  const details = [];
  if (!res.ok && res.status) details.push(`status=${res.status}`);
  if (res.durationMs != null) details.push(`dur=${Math.round(res.durationMs)}ms`);
  if (!res.ok && (res.reason || res.message)) {
    details.push(`msg=${redactClip(res.reason || res.message, 80)}`);
  }
  return `fidelity [${index}/${total}] ${key}: ${res.tier}${details.length ? ` (${details.join(", ")})` : ""}`;
}

export async function loadSyntheticProbeMap(ctx, cfg) {
  const extHost = await loadExtensions({ uwHome: ctx.uwHome, config: cfg });
  const synth = await collectSyntheticProviders(extHost, {
    uwHome: ctx.uwHome,
    config: cfg,
    vaultDir: ctx.vaultDir,
  });
  return synth.byProvider;
}

export async function resolveProbeTarget(row, { synthByProvider, lookupCredential }) {
  const probe = synthByProvider.get(row.provider)?.probe ?? null;
  const baseTarget = {
    provider: row.provider,
    model: row.model,
    wire: row.wire,
    baseUrl: probe?.baseUrl ?? row.baseUrl,
    apiKey:
      probe && probe.apiKey !== undefined
        ? probe.apiKey
        : row.credentialTarget
          ? lookupCredential(row.credentialTarget)
          : null,
    extraHeaders: row.extraHeaders,
    extraBody: row.extraBody,
    maxTokensParam: row.maxTokensParam,
  };
  if (typeof probe?.resolveTarget === "function") {
    const custom = await probe.resolveTarget(row, baseTarget);
    if (custom && typeof custom === "object") return { ...baseTarget, ...custom };
  }
  return baseTarget;
}

export async function resolveActiveTransport(flags, ctx) {
  const cfg = loadConfig(ctx.uwHome);
  const { loaded } = await loadEnabledAdapters(cfg, { importer: ctx.adapterImporter });
  const { registry, primaryName } = buildTransportRegistry({
    config: cfg,
    loadedAdapters: loaded,
    fetchImpl: ctx.fetchImpl,
    env: ctx.env,
  });

  const requested =
    flags.transport && flags.transport !== "auto" ? String(flags.transport).trim() : primaryName;
  const transport = registry.get(requested);
  if (!transport) {
    throw new Error(
      `Transport "${requested}" is not registered (available: ${registry.names().join(", ")})`,
    );
  }
  return { cfg, transport, primaryName };
}

function filterOutExcludedRows(rows, excludeKeyIds) {
  const excludedSet = new Set(
    (excludeKeyIds ?? []).map((id) => normalizeScheduleKeyId(id)).filter(Boolean),
  );
  if (excludedSet.size === 0) return { rows, excludedRows: 0 };
  const kept = [];
  let excludedRows = 0;
  for (const row of rows) {
    const keyId = normalizeScheduleKeyId(row.keyId ?? row.credentialTarget ?? "");
    if (keyId && excludedSet.has(keyId)) {
      excludedRows += 1;
    } else {
      kept.push(row);
    }
  }
  return { rows: kept, excludedRows };
}

export async function cmdBench({
  flags,
  ctx,
  excludeKeyIds = null,
  log = null,
  onProgress = null,
  progressEveryCount = DEFAULT_PROGRESS_EVERY_COUNT,
  progressEveryMs = DEFAULT_PROGRESS_EVERY_MS,
}) {
  const paths = uwPaths(ctx.uwHome);
  const inv = loadInventory(paths.inventoryFile);
  if (!inv || inv.models.length === 0) {
    return {
      exitCode: 1,
      data: { ok: false, error: "No canonical inventory found. Run `uw sync` first." },
      text: "No canonical inventory found. Run `uw sync` (or `uw refresh`) first.",
    };
  }

  const { cfg, transport, primaryName } = await resolveActiveTransport(flags, ctx);
  const synthByProvider = await loadSyntheticProbeMap(ctx, cfg);
  const filterProv = flags.provider ? String(flags.provider).trim() : null;
  const filterProvs = filterProv
    ? new Set(
        filterProv
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : null;
  const limit = flags.limit ? Number(flags.limit) : null;
  const listFlag = (v) => (typeof v === "string" && v.trim() ? new Set(v.split(",").map((s) => s.trim()).filter(Boolean)) : null);
  // `--status empty,error`: only models whose CURRENT stored bench label is one of these (targeted re-probe; `none` = never benched).
  // `--model a,b`: only these models (`provider/model` or a bare model id).
  const filterStatuses = listFlag(flags.status);
  const filterModels = listFlag(flags.model);
  const preStore = filterStatuses ? loadBenchStore(paths.benchFile) : null;
  const byProv = inv.models.filter((m) => {
    if (filterProvs && !filterProvs.has(m.provider)) return false;
    if (filterModels && !filterModels.has(m.model) && !filterModels.has(`${m.provider}/${m.model}`)) return false;
    if (filterStatuses) {
      const cur = preStore ? getBenchRecord(preStore, benchKey(m.provider, m.model))?.status : null;
      if (!filterStatuses.has(cur ?? "none")) return false;
    }
    return true;
  });
  const { rows: keyFilteredRows, excludedRows: keyExcluded } = filterOutExcludedRows(byProv, excludeKeyIds);
  let synthExcluded = 0;
  const filteredRows = keyFilteredRows.filter((row) => {
    if (synthByProvider.get(row.provider)?.probe?.skipBench) {
      synthExcluded += 1;
      return false;
    }
    return true;
  });
  const excludedRows = keyExcluded + synthExcluded;
  let rows = filteredRows;
  if (Number.isInteger(limit) && limit > 0) rows = rows.slice(0, limit);

  let cachedBackend = null;
  const getBackend = () => (cachedBackend ??= ctx.getBackend());
  const lookupCredential = createCredentialLookup(
    getBackend,
    rows
      .filter((row) => synthByProvider.get(row.provider)?.probe?.apiKey === undefined)
      .map((row) => row.credentialTarget),
  );
  const store = loadBenchStore(paths.benchFile) ?? emptyBenchStore();
  const maxSpendUsd = flags["max-spend"] !== undefined ? Number(flags["max-spend"]) : cfg.bench.maxSpendUsd;
  const ttlDays = flags.force
    ? 0
    : flags.ttl !== undefined && Number.isFinite(Number(flags.ttl))
      ? Math.max(0, Number(flags.ttl))
      : cfg.bench.ttlDays;
  const maxIdleWaitMs =
    flags["rate-wait-ms"] !== undefined && Number.isFinite(Number(flags["rate-wait-ms"]))
      ? Math.max(0, Number(flags["rate-wait-ms"]))
      : undefined;
  const dryRun = Boolean(flags["dry-run"]);

  const emitLog = resolveProgressLogger({ log, flags, ctx });
  const everyCount = resolvePositiveInt(flags["progress-every"], progressEveryCount);
  const everyMs = resolvePositiveInt(flags["progress-ms"], progressEveryMs);
  const stageStartMs = ctx.now().getTime();
  let lastSummaryHandled = 0;
  let lastSummaryMs = stageStartMs;
  let handled = 0;
  let dirtySinceCheckpoint = 0;
  let probedSinceCheckpoint = 0;
  let lastCheckpointMs = stageStartMs;
  const loggedProviderSkips = new Set();

  const flushBenchCheckpoint = (nowMs = ctx.now().getTime()) => {
    if (dryRun || dirtySinceCheckpoint === 0) return;
    saveBenchStore(store, paths.benchFile);
    dirtySinceCheckpoint = 0;
    probedSinceCheckpoint = 0;
    lastCheckpointMs = nowMs;
  };

  emitLog?.(
    `bench start: ${rows.length} model(s) (transport=${transport.name}, maxSpend=$${maxSpendUsd}, slice=${cfg.bench.sliceMinutes}m, ttl=${ttlDays}d${excludedRows ? `, excluded=${excludedRows}` : ""})`,
  );

  const emitBenchSummary = ({ done, total, probed, reused, skipped, totalSpentUsd, lastModel = null }) => {
    const nowDate = ctx.now();
    const elapsedMs = Math.max(0, nowDate.getTime() - stageStartMs);
    const pct = total > 0 ? ((done / total) * 100).toFixed(1) : "100.0";
    emitLog?.(
      `bench progress: ${done}/${total} (${pct}%) | probed=${probed} reused=${reused} skipped=${skipped} | spent=$${Number(totalSpentUsd ?? 0).toFixed(4)} | elapsed=${formatDurationShort(elapsedMs)}`,
    );
    onProgress?.({
      stage: "bench",
      done,
      total,
      percent: Number(pct),
      probed,
      reused,
      skipped,
      totalSpentUsd: Number(totalSpentUsd ?? 0),
      elapsedMs,
      lastModel,
      updatedAt: nowDate.toISOString(),
    });
  };

  let res;
  try {
    res = await runBenchSweep({
      transport,
      rows,
      store,
      setAsPrimary: transport.name === primaryName,
      maxSpendUsd,
      maxRowCostUsd: cfg.bench.maxRowCostUsd,
      maxMinutes: cfg.bench.sliceMinutes,
      ttlDays,
      ...(maxIdleWaitMs !== undefined ? { maxIdleWaitMs } : {}),
      now: ctx.now,
      resolveTarget: (row) => resolveProbeTarget(row, { synthByProvider, lookupCredential }),
      onResult:
        emitLog || onProgress || !dryRun
          ? (key, rec, meta) => {
              handled += 1;
              dirtySinceCheckpoint += 1;
              if (meta?.action === "probed") probedSinceCheckpoint += 1;
              if (emitLog && meta) {
                const line = formatBenchModelLine(key, rec, meta, loggedProviderSkips);
                if (line) emitLog(line);
              }
              const nowMs = ctx.now().getTime();
              if (
                !dryRun &&
                (probedSinceCheckpoint >= everyCount ||
                  (dirtySinceCheckpoint > 0 && nowMs - lastCheckpointMs >= everyMs))
              ) {
                flushBenchCheckpoint(nowMs);
              }
              if (
                (emitLog || onProgress) &&
                meta &&
                (handled - lastSummaryHandled >= everyCount || nowMs - lastSummaryMs >= everyMs)
              ) {
                lastSummaryHandled = handled;
                lastSummaryMs = nowMs;
                emitBenchSummary({
                  done: meta.index,
                  total: meta.total,
                  probed: meta.probed,
                  reused: meta.reused,
                  skipped: meta.skipped,
                  totalSpentUsd: meta.totalSpentUsd,
                  lastModel: key,
                });
              }
            }
          : undefined,
    });
  } catch (err) {
    try {
      flushBenchCheckpoint();
    } catch {
      // best-effort preserve completed bench probes before rethrowing
    }
    throw err;
  }

  if (emitLog || onProgress) {
    if (res.ok && res.stoppedEarly) {
      emitLog?.(
        `bench stopped early: ${res.stoppedEarly} (probed=${res.probed}, reused=${res.reused}, skipped=${res.skipped}, spent=$${res.totalSpentUsd}, elapsed=${formatDurationShort(ctx.now().getTime() - stageStartMs)})`,
      );
    }
    const processed = (res.probed ?? 0) + (res.reused ?? 0) + (res.skipped ?? 0);
    if (
      res.ok &&
      rows.length > 0 &&
      (handled > lastSummaryHandled || (processed === rows.length && lastSummaryHandled === 0))
    ) {
      emitBenchSummary({
        done: processed,
        total: rows.length,
        probed: res.probed,
        reused: res.reused,
        skipped: res.skipped,
        totalSpentUsd: res.totalSpentUsd,
      });
    }
  }

  if (res.ok && !dryRun) {
    saveBenchStore(res.store, paths.benchFile);
  }

  return {
    exitCode: res.ok ? 0 : 1,
    data: {
      ok: res.ok,
      transport: transport.name,
      probed: res.probed,
      skipped: res.skipped,
      reused: res.reused,
      excludedRows,
      totalSpentUsd: res.totalSpentUsd,
      stoppedEarly: res.stoppedEarly ?? null,
      abortedReason: res.abortedReason ?? null,
    },
    text: res.ok
      ? `Bench (${transport.name}): probed=${res.probed}, reused=${res.reused}, skipped=${res.skipped}${excludedRows ? `, excluded=${excludedRows}` : ""}, spent=$${res.totalSpentUsd}`
      : `Bench aborted: ${res.abortedReason}`,
  };
}

export async function cmdFidelity({
  flags,
  ctx,
  excludeKeyIds = null,
  log = null,
  onProgress = null,
  progressEveryCount = DEFAULT_PROGRESS_EVERY_COUNT,
  progressEveryMs = DEFAULT_PROGRESS_EVERY_MS,
}) {
  const paths = uwPaths(ctx.uwHome);
  const inv = loadInventory(paths.inventoryFile);
  if (!inv || inv.models.length === 0) {
    return {
      exitCode: 1,
      data: { ok: false, error: "No canonical inventory found. Run `uw sync` first." },
      text: "No canonical inventory found. Run `uw sync` first.",
    };
  }

  const { cfg, transport } = await resolveActiveTransport(flags, ctx);
  const synthByProvider = await loadSyntheticProbeMap(ctx, cfg);
  const filterProv = flags.provider ? String(flags.provider).trim() : null;
  const filterProvs = filterProv
    ? new Set(
        filterProv
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : null;
  const limit = flags.limit ? Number(flags.limit) : null;
  const listFlag = (v) => (typeof v === "string" && v.trim() ? new Set(v.split(",").map((s) => s.trim()).filter(Boolean)) : null);
  // `--status empty,error`: only models whose CURRENT stored bench label is one of these (targeted re-probe; `none` = never benched).
  // `--model a,b`: only these models (`provider/model` or a bare model id).
  const filterStatuses = listFlag(flags.status);
  const filterModels = listFlag(flags.model);
  const preStore = filterStatuses ? loadBenchStore(paths.benchFile) : null;
  const byProv = inv.models.filter((m) => {
    if (filterProvs && !filterProvs.has(m.provider)) return false;
    if (filterModels && !filterModels.has(m.model) && !filterModels.has(`${m.provider}/${m.model}`)) return false;
    if (filterStatuses) {
      const cur = preStore ? getBenchRecord(preStore, benchKey(m.provider, m.model))?.status : null;
      if (!filterStatuses.has(cur ?? "none")) return false;
    }
    return true;
  });
  const { rows: keyFilteredRows, excludedRows: keyExcluded } = filterOutExcludedRows(byProv, excludeKeyIds);
  let synthExcluded = 0;
  const filteredRows = keyFilteredRows.filter((row) => {
    if (synthByProvider.get(row.provider)?.probe?.skipFidelity) {
      synthExcluded += 1;
      return false;
    }
    return true;
  });
  const excludedRows = keyExcluded + synthExcluded;
  let rows = filteredRows;
  if (Number.isInteger(limit) && limit > 0) rows = rows.slice(0, limit);

  let cachedBackend = null;
  const getBackend = () => (cachedBackend ??= ctx.getBackend());
  const lookupCredential = createCredentialLookup(
    getBackend,
    rows
      .filter((row) => synthByProvider.get(row.provider)?.probe?.apiKey === undefined)
      .map((row) => row.credentialTarget),
  );
  const existing = readJsonOr(paths.fidelityFile, { schemaVersion: 1, models: {} });
  const modelsMap = { ...(existing?.models ?? {}) };
  const dryRun = Boolean(flags["dry-run"]);

  const emitLog = resolveProgressLogger({ log, flags, ctx });
  const everyCount = resolvePositiveInt(flags["progress-every"], progressEveryCount);
  const everyMs = resolvePositiveInt(flags["progress-ms"], progressEveryMs);
  const stageStartMs = ctx.now().getTime();
  let lastSummaryIndex = 0;
  let lastSummaryMs = stageStartMs;
  let dirtySinceCheckpoint = 0;
  let lastCheckpointMs = stageStartMs;

  const flushFidelityCheckpoint = (nowDate = ctx.now()) => {
    if (dryRun || dirtySinceCheckpoint === 0) return;
    writeJsonAtomic(paths.fidelityFile, {
      schemaVersion: 1,
      updatedAt: nowDate.toISOString(),
      models: modelsMap,
    });
    dirtySinceCheckpoint = 0;
    lastCheckpointMs = nowDate.getTime();
  };

  emitLog?.(
    `fidelity start: ${rows.length} model(s) (transport=${transport.name}${excludedRows ? `, excluded=${excludedRows}` : ""})`,
  );

  const emitFidelitySummary = ({ done, total, passed, failed, lastModel = null }) => {
    const nowDate = ctx.now();
    const elapsedMs = Math.max(0, nowDate.getTime() - stageStartMs);
    const pct = total > 0 ? ((done / total) * 100).toFixed(1) : "100.0";
    emitLog?.(
      `fidelity progress: ${done}/${total} (${pct}%) | passed=${passed} failed=${failed} | elapsed=${formatDurationShort(elapsedMs)}`,
    );
    onProgress?.({
      stage: "fidelity",
      done,
      total,
      percent: Number(pct),
      passed,
      failed,
      elapsedMs,
      lastModel,
      updatedAt: nowDate.toISOString(),
    });
  };

  let passed = 0;
  let failed = 0;
  let index = 0;

  try {
    for (const row of rows) {
      index += 1;
      const target = await resolveProbeTarget(row, { synthByProvider, lookupCredential });
      const res = await probeToolFidelity(transport, target, { now: ctx.now });
      const key = benchKey(row.provider, row.model);
      const tier = res.tier === "pass" ? "v" : res.tier === "unsupported" ? "u" : "x";
      if (res.ok) passed += 1;
      else failed += 1;
      modelsMap[key] = {
        tier,
        rawTier: res.tier,
        transport: transport.name,
        at: res.at,
        durationMs: res.durationMs ?? null,
      };
      dirtySinceCheckpoint += 1;

      if (emitLog) {
        emitLog(formatFidelityModelLine(key, res, index, rows.length));
      }
      const nowDate = ctx.now();
      const nowMs = nowDate.getTime();
      if (!dryRun && (dirtySinceCheckpoint >= everyCount || nowMs - lastCheckpointMs >= everyMs)) {
        flushFidelityCheckpoint(nowDate);
      }
      if (emitLog || onProgress) {
        if (index - lastSummaryIndex >= everyCount || nowMs - lastSummaryMs >= everyMs) {
          lastSummaryIndex = index;
          lastSummaryMs = nowMs;
          emitFidelitySummary({
            done: index,
            total: rows.length,
            passed,
            failed,
            lastModel: key,
          });
        }
      }
    }
  } catch (err) {
    try {
      flushFidelityCheckpoint();
    } catch {
      // best-effort preserve completed fidelity probes before rethrowing
    }
    throw err;
  }

  if ((emitLog || onProgress) && rows.length > 0 && index > lastSummaryIndex) {
    emitFidelitySummary({
      done: index,
      total: rows.length,
      passed,
      failed,
    });
  }

  if (!dryRun) {
    writeJsonAtomic(paths.fidelityFile, {
      schemaVersion: 1,
      updatedAt: ctx.now().toISOString(),
      models: modelsMap,
    });
  }

  return {
    exitCode: 0,
    data: { ok: true, transport: transport.name, probed: rows.length, passed, failed, excludedRows },
    text: `Fidelity (${transport.name}): probed=${rows.length}, passed=${passed}, failed=${failed}${excludedRows ? `, excluded=${excludedRows}` : ""}`,
  };
}
