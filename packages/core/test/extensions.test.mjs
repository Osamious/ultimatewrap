import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadExtensions, runHook } from "../src/extensions/index.mjs";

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
