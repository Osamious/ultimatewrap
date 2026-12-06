import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadExtensions,
  runHook,
  collectSyntheticProviders,
  mergeSyntheticProviders,
} from "../src/extensions/index.mjs";

test("loadExtensions loads valid JSON/MJS extensions, isolates broken ones, and honors enabled/allowlist", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-ext-"));
  try {
    const extRoot = path.join(tmp, "extensions");
    // 1. Valid JSON manifest + entry
    const goodDir = path.join(extRoot, "local-probe");
    fs.mkdirSync(goodDir, { recursive: true });
    fs.writeFileSync(
      path.join(goodDir, "uw-extension.json"),
      JSON.stringify({ id: "local-probe", version: "1.0.0", entry: "./index.mjs" }),
    );
    fs.writeFileSync(
      path.join(goodDir, "index.mjs"),
      `export const healthProbes = [{ name: "relay", probe: async () => ({ ok: true, detail: "up" }) }];\n` +
        `export const beforeRefresh = [async (ctx) => ({ saw: ctx.tag })];\n`,
    );

    // 2. Broken JSON manifest (isolated)
    const badDir = path.join(extRoot, "broken-ext");
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, "uw-extension.json"), "{ invalid json");

    // 3. Path-escaping entry (isolated)
    const escapeDir = path.join(extRoot, "escape-ext");
    fs.mkdirSync(escapeDir, { recursive: true });
    fs.writeFileSync(
      path.join(escapeDir, "uw-extension.json"),
      JSON.stringify({ id: "escape-ext", entry: "../outside.mjs" }),
    );

    // Disabled config loads nothing
    const disabled = await loadExtensions({ uwHome: tmp, config: { extensions: { enabled: false, allow: [] } } });
    assert.equal(disabled.loaded.length, 0);
    assert.equal(disabled.errors.length, 0);

    // Enabled loads valid extension and records 2 errors without crashing
    const host = await loadExtensions({ uwHome: tmp, config: { extensions: { enabled: true, allow: [] } }, cacheBust: true });
    assert.equal(host.loaded.length, 1);
    assert.equal(host.loaded[0].id, "local-probe");
    assert.equal(host.errors.length, 2);

    const probeRes = await runHook(host, "healthProbes");
    assert.equal(probeRes.errors.length, 0);
    assert.deepEqual(probeRes.results[0].value, { ok: true, detail: "up" });

    const beforeRes = await runHook(host, "beforeRefresh", { tag: "weekly" });
    assert.deepEqual(beforeRes.results[0].value, { saw: "weekly" });

    // Allowlist skips non-listed extensions
    const allowOnly = await loadExtensions({
      uwHome: tmp,
      config: { extensions: { enabled: true, allow: ["nonexistent"] } },
      cacheBust: true,
    });
    assert.equal(allowOnly.loaded.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("collectSyntheticProviders and mergeSyntheticProviders normalize descriptors, isolate errors, and defer to real vault keys", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-ext-synth-"));
  try {
    const extDir = path.join(tmp, "extensions", "relay-ext");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, "uw-extension.json"),
      JSON.stringify({ id: "relay-ext", version: "1.0.0", entry: "./index.mjs" }),
    );
    fs.writeFileSync(
      path.join(extDir, "index.mjs"),
      [
        `export const syntheticProviders = [`,
        `  {`,
        `    provider: "demo-relay",`,
        `    key: { id: "relay.demo-relay.sub", tier: "sub" },`,
        `    profile: { baseUrl: "https://api.demo.test/v1", wire: "anthropic-messages", planCovered: true },`,
        `    discover: async () => ({ outcome: "ok", models: [{ id: "demo-1", contextWindow: 200000 }] }),`,
        `    probe: { baseUrl: "http://127.0.0.1:49991/v1", apiKey: "dummy", skipFidelity: true },`,
        `  },`,
        `  async () => ({ provider: "real-prov", key: { id: "relay.real-prov.sub", tier: "sub" }, profile: { baseUrl: "https://alt.test/v1", wire: "openai-completions" } }),`,
        `  async () => { throw new Error("boom"); },`,
        `];`,
      ].join("\n"),
    );

    const host = await loadExtensions({
      uwHome: tmp,
      config: { extensions: { enabled: true, allow: [] } },
      cacheBust: true,
    });
    assert.equal(host.loaded.length, 1);
    assert.equal(host.errors.length, 0);

    const synth = await collectSyntheticProviders(host, { uwHome: tmp });
    assert.equal(synth.errors.length, 1);
    assert.equal(synth.providers.length, 2);

    const demo = synth.byProvider.get("demo-relay");
    assert.equal(demo.key.id, "relay.demo-relay.sub");
    assert.equal(demo.key.credentialTarget, "LLMKEY:relay.demo-relay.sub");
    assert.equal(demo.key.tier, "sub");
    assert.equal(demo.probe.skipFidelity, true);
    assert.equal(typeof demo.discover, "function");

    const merged = mergeSyntheticProviders({
      providers: {
        "demo-relay": { baseUrl: "https://vault.demo.test/v1", wire: "anthropic-messages" },
        "real-prov": { baseUrl: "https://real.test/v1", wire: "openai-completions" },
      },
      chosenKeys: {
        "real-prov": { id: "personal.real-prov.paid", provider: "real-prov", tier: "paid" },
      },
      syntheticProviders: synth.providers,
    });

    assert.deepEqual(merged.applied, ["demo-relay"]);
    // Existing vault key wins over synthetic provider
    assert.equal(merged.chosenKeys["real-prov"].id, "personal.real-prov.paid");
    // Synthetic provider preserves vault baseUrl/wire while merging synthetic profile flags
    assert.equal(merged.providers["demo-relay"].baseUrl, "https://vault.demo.test/v1");
    assert.equal(merged.providers["demo-relay"].planCovered, true);
    assert.equal(merged.chosenKeys["demo-relay"].id, "relay.demo-relay.sub");
    assert.equal(merged.chosenKeys["demo-relay"].synthetic, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
