// `uw refresh` — Lock-protected end-to-end refresh pipeline:
// beforeRefresh hooks -> 3-feed catalog -> direct discovery -> inventory ->
// bench -> fidelity -> policy -> adapter sync -> afterRefresh hooks.
import fs from "node:fs";
import path from "node:path";
import {
  acquireLock,
  EXIT_BUSY,
  loadConfig,
  loadExtensions,
  runHook,
  refreshCatalog,
  redactClip,
  writeJsonAtomic,
  uwPaths,
} from "@uw/core";
import { cmdDiscover } from "./discover.mjs";
import { cmdBench, cmdFidelity } from "./bench.mjs";
import { cmdSync, rebuildCanonicalState } from "./sync.mjs";

const MAX_LOG_BYTES = 5 * 1024 * 1024;

function createRefreshLogger({ logFile, enabled = true, now = () => new Date() }) {
  if (!enabled || !logFile) return () => {};
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_LOG_BYTES) {
      try {
        fs.renameSync(logFile, `${logFile}.1`);
      } catch {
        // best-effort rotation
      }
    }
  } catch {
    return () => {};
  }
  return (msg) => {
    try {
      const line = `${now().toISOString()}  ${redactClip(String(msg ?? ""), 400)}\n`;
      fs.appendFileSync(logFile, line, "utf8");
    } catch {
      // never fail a refresh run because logging failed
    }
  };
}

export async function cmdRefresh({ flags, ctx }) {
  const paths = uwPaths(ctx.uwHome);
  const lockFile = path.join(paths.stateDir, "refresh.lock");
  const lock = acquireLock(lockFile);
  if (!lock) {
    return {
      exitCode: EXIT_BUSY,
      data: { ok: false, busy: true, lockFile },
      text: `Another refresh is already running (lock held at ${lockFile}).`,
    };
  }

  const startedAt = ctx.now().toISOString();
  const dryRun = Boolean(flags["dry-run"]);
  const logFile = flags["log-file"]
    ? path.resolve(String(flags["log-file"]).trim())
    : path.join(paths.logsDir, "weekly-refresh.log");
  const log = createRefreshLogger({ logFile, enabled: !dryRun, now: ctx.now });

  const stages = {};
  const writeProgress = (currentStage, status = "running", finishedAt = null, stageProgress = null) => {
    if (dryRun) return;
    try {
      writeJsonAtomic(paths.refreshStateFile, {
        schemaVersion: 1,
        status,
        currentStage,
        startedAt,
        ...(finishedAt ? { finishedAt } : {}),
        ...(stageProgress ? { stageProgress } : {}),
        dryRun,
        logFile,
        stages,
      });
    } catch {
      // best-effort progress state
    }
  };

  try {
    log(`refresh started (uwHome=${ctx.uwHome})`);
    writeProgress("init", "running");

    const cfg = loadConfig(ctx.uwHome);
    const excludedKeyIds = flags["include-excluded"] ? [] : (cfg.schedule?.excludedKeys ?? []);
    if (excludedKeyIds.length > 0) {
      log(`schedule exclusions: skipping ${excludedKeyIds.length} key(s): ${excludedKeyIds.join(", ")}`);
    }
    const extHost = await loadExtensions({ uwHome: ctx.uwHome, config: cfg });
    const hookCtx = { uwHome: ctx.uwHome, config: cfg, dryRun, excludedKeyIds };

    writeProgress("beforeRefresh", "running");
    const preHook = await runHook(extHost, "beforeRefresh", hookCtx);
    if (preHook.errors.length > 0) {
      for (const e of preHook.errors) log(`beforeRefresh warning (${e.extensionId}): ${e.message}`);
    }

    // 1. Public 3-feed catalog refresh
    writeProgress("catalog", "running");
    if (!flags["skip-catalog"]) {
      const catRes = await refreshCatalog({
        destFile: paths.catalogModelsFile,
        sources: cfg.catalog.sources,
        fetchImpl: ctx.fetchImpl,
        now: ctx.now,
      });
      const { catalog: _omitCatalog, ...catSummary } = catRes ?? {};
      stages.catalog = catSummary;
      log(
        `stage catalog: ${stages.catalog.ok !== false ? "ok" : "failed"} (${stages.catalog.modelCount ?? stages.catalog.modelsCount ?? stages.catalog.count ?? 0} model(s))`,
      );
    } else {
      stages.catalog = { skipped: true };
      log("stage catalog: skipped");
    }

    // 2. Direct provider discovery
    writeProgress("discover", "running");
    if (!flags["skip-discover"]) {
      const disc = await cmdDiscover({ flags, ctx, excludeKeyIds: excludedKeyIds });
      stages.discover = { ok: disc.exitCode === 0, ...disc.data };
      log(`stage discover: ${stages.discover.ok ? "ok" : "failed"} (${Object.keys(stages.discover.providers ?? {}).length} provider(s)${stages.discover.excludedProviders?.length ? `, excluded=${stages.discover.excludedProviders.length}` : ""})`);
    } else {
      stages.discover = { skipped: true };
      log("stage discover: skipped");
    }

    // Build intermediate inventory so bench/fidelity see newly discovered models
    writeProgress("inventory", "running");
    await rebuildCanonicalState(ctx, { dryRun });

    // 3. Bench sweep
    writeProgress("bench", "running");
    if (!flags["skip-bench"]) {
      const bench = await cmdBench({
        flags,
        ctx,
        excludeKeyIds: excludedKeyIds,
        log,
        onProgress: (progress) => writeProgress("bench", "running", null, progress),
      });
      stages.bench = { ok: bench.exitCode === 0, ...bench.data };
      log(`stage bench: ${stages.bench.ok ? "ok" : "failed"} (transport=${stages.bench.transport ?? "?"}, probed=${stages.bench.probed ?? 0}${stages.bench.reused ? `, reused=${stages.bench.reused}` : ""}${stages.bench.skipped ? `, skipped=${stages.bench.skipped}` : ""}${stages.bench.excludedRows ? `, excluded=${stages.bench.excludedRows}` : ""}, spent=$${stages.bench.totalSpentUsd ?? 0})`);
    } else {
      stages.bench = { skipped: true };
      log("stage bench: skipped");
    }

    // 4. Tool fidelity probe
    writeProgress("fidelity", "running");
    if (!flags["skip-fidelity"]) {
      const fid = await cmdFidelity({
        flags,
        ctx,
        excludeKeyIds: excludedKeyIds,
        log,
        onProgress: (progress) => writeProgress("fidelity", "running", null, progress),
      });
      stages.fidelity = { ok: fid.exitCode === 0, ...fid.data };
      log(`stage fidelity: ${stages.fidelity.ok ? "ok" : "failed"} (probed=${stages.fidelity.probed ?? 0}, passed=${stages.fidelity.passed ?? 0}${stages.fidelity.failed ? `, failed=${stages.fidelity.failed}` : ""}${stages.fidelity.excludedRows ? `, excluded=${stages.fidelity.excludedRows}` : ""})`);
    } else {
      stages.fidelity = { skipped: true };
      log("stage fidelity: skipped");
    }

    // 5. Final inventory + policy compile + enabled adapter sync
    writeProgress("sync", "running");
    if (!flags["skip-sync"]) {
      const synced = await cmdSync({ flags, ctx });
      stages.sync = { ok: synced.exitCode === 0, ...synced.data };
      log(`stage sync: ${stages.sync.ok ? "ok" : "failed"} (${synced.data?.inventorySummary?.modelCount ?? 0} model(s))`);
    } else {
      stages.sync = { skipped: true };
      log("stage sync: skipped");
    }

    const ok = Object.values(stages).every((s) => s.skipped || s.ok !== false);
    const finishedAt = ctx.now().toISOString();
    const summary = {
      schemaVersion: 1,
      status: ok ? "ok" : "warn",
      currentStage: null,
      startedAt,
      finishedAt,
      dryRun,
      excludedKeys: excludedKeyIds,
      logFile: dryRun ? null : logFile,
      stages,
    };

    if (!dryRun) {
      writeJsonAtomic(paths.refreshStateFile, summary);
    }

    const postHook = await runHook(extHost, "afterRefresh", hookCtx, summary);
    if (postHook.errors.length > 0) {
      for (const e of postHook.errors) log(`afterRefresh warning (${e.extensionId}): ${e.message}`);
    }

    log(`refresh finished: status=${summary.status}`);

    const lines = [
      `Refresh ${ok ? "complete" : "finished with warnings"} (${startedAt})`,
      ...Object.entries(stages).map(
        ([k, v]) => `  ${k.padEnd(10)} ${v.skipped ? "skipped" : v.ok !== false ? "ok" : "failed"}`,
      ),
      ...(!dryRun ? [`  log        ${logFile}`] : []),
    ];

    return {
      exitCode: ok ? 0 : 1,
      data: { ok, ...summary },
      text: lines.join("\n"),
    };
  } catch (err) {
    const msg = redactClip(err?.message ?? String(err), 300);
    log(`refresh failed: ${msg}`);
    writeProgress(null, "error", ctx.now().toISOString());
    throw err;
  } finally {
    lock.release();
  }
}
