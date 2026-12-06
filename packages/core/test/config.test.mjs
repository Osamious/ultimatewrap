import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SCHEMA_VERSION,
  ConfigError,
  defaultConfig,
  validateConfig,
  resolvePrimaryTransport,
  loadConfig,
  saveConfig,
  isKeyScheduledForRefresh,
  resolveUwHome,
  resolveVaultDir,
  uwPaths,
} from "../src/config/index.mjs";
import { normalizeCrossPlatformPath } from "../src/config/paths.mjs";

test("defaultConfig validates cleanly and loadConfig/saveConfig round-trip", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-cfg-"));
  try {
    const def = loadConfig(tmp);
    assert.equal(def.schemaVersion, SCHEMA_VERSION);
    assert.deepEqual(def.adapters, ["dsh"]);

    const custom = {
      ...defaultConfig(),
      adapters: ["dsh", "ccr"],
      vault: { backend: "file-enc", dir: "/tmp/vault" },
      schedule: {
        enabled: true,
        dayOfWeek: "monday",
        hour: 4,
        minute: 30,
        excludedKeys: ["LLMKEY:alpha.paid", "beta.free", "alpha.paid"],
      },
      dsh: {
        profileDirs: ["/tmp/p1", "/tmp/p2", "/tmp/p1"],
        policy: { mode: "dynamic", source: "all-providers", ctx: "256k" },
      },
    };
    saveConfig(custom, tmp);
    const reloaded = loadConfig(tmp);
    assert.deepEqual(reloaded.adapters, ["dsh", "ccr"]);
    assert.equal(reloaded.vault.backend, "file-enc");
    assert.equal(reloaded.schedule.dayOfWeek, "monday");
    assert.deepEqual(reloaded.schedule.excludedKeys, ["alpha.paid", "beta.free"]);
    assert.equal(isKeyScheduledForRefresh(reloaded.schedule, "alpha.paid"), false);
    assert.equal(isKeyScheduledForRefresh(reloaded.schedule, "LLMKEY:alpha.paid"), false);
    assert.equal(isKeyScheduledForRefresh(reloaded.schedule, "gamma.free"), true);
    assert.deepEqual(reloaded.dsh.profileDirs, ["/tmp/p1", "/tmp/p2"]);
    assert.equal(reloaded.dsh.policy.mode, "dynamic");
    assert.equal(reloaded.dsh.policy.ctx, "256k");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("validateConfig rejects unknown adapters, bad schema versions, and invalid ranges", () => {
  assert.throws(() => validateConfig({ schemaVersion: 99 }), ConfigError);
  assert.throws(() => validateConfig({ schemaVersion: 1, adapters: ["unknown"] }), ConfigError);
  assert.throws(() => validateConfig({ schemaVersion: 1, adapters: ["dsh", "dsh"] }), ConfigError);
  assert.throws(() => validateConfig({ schemaVersion: 1, vault: { backend: "bogus" } }), ConfigError);
  assert.throws(() => validateConfig({ schemaVersion: 1, schedule: { hour: 25 } }), ConfigError);
  assert.throws(() => validateConfig({ schemaVersion: 1, schedule: { excludedKeys: "not-an-array" } }), ConfigError);
  assert.throws(() => validateConfig({ schemaVersion: 1, schedule: { excludedKeys: [""] } }), ConfigError);
  assert.throws(() => validateConfig({ schemaVersion: 1, dsh: { profileDirs: [""] } }), ConfigError);
  assert.throws(() => validateConfig({ schemaVersion: 1, dsh: { policy: { mode: "bogus" } } }), ConfigError);
  assert.throws(() => validateConfig({ schemaVersion: 1, dsh: "bad" }), ConfigError);
});

test("resolvePrimaryTransport picks direct for dsh/both, ccr for ccr-only, and throws when ccr requested without adapter", () => {
  assert.equal(resolvePrimaryTransport({ adapters: ["dsh"], bench: { primaryTransport: "auto" } }), "direct");
  assert.equal(resolvePrimaryTransport({ adapters: ["dsh", "ccr"], bench: { primaryTransport: "auto" } }), "direct");
  assert.equal(resolvePrimaryTransport({ adapters: ["ccr"], bench: { primaryTransport: "auto" } }), "ccr");
  assert.equal(resolvePrimaryTransport({ adapters: ["dsh", "ccr"], bench: { primaryTransport: "ccr" } }), "ccr");
  assert.throws(
    () => resolvePrimaryTransport({ adapters: ["dsh"], bench: { primaryTransport: "ccr" } }),
    (err) => err instanceof ConfigError && err.code === "E_TRANSPORT_UNAVAILABLE",
  );
});

test("resolveUwHome, resolveVaultDir, and uwPaths honor env overrides", () => {
  const home = resolveUwHome({ env: { UW_HOME: "/custom/uw" }, homedir: "/home/u" });
  assert.ok(home.endsWith(path.join("custom", "uw")));
  const vdir = resolveVaultDir({ env: { UW_VAULT_DIR: "/custom/vault" }, homedir: "/home/u" });
  assert.ok(vdir.endsWith(path.join("custom", "vault")));
  const paths = uwPaths(home);
  assert.equal(paths.configFile, path.join(home, "config.json"));
  assert.equal(paths.inventoryFile, path.join(home, "catalog", "inventory.json"));
});

test("normalizeCrossPlatformPath converts Windows drive paths on Linux/WSL and /mnt paths on Windows", () => {
  assert.equal(
    normalizeCrossPlatformPath("C:\\Users\\demo\\.llmkeys", { platform: "linux" }),
    "/mnt/c/Users/demo/.llmkeys",
  );
  assert.equal(
    normalizeCrossPlatformPath("/mnt/d/work/vault", { platform: "win32" }),
    "D:\\work\\vault",
  );
  assert.equal(
    normalizeCrossPlatformPath("/home/demo/.uw", { platform: "linux" }),
    "/home/demo/.uw",
  );
});
