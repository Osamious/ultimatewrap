import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildInventory,
  saveInventory,
  loadHealthStore,
  recordOutcomes,
  summarizeProviderHealth,
  createTransportRegistry,
  runBenchSweep,
  probeToolFidelity,
  createFileEncBackend,
  uwPaths,
} from "@uw/core";
import {
  describeAdapter,
  resolveCcrConfigDir,
  resolveCcrDataDir,
  readCcrService,
  ccrRpc,
  checkCcrHealth,
  buildCcrProviders,
  applyCcrConfig,
  classifyCcrRow,
  pollCcrEvents,
  loadUnifiedModelStatus,
  registerCcrTransport,
  buildPickerRows,
  filterPickerRows,
  sortPickerRows,
  formatPickerTable,
  applyPickerSelection,
  runCcrDoctor,
  syncCcrAdapter,
} from "../src/index.mjs";

function sampleInventory() {
  return buildInventory({
    providers: {
      openai: { baseUrl: "https://api.openai.com/v1", wire: "openai-completions" },
      groq: { baseUrl: "https://api.groq.com/openai/v1", wire: "openai-completions" },
    },
    chosenKeys: {
      openai: { id: "openai.paid", provider: "openai", tier: "paid" },
      groq: { id: "groq.free", provider: "groq", tier: "free" },
    },
    catalog: {
      schemaVersion: 2,
      models: [
        {
          id: "groq/llama-3.3-70b",
          provider: "groq",
          model: "llama-3.3-70b",
          capabilities: { outputModalities: ["text"] },
          pricing: {
            offers: [
              { provider: "groq", inputPerMillion: 0, outputPerMillion: 0 },
              { provider: "openai", inputPerMillion: 0.59, outputPerMillion: 0.79 },
            ],
          },
        },
      ],
    },
    discovered: {
      schemaVersion: 1,
      providers: {
        openai: { outcome: "ok", models: [{ id: "gpt-4o-mini", contextWindow: 128000 }] },
        groq: { outcome: "ok", models: [{ id: "llama-3.3-70b", contextWindow: 131072 }] },
      },
    },
  });
}

test("describeAdapter reports implemented CCR adapter", () => {
  const info = describeAdapter();
  assert.equal(info.id, "ccr");
  assert.equal(info.router, "claude-code-router");
  assert.equal(info.implemented, true);
});

test("CCR path resolution, loopback service validation, RPC auth header, and health check", async () => {
  assert.ok(
    resolveCcrConfigDir({ platform: "linux", env: { XDG_CONFIG_HOME: "/xdg" } }).endsWith(
      path.join("xdg", "claude-code-router"),
    ),
  );
  assert.ok(
    resolveCcrConfigDir({ platform: "darwin", homedir: "/Users/dev", env: {} }).includes("Application Support"),
  );
  assert.ok(
    resolveCcrDataDir({ env: { UW_CCR_DATA_DIR: "/tmp/ccr-data" } }).endsWith(path.join("tmp", "ccr-data")),
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-ccr-cli-"));
  try {
    const svcFile = path.join(tmp, "service.json");
    // Rejects non-loopback host
    fs.writeFileSync(svcFile, JSON.stringify({ url: "http://evil.example.com:3456?ccr_web_token=t" }));
    assert.throws(() => readCcrService({ serviceFile: svcFile }), /non-loopback/);

    // Valid loopback service
    fs.writeFileSync(svcFile, JSON.stringify({ url: "http://127.0.0.1:3456?ccr_web_token=tok123", pid: 42 }));
    const svc = readCcrService({ serviceFile: svcFile });
    assert.equal(svc.origin, "http://127.0.0.1:3456");
    assert.equal(svc.token, "tok123");

    let seenHeader = null;
    const fakeFetch = async (url, init) => {
      seenHeader = init?.headers?.["x-ccr-web-auth"];
      if (url.endsWith("/health")) return { ok: true, status: 200 };
      return { ok: true, status: 200, json: async () => ({ value: { ok: true } }) };
    };

    const h = await checkCcrHealth({ service: svc, fetchImpl: fakeFetch });
    assert.equal(h.ok, true);
    const r = await ccrRpc("getInfo", {}, { service: svc, fetchImpl: fakeFetch });
    assert.deepEqual(r, { ok: true });
    assert.equal(seenHeader, "tok123");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("applyCcrConfig redacts secrets in dry-run, backs up existing config, and applies with --no-restart", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-ccr-apply-"));
  try {
    const inv = sampleInventory();
    const cfgFile = path.join(tmp, "ccr-config.json");
    fs.writeFileSync(cfgFile, JSON.stringify({ Providers: [], Router: { default: "groq,llama-3.3-70b" } }));

    const preview = buildCcrProviders({ inventory: inv, includeSecrets: false });
    assert.equal(preview.every((p) => p.api_key === "<REDACTED>"), true);

    const dry = await applyCcrConfig({ inventory: inv, uwHome: tmp, configFile: cfgFile, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.diff.added.length, 2);
    assert.equal(dry.backupFile, null);

    let reloadCalled = false;
    const applied = await applyCcrConfig({
      inventory: inv,
      uwHome: tmp,
      configFile: cfgFile,
      resolveSecret: (t) => `secret-for-${t}`,
      noRestart: false,
      rpcImpl: async (method) => {
        if (method === "reloadConfig") reloadCalled = true;
        return { ok: true };
      },
    });
    assert.equal(applied.ok, true);
    assert.ok(applied.backupFile && fs.existsSync(applied.backupFile));
    assert.equal(applied.restarted, true);
    assert.equal(reloadCalled, true);

    const written = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    assert.equal(written.Router.default, "groq,llama-3.3-70b");
    assert.equal(written.Providers.length, 2);
    assert.equal(written.Providers.find((p) => p.name === "groq").api_key, "secret-for-LLMKEY:groq.free");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pollCcrEvents tracks watermarks, handles table reset, and pushes outcomes into core health store", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-ccr-watch-"));
  try {
    assert.equal(classifyCcrRow(200), "ok");
    assert.equal(classifyCcrRow(429), "rate");
    assert.equal(classifyCcrRow(504), "timeout");

    const t0 = new Date("2026-12-05T12:00:00.000Z");
    const rows = [
      { id: 1, created_at: "2026-12-05T11:59:00Z", provider: "groq", model: "llama-3.3-70b", status_code: 429, failure_text: "too many requests" },
      { id: 2, created_at: "2026-12-05T11:59:10Z", provider: "groq", model: "llama-3.3-70b", status_code: 429, failure_text: "rate limit" },
    ];
    const r1 = pollCcrEvents({
      uwHome: tmp,
      fromStart: true,
      now: () => t0,
      readBatch: ({ afterId }) => ({
        maxId: 2,
        rowAtWatermark: rows.find((x) => x.id === afterId) ?? null,
        rows: rows.filter((x) => x.id > afterId),
      }),
    });
    assert.equal(r1.eventsRecorded, 2);
    assert.equal(r1.watermark.id, 2);

    const health = loadHealthStore(uwPaths(tmp).healthFile);
    const summary = summarizeProviderHealth(health, "groq", { nowMs: t0.getTime() + 1000 });
    assert.equal(summary.providerStatus, "rate");
    assert.deepEqual(summary.sources, ["ccr"]);

    // Simulate DB truncation reset (maxId drops below watermark) with recovery OK row
    const t1 = new Date(t0.getTime() + 5000);
    const newRows = [{ id: 1, created_at: "2026-12-05T12:00:05Z", provider: "groq", model: "llama-3.3-70b", status_code: 200 }];
    const r2 = pollCcrEvents({
      uwHome: tmp,
      now: () => t1,
      readBatch: ({ afterId }) => ({
        maxId: 1,
        rowAtWatermark: null,
        rows: newRows.filter((x) => x.id > afterId),
      }),
    });
    assert.equal(r2.reset, true);
    assert.equal(r2.eventsRecorded, 1);
    const recovered = summarizeProviderHealth(loadHealthStore(uwPaths(tmp).healthFile), "groq", {
      nowMs: t1.getTime() + 1000,
    });
    assert.equal(recovered.providerStatus, "ok");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CCR ProbeTransport plugs into @uw/core TransportRegistry for bench sweeps & tool fidelity", async () => {
  const svc = { origin: "http://127.0.0.1:3456", token: "tok" };
  const fakeFetch = async (url, init) => {
    if (url.endsWith("/health")) return { ok: true, status: 200 };
    const body = JSON.parse(init.body);
    if (body.tools) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: [{ type: "tool_use", name: "get_weather", input: { city: "Tokyo" } }],
        }),
      };
    }
    const sse = 'data: {"delta":{"text":"hello"}}\n\ndata: {"usage":{"output_tokens":6}}\n\ndata: [DONE]\n\n';
    return { ok: true, status: 200, text: async () => sse };
  };

  const registry = createTransportRegistry();
  const ccr = registerCcrTransport(registry, { service: svc, fetchImpl: fakeFetch });
  assert.equal(registry.has("ccr"), true);

  const sweep = await runBenchSweep({
    transport: ccr,
    rows: [{ provider: "groq", model: "llama-3.3-70b", pricing: { inputPerMillion: 0, outputPerMillion: 0 } }],
  });
  assert.equal(sweep.probed, 1);
  assert.equal(sweep.store.records["groq/llama-3.3-70b"].byTransport.ccr.status, "ok");

  const fid = await probeToolFidelity(ccr, { provider: "groq", model: "llama-3.3-70b" });
  assert.equal(fid.ok, true);
  assert.equal(fid.tier, "pass");
});

test("picker helpers, syncCcrAdapter, and runCcrDoctor work cleanly end-to-end", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-ccr-e2e-"));
  try {
    const inv = sampleInventory();
    saveInventory(inv, uwPaths(tmp).inventoryFile);

    const rows = sortPickerRows(filterPickerRows(buildPickerRows(inv), { freeOnly: true }));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].selector, "groq,llama-3.3-70b");
    const table = formatPickerTable(rows);
    assert.ok(table.includes("llama-3.3-70b"));

    const ccrAppDir = path.join(tmp, "appdata");
    const ccrDir = path.join(ccrAppDir, "claude-code-router");
    fs.mkdirSync(ccrDir, { recursive: true });
    fs.writeFileSync(
      path.join(ccrDir, "service.json"),
      JSON.stringify({ url: "http://127.0.0.1:3456?ccr_web_token=t" }),
    );

    const backend = createFileEncBackend({ vaultDir: path.join(tmp, "vault"), passphrase: "pw" });
    backend.set("LLMKEY:groq.free", "gkey");
    backend.set("LLMKEY:openai.paid", "okey");

    const synced = await syncCcrAdapter({
      uwHome: tmp,
      backend,
      env: { CCR_INTERNAL_APP_DATA_DIR: ccrAppDir },
    });
    assert.equal(synced.ok, true);
    assert.equal(synced.providerCount, 2);

    applyPickerSelection({ configFile: synced.configFile, selector: "groq,llama-3.3-70b" });
    const cfg = JSON.parse(fs.readFileSync(synced.configFile, "utf8"));
    assert.equal(cfg.Router.default, "groq,llama-3.3-70b");

    const doc = await runCcrDoctor({
      uwHome: tmp,
      env: { CCR_INTERNAL_APP_DATA_DIR: ccrAppDir },
      fetchImpl: async () => ({ ok: true, status: 200 }),
    });
    assert.equal(doc.adapter, "ccr");
    assert.equal(doc.ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CCR health-watch telemetry and picker overlay unified cross-harness live model status", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-ccr-live-"));
  try {
    const t0 = new Date("2026-12-05T12:00:00.000Z");
    // 1. Poll CCR row with live latency/throughput metrics
    pollCcrEvents({
      uwHome: tmp,
      fromStart: true,
      now: () => t0,
      readBatch: ({ afterId }) => ({
        maxId: 1,
        rowAtWatermark: null,
        rows: afterId < 1
          ? [{
              id: 1,
              created_at: t0.toISOString(),
              provider: "groq",
              model: "llama-3.3-70b",
              status_code: 200,
              ttft_ms: 190,
              duration_ms: 1000,
              output_tokens: 80,
            }]
          : [],
      }),
    });

    // 2. Record a model-level 404 from another harness into the same shared health store
    recordOutcomes(
      [
        {
          provider: "openai",
          model: "gpt-4o-mini",
          source: "dsh",
          ok: false,
          httpStatus: 404,
          message: "model gone",
        },
      ],
      { filePath: uwPaths(tmp).healthFile, now: () => t0 },
    );

    const unified = loadUnifiedModelStatus({ uwHome: tmp, nowMs: t0.getTime() + 1000 });
    assert.equal(unified.models["groq/llama-3.3-70b"].status, "ok");
    assert.equal(unified.models["groq/llama-3.3-70b"].ttftMs, 190);
    assert.equal(unified.models["groq/llama-3.3-70b"].tokPerSec, 80);
    assert.equal(unified.models["openai/gpt-4o-mini"].status, "gone");
    assert.equal(unified.models["openai/gpt-4o-mini"].lastSource, "dsh");

    // 3. Picker overlays live cross-harness status: filters out 404 model and displays live TTFT
    const inv = sampleInventory();
    const healthStore = loadHealthStore(uwPaths(tmp).healthFile);
    const rows = buildPickerRows(inv, { healthStore, nowMs: t0.getTime() + 1000 });
    const openaiRow = rows.find((r) => r.selector === "openai,gpt-4o-mini");
    const groqRow = rows.find((r) => r.selector === "groq,llama-3.3-70b");
    assert.equal(openaiRow.modelStatus, "gone");
    assert.equal(openaiRow.effectiveStatus, "gone");
    assert.equal(openaiRow.liveSource, "dsh");
    assert.equal(groqRow.liveTtftMs, 190);
    assert.equal(groqRow.ttftMs, 190);

    const healthy = filterPickerRows(rows, { healthyOnly: true });
    assert.equal(healthy.length, 1);
    assert.equal(healthy[0].selector, "groq,llama-3.3-70b");
    assert.ok(formatPickerTable(rows).includes("gone"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
