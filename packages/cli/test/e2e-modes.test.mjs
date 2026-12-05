// End-to-end integration tests verifying all three supported UltimateWrap deployment modes:
//   1. DSH-only (`adapters: ["dsh"]`) — zero CCR loaded, `direct` transport
//   2. CCR-only (`adapters: ["ccr"]`) — zero DSH loaded, `ccr` transport
//   3. Dual-harness (`adapters: ["dsh", "ccr"]`) — shared vault/catalog/inventory/health, `direct` primary transport
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFileEncBackend, uwPaths } from "@uw/core";
import { runCli, defaultAdapterImporter } from "../src/index.mjs";

function makeFakeFetch({ ccrOrigin = "http://127.0.0.1:3456" } = {}) {
  return async (url, init = {}) => {
    // 1. Public 3-feed catalog endpoints
    if (url.includes("models.dev")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          groq: {
            id: "groq",
            name: "Groq",
            models: {
              "llama-3.3-70b-versatile": {
                id: "llama-3.3-70b-versatile",
                name: "Llama 3.3 70B",
                tool_call: true,
                modalities: { input: ["text"], output: ["text"] },
                limit: { context: 131072, output: 32768 },
                cost: { input: 0, output: 0 },
              },
            },
          },
        }),
      };
    }
    if (url.includes("litellm")) {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url.includes("openrouter.ai/api/v1/models")) {
      return { ok: true, status: 200, json: async () => ({ data: [] }) };
    }

    // 2. Direct provider discovery (`/models`)
    if (url === "https://api.groq.com/openai/v1/models") {
      const payload = JSON.stringify({
        data: [{ id: "llama-3.3-70b-versatile", context_window: 131072 }],
      });
      return { ok: true, status: 200, text: async () => payload, json: async () => JSON.parse(payload) };
    }

    // 3. Direct provider chat / tools probe (`/chat/completions`)
    if (url === "https://api.groq.com/openai/v1/chat/completions") {
      const body = JSON.parse(init.body ?? "{}");
      if (body.tools) {
        const sse =
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: "get_weather", arguments: JSON.stringify({ city: "Tokyo" }) },
                    },
                  ],
                },
              },
            ],
          })}\n\n` + "data: [DONE]\n\n";
        return { ok: true, status: 200, text: async () => sse };
      }
      const sse =
        'data: {"choices":[{"delta":{"content":"pong"}}]}\n\n' +
        'data: {"usage":{"prompt_tokens":10,"completion_tokens":4}}\n\n' +
        "data: [DONE]\n\n";
      return { ok: true, status: 200, text: async () => sse };
    }

    // 4. Optional local CCR endpoints
    if (url.startsWith(ccrOrigin)) {
      if (url.endsWith("/health")) return { ok: true, status: 200 };
      if (url.endsWith("/api/ccr/rpc")) {
        return { ok: true, status: 200, json: async () => ({ value: { ok: true } }) };
      }
      if (url.endsWith("/v1/messages")) {
        const body = JSON.parse(init.body ?? "{}");
        if (body.tools) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              content: [{ type: "tool_use", name: "get_weather", input: { city: "Tokyo" } }],
            }),
          };
        }
        const sse =
          'data: {"delta":{"text":"pong"}}\n\n' +
          'data: {"usage":{"input_tokens":10,"output_tokens":4}}\n\n' +
          "data: [DONE]\n\n";
        return { ok: true, status: 200, text: async () => sse };
      }
    }

    throw new Error(`Unexpected fetch URL in E2E test: ${url}`);
  };
}

async function seedGroq({ uwHome, vaultDir, backend, adapters, env }) {
  const initRes = await runCli(["init", "--adapters", adapters, "--backend", "file-enc", "--json"], {
    uwHome,
    vaultDir,
    backend,
    env,
  });
  assert.equal(initRes.exitCode, 0);
  const prov = await runCli(["provider", "add", "--from-template", "groq"], { uwHome, vaultDir, backend, env });
  assert.equal(prov.exitCode, 0);
  const key = await runCli(
    ["key", "add", "--provider", "groq", "--id", "groq.free", "--tier", "free", "--secret-env", "GROQ_API_KEY"],
    { uwHome, vaultDir, backend, env },
  );
  assert.equal(key.exitCode, 0);
}

test("Mode 1 (DSH-only): full refresh runs on direct transport and NEVER imports @uw/adapter-ccr", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-e2e-dsh-"));
  try {
    const uwHome = path.join(tmp, "uw");
    const vaultDir = path.join(tmp, "vault");
    const profileDir = path.join(tmp, "dsh-profile");
    fs.mkdirSync(profileDir, { recursive: true });
    const backend = createFileEncBackend({ vaultDir, passphrase: "pw" });
    const env = { GROQ_API_KEY: "test-groq-val" };

    await seedGroq({ uwHome, vaultDir, backend, adapters: "dsh", env });

    const imported = [];
    const spyingImporter = async (pkg) => {
      imported.push(pkg);
      if (pkg === "@uw/adapter-ccr") throw new Error("CCR adapter must never be imported in DSH-only mode");
      return defaultAdapterImporter(pkg);
    };

    const ref = await runCli(["refresh", "--profile-dir", profileDir, "--json"], {
      uwHome,
      vaultDir,
      backend,
      env,
      fetchImpl: makeFakeFetch(),
      adapterImporter: spyingImporter,
    });
    assert.equal(ref.exitCode, 0, ref.output);
    assert.equal(ref.data.stages.bench.transport, "direct");
    assert.equal(ref.data.stages.bench.probed, 1);
    assert.equal(ref.data.stages.fidelity.passed, 1);
    assert.equal(ref.data.stages.sync.adapters.dsh.ok, true);
    assert.equal(imported.includes("@uw/adapter-ccr"), false);

    // DSH artifacts materialized
    assert.ok(fs.existsSync(path.join(uwPaths(uwHome).stateDir, "catalog-export.json")));
    assert.ok(fs.existsSync(path.join(profileDir, "cordis.patch.yml")));

    const doc = await runCli(["doctor", "--profile-dir", profileDir, "--json"], {
      uwHome,
      vaultDir,
      backend,
      env,
      adapterImporter: spyingImporter,
      hasDshBin: () => true,
    });
    assert.equal(doc.exitCode, 0);
    assert.equal(doc.data.ok, true);
    assert.equal(Object.keys(doc.data.adapters).join(","), "dsh");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Mode 2 (CCR-only): full refresh runs on ccr transport and NEVER imports @uw/adapter-dsh", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-e2e-ccr-"));
  try {
    const uwHome = path.join(tmp, "uw");
    const vaultDir = path.join(tmp, "vault");
    const appData = path.join(tmp, "appdata");
    const ccrDir = path.join(appData, "claude-code-router");
    fs.mkdirSync(ccrDir, { recursive: true });
    fs.writeFileSync(
      path.join(ccrDir, "service.json"),
      JSON.stringify({ url: "http://127.0.0.1:3456?ccr_web_token=tok" }),
    );
    const backend = createFileEncBackend({ vaultDir, passphrase: "pw" });
    const env = { GROQ_API_KEY: "test-groq-val", CCR_INTERNAL_APP_DATA_DIR: appData };

    await seedGroq({ uwHome, vaultDir, backend, adapters: "ccr", env });

    const imported = [];
    const spyingImporter = async (pkg) => {
      imported.push(pkg);
      if (pkg === "@uw/adapter-dsh") throw new Error("DSH adapter must never be imported in CCR-only mode");
      return defaultAdapterImporter(pkg);
    };

    const ref = await runCli(["refresh", "--json"], {
      uwHome,
      vaultDir,
      backend,
      env,
      fetchImpl: makeFakeFetch(),
      adapterImporter: spyingImporter,
    });
    assert.equal(ref.exitCode, 0, ref.output);
    assert.equal(ref.data.stages.bench.transport, "ccr");
    assert.equal(ref.data.stages.bench.probed, 1);
    assert.equal(ref.data.stages.fidelity.passed, 1);
    assert.equal(ref.data.stages.sync.adapters.ccr.ok, true);
    assert.equal(imported.includes("@uw/adapter-dsh"), false);

    // CCR config materialized with groq provider
    const ccrCfg = JSON.parse(fs.readFileSync(path.join(ccrDir, "config.json"), "utf8"));
    assert.equal(ccrCfg.Providers.length, 1);
    assert.equal(ccrCfg.Providers[0].name, "groq");

    const doc = await runCli(["doctor", "--json"], {
      uwHome,
      vaultDir,
      backend,
      env,
      fetchImpl: makeFakeFetch(),
      adapterImporter: spyingImporter,
    });
    assert.equal(doc.exitCode, 0);
    assert.equal(doc.data.ok, true);
    assert.equal(Object.keys(doc.data.adapters).join(","), "ccr");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Mode 3 (Dual-harness): DSH + CCR share vault, catalog, inventory, and direct primary transport", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-e2e-dual-"));
  try {
    const uwHome = path.join(tmp, "uw");
    const vaultDir = path.join(tmp, "vault");
    const profileDir = path.join(tmp, "dsh-profile");
    fs.mkdirSync(profileDir, { recursive: true });
    const appData = path.join(tmp, "appdata");
    const ccrDir = path.join(appData, "claude-code-router");
    fs.mkdirSync(ccrDir, { recursive: true });
    fs.writeFileSync(
      path.join(ccrDir, "service.json"),
      JSON.stringify({ url: "http://127.0.0.1:3456?ccr_web_token=tok" }),
    );
    const backend = createFileEncBackend({ vaultDir, passphrase: "pw" });
    const env = { GROQ_API_KEY: "test-groq-val", CCR_INTERNAL_APP_DATA_DIR: appData };

    await seedGroq({ uwHome, vaultDir, backend, adapters: "dsh,ccr", env });

    const ref = await runCli(["refresh", "--profile-dir", profileDir, "--json"], {
      uwHome,
      vaultDir,
      backend,
      env,
      fetchImpl: makeFakeFetch(),
    });
    assert.equal(ref.exitCode, 0, ref.output);
    // Primary transport auto-resolves to direct when both DSH and CCR are enabled
    assert.equal(ref.data.stages.bench.transport, "direct");
    assert.equal(ref.data.stages.sync.adapters.dsh.ok, true);
    assert.equal(ref.data.stages.sync.adapters.ccr.ok, true);

    assert.ok(fs.existsSync(path.join(uwPaths(uwHome).stateDir, "catalog-export.json")));
    assert.ok(fs.existsSync(path.join(profileDir, "cordis.patch.yml")));
    assert.ok(fs.existsSync(path.join(ccrDir, "config.json")));

    const doc = await runCli(["doctor", "--profile-dir", profileDir, "--json"], {
      uwHome,
      vaultDir,
      backend,
      env,
      fetchImpl: makeFakeFetch(),
      hasDshBin: () => true,
    });
    assert.equal(doc.exitCode, 0);
    assert.equal(doc.data.ok, true);
    assert.deepEqual(Object.keys(doc.data.adapters).sort(), ["ccr", "dsh"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
