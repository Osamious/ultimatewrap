// `uw bench` and `uw fidelity` — transport-agnostic benchmarking & tool-fidelity probes.
import {
  loadConfig,
  loadInventory,
  loadBenchStore,
  saveBenchStore,
  emptyBenchStore,
  runBenchSweep,
  probeToolFidelity,
  benchKey,
  normalizeScheduleKeyId,
  uwPaths,
  writeJsonAtomic,
  readJsonOr,
} from "@uw/core";
import { loadEnabledAdapters, buildTransportRegistry } from "../adapters.mjs";

async function resolveActiveTransport(flags, ctx) {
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

export async function cmdBench({ flags, ctx, excludeKeyIds = null }) {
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
  const filterProv = flags.provider ? String(flags.provider).trim() : null;
  const limit = flags.limit ? Number(flags.limit) : null;
  const byProv = inv.models.filter((m) => !filterProv || m.provider === filterProv);
  const { rows: filteredRows, excludedRows } = filterOutExcludedRows(byProv, excludeKeyIds);
  let rows = filteredRows;
  if (Number.isInteger(limit) && limit > 0) rows = rows.slice(0, limit);

  const backend = ctx.getBackend();
  const store = loadBenchStore(paths.benchFile) ?? emptyBenchStore();
  const maxSpendUsd = flags["max-spend"] !== undefined ? Number(flags["max-spend"]) : cfg.bench.maxSpendUsd;

  const res = await runBenchSweep({
    transport,
    rows,
    store,
    setAsPrimary: transport.name === primaryName,
    maxSpendUsd,
    maxRowCostUsd: cfg.bench.maxRowCostUsd,
    maxMinutes: cfg.bench.sliceMinutes,
    ttlDays: cfg.bench.ttlDays,
    now: ctx.now,
    resolveTarget: (row) => ({
      provider: row.provider,
      model: row.model,
      wire: row.wire,
      baseUrl: row.baseUrl,
      apiKey: row.credentialTarget ? backend.get(row.credentialTarget) : null,
      extraHeaders: row.extraHeaders,
      extraBody: row.extraBody,
      maxTokensParam: row.maxTokensParam,
    }),
  });

  if (res.ok && !flags["dry-run"]) {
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

export async function cmdFidelity({ flags, ctx, excludeKeyIds = null }) {
  const paths = uwPaths(ctx.uwHome);
  const inv = loadInventory(paths.inventoryFile);
  if (!inv || inv.models.length === 0) {
    return {
      exitCode: 1,
      data: { ok: false, error: "No canonical inventory found. Run `uw sync` first." },
      text: "No canonical inventory found. Run `uw sync` first.",
    };
  }

  const { transport } = await resolveActiveTransport(flags, ctx);
  const filterProv = flags.provider ? String(flags.provider).trim() : null;
  const limit = flags.limit ? Number(flags.limit) : null;
  const byProv = inv.models.filter((m) => !filterProv || m.provider === filterProv);
  const { rows: filteredRows, excludedRows } = filterOutExcludedRows(byProv, excludeKeyIds);
  let rows = filteredRows;
  if (Number.isInteger(limit) && limit > 0) rows = rows.slice(0, limit);

  const backend = ctx.getBackend();
  const existing = readJsonOr(paths.fidelityFile, { schemaVersion: 1, models: {} });
  const modelsMap = { ...(existing?.models ?? {}) };

  let passed = 0;
  let failed = 0;

  for (const row of rows) {
    const target = {
      provider: row.provider,
      model: row.model,
      wire: row.wire,
      baseUrl: row.baseUrl,
      apiKey: row.credentialTarget ? backend.get(row.credentialTarget) : null,
      extraHeaders: row.extraHeaders,
      extraBody: row.extraBody,
      maxTokensParam: row.maxTokensParam,
    };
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
  }

  if (!flags["dry-run"]) {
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
