import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  credentialTarget,
  detectWsl,
  toWindowsPath,
  fromWindowsPath,
  resolveHostPath,
  resolveBackendName,
  createVaultBackend,
  createCredentialLookup,
  FileVaultError,
  ProviderValidationError,
  resolveWireProtocol,
  validateProviderProfile,
  validateCatalogAs,
  loadProviderTemplates,
  AmbiguousKeysError,
  saveProviders,
  filterRegistry,
  chooseKeys,
  addKey,
  removeKey,
  setKeyChoice,
  listKeys,
} from "../src/vault/index.mjs";

test("WSL detection, path conversion, and cross-platform backend selection", () => {
  assert.equal(detectWsl({ platform: "win32", env: {} }), false);
  assert.equal(detectWsl({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" } }), true);
  assert.equal(
    detectWsl({ platform: "linux", env: {}, readProcVersion: () => "Linux version 5.15-microsoft-standard" }),
    true,
  );
  assert.equal(
    detectWsl({ platform: "linux", env: {}, readProcVersion: () => "Linux version 6.8.0-generic" }),
    false,
  );

  assert.equal(toWindowsPath("/mnt/c/Users/dev/.llmkeys"), "C:\\Users\\dev\\.llmkeys");
  assert.equal(fromWindowsPath("C:\\Users\\dev\\.llmkeys"), "/mnt/c/Users/dev/.llmkeys");

  // Cross-platform host path translation (Windows <-> WSL <-> native POSIX)
  assert.deepEqual(resolveHostPath("/mnt/c/Users/dev/.dsh/profiles/tui", { platform: "win32" }), {
    path: "C:\\Users\\dev\\.dsh\\profiles\\tui",
    reachable: true,
    converted: true,
  });
  assert.equal(
    resolveHostPath("\\\\wsl.localhost\\Ubuntu\\home\\dev\\.dsh\\profiles\\tui", { platform: "win32" }).reachable,
    true,
  );
  assert.equal(
    resolveHostPath("/home/dev/.dsh/profiles/tui", { platform: "win32" }).reachable,
    false,
  );
  assert.deepEqual(
    resolveHostPath("C:\\Users\\dev\\.dsh\\profiles\\tui", {
      platform: "linux",
      isWsl: true,
      env: { WSL_DISTRO_NAME: "Ubuntu" },
    }),
    { path: "/mnt/c/Users/dev/.dsh/profiles/tui", reachable: true, converted: true },
  );
  assert.deepEqual(
    resolveHostPath("\\\\wsl.localhost\\Ubuntu\\home\\dev\\.dsh\\profiles\\tui", {
      platform: "linux",
      isWsl: true,
      env: { WSL_DISTRO_NAME: "Ubuntu" },
    }),
    { path: "/home/dev/.dsh/profiles/tui", reachable: true, converted: true },
  );
  assert.equal(
    resolveHostPath("\\\\wsl.localhost\\OtherDistro\\home\\dev", {
      platform: "linux",
      isWsl: true,
      env: { WSL_DISTRO_NAME: "Ubuntu" },
    }).reachable,
    false,
  );
  assert.equal(
    resolveHostPath("C:\\Users\\dev\\.dsh", { platform: "darwin", isWsl: false }).reachable,
    false,
  );

  assert.equal(resolveBackendName({ platform: "win32" }), "wincred");
  assert.equal(resolveBackendName({ platform: "darwin" }), "keychain");
  assert.equal(
    resolveBackendName({ platform: "linux", isWsl: true, hasCommand: (c) => c === "powershell.exe" }),
    "wsl-wincred",
  );
  assert.equal(
    resolveBackendName({ platform: "linux", isWsl: false, hasCommand: (c) => c === "secret-tool" }),
    "libsecret",
  );
  assert.equal(
    resolveBackendName({ platform: "linux", isWsl: false, hasCommand: () => false }),
    "file-enc",
  );
});

test("wincred & wsl-wincred backends exchange secrets strictly via stdin and support batchGet", () => {
  const mem = new Map();
  const seenCmds = [];
  const mockRun = (cmd, args, opts) => {
    seenCmds.push({ cmd, args });
    const req = JSON.parse(opts.input);
    if (req.op === "set") {
      mem.set(req.target, req.secret);
      return { status: 0, stdout: JSON.stringify({ ok: true }) };
    }
    if (req.op === "get") {
      return {
        status: 0,
        stdout: JSON.stringify({ found: mem.has(req.target), value: mem.get(req.target) ?? null }),
      };
    }
    if (req.op === "batchGet") {
      const out = {};
      for (const t of req.targets) if (mem.has(t)) out[t] = mem.get(t);
      return { status: 0, stdout: JSON.stringify(out) };
    }
    if (req.op === "delete") {
      return { status: 0, stdout: JSON.stringify({ deleted: mem.delete(req.target) }) };
    }
    return { status: 1, stdout: "" };
  };

  const win = createVaultBackend({ configured: "wincred", runCommand: mockRun });
  win.set("LLMKEY:openai.paid", "val-1");
  assert.equal(win.get("LLMKEY:openai.paid"), "val-1");
  assert.equal(seenCmds[0].cmd, "powershell");
  // Secret must never appear in argv
  assert.equal(seenCmds[0].args.join(" ").includes("val-1"), false);

  const wsl = createVaultBackend({ configured: "wsl-wincred", runCommand: mockRun });
  wsl.set("LLMKEY:groq.free", "val-2");
  assert.equal(seenCmds.at(-1).cmd, "powershell.exe");
  assert.deepEqual(wsl.batchGet(["LLMKEY:openai.paid", "LLMKEY:groq.free", "LLMKEY:missing"]), {
    "LLMKEY:openai.paid": "val-1",
    "LLMKEY:groq.free": "val-2",
  });
  assert.equal(wsl.delete("LLMKEY:groq.free"), true);
  assert.equal(wsl.has("LLMKEY:groq.free"), false);
});

test("wincred backend uses 30s default timeout, retries transient ETIMEDOUT once, and fails immediately on non-timeout errors", () => {
  let calls = 0;
  let seenTimeout = null;
  const transient = createVaultBackend({
    configured: "wincred",
    runCommand: (_cmd, _args, opts) => {
      calls += 1;
      seenTimeout = opts.timeout;
      if (calls === 1) {
        const err = new Error("spawnSync powershell ETIMEDOUT");
        err.code = "ETIMEDOUT";
        return { error: err, status: null, stdout: "" };
      }
      return { status: 0, stdout: JSON.stringify({ "LLMKEY:openai.paid": "val-retry" }) };
    },
  });
  assert.deepEqual(transient.batchGet(["LLMKEY:openai.paid"]), { "LLMKEY:openai.paid": "val-retry" });
  assert.equal(calls, 2);
  assert.equal(seenTimeout, 30_000);

  let nonTimeoutCalls = 0;
  const enoent = createVaultBackend({
    configured: "wincred",
    runCommand: () => {
      nonTimeoutCalls += 1;
      const err = new Error("spawnSync powershell ENOENT");
      err.code = "ENOENT";
      return { error: err, status: null, stdout: "" };
    },
  });
  assert.throws(() => enoent.get("LLMKEY:openai.paid"), /ENOENT/);
  assert.equal(nonTimeoutCalls, 1);
});

test("createCredentialLookup lazily prefetches via a single batchGet and caches hits/misses", () => {
  let getBackendCalls = 0;
  let batchCalls = 0;
  let singleCalls = 0;
  const backend = {
    batchGet(targets) {
      batchCalls += 1;
      assert.deepEqual(targets, ["LLMKEY:a", "LLMKEY:b"]);
      return { "LLMKEY:a": "secret-a" };
    },
    get(target) {
      singleCalls += 1;
      return target === "LLMKEY:extra" ? "secret-extra" : null;
    },
  };

  const lookup = createCredentialLookup(
    () => {
      getBackendCalls += 1;
      return backend;
    },
    ["LLMKEY:a", "LLMKEY:a", "LLMKEY:b", null, ""],
  );
  // Lazy: nothing called before first lookup
  assert.equal(getBackendCalls, 0);
  assert.equal(batchCalls, 0);

  assert.equal(lookup("LLMKEY:a"), "secret-a");
  assert.equal(lookup("LLMKEY:a"), "secret-a");
  assert.equal(lookup("LLMKEY:b"), null);
  assert.equal(lookup("LLMKEY:b"), null);
  assert.equal(batchCalls, 1);
  assert.equal(singleCalls, 0);

  // Non-prefetched target falls back once and caches
  assert.equal(lookup("LLMKEY:extra"), "secret-extra");
  assert.equal(lookup("LLMKEY:extra"), "secret-extra");
  assert.equal(singleCalls, 1);
});

test("libsecret and keychain backends pass secrets over stdin (never argv)", () => {
  const mem = new Map();
  const libCalls = [];
  const lib = createVaultBackend({
    configured: "libsecret",
    runCommand: (cmd, args, opts) => {
      libCalls.push({ cmd, args, input: opts.input });
      const op = args[0];
      const target = args[args.indexOf("target") + 1];
      if (op === "store") {
        mem.set(target, opts.input);
        return { status: 0, stdout: "" };
      }
      if (op === "lookup") {
        return mem.has(target) ? { status: 0, stdout: `${mem.get(target)}\n` } : { status: 1, stdout: "" };
      }
      if (op === "clear") {
        return { status: mem.delete(target) ? 0 : 1, stdout: "" };
      }
      return { status: 1, stdout: "" };
    },
  });
  lib.set("LLMKEY:a", "secret-lib");
  assert.equal(libCalls[0].args.includes("secret-lib"), false);
  assert.equal(lib.get("LLMKEY:a"), "secret-lib");
  assert.equal(lib.delete("LLMKEY:a"), true);

  const kcMem = new Map();
  const kcCalls = [];
  const kc = createVaultBackend({
    configured: "keychain",
    runCommand: (cmd, args, opts) => {
      kcCalls.push({ cmd, args, input: opts.input });
      if (args[0] === "-i") {
        const m = /-a "([^"]+)" -w "([^"]+)"/.exec(opts.input);
        kcMem.set(m[1], m[2]);
        return { status: 0, stdout: "" };
      }
      if (args[0] === "find-generic-password") {
        const t = args[args.indexOf("-a") + 1];
        return kcMem.has(t) ? { status: 0, stdout: `${kcMem.get(t)}\n` } : { status: 44, stdout: "" };
      }
      if (args[0] === "delete-generic-password") {
        const t = args[args.indexOf("-a") + 1];
        return { status: kcMem.delete(t) ? 0 : 44, stdout: "" };
      }
      return { status: 1, stdout: "" };
    },
  });
  kc.set("LLMKEY:b", "secret-kc");
  assert.deepEqual(kcCalls[0].args, ["-i"]);
  assert.equal(kc.get("LLMKEY:b"), "secret-kc");
  assert.equal(kc.delete("LLMKEY:b"), true);
});

test("file-enc backend encrypts with AES-256-GCM, rejects wrong passphrase, and detects tampering", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-fileenc-"));
  try {
    const backend = createVaultBackend({ configured: "file-enc", vaultDir: tmp, passphrase: "strong-passphrase" });
    backend.set("LLMKEY:openai.paid", "super-secret-value");
    assert.equal(backend.get("LLMKEY:openai.paid"), "super-secret-value");
    assert.equal(backend.has("LLMKEY:openai.paid"), true);

    // Ensure ciphertext file does not contain plaintext secret
    const rawDisk = fs.readFileSync(backend.filePath, "utf8");
    assert.equal(rawDisk.includes("super-secret-value"), false);

    // Wrong passphrase fails cleanly
    const wrong = createVaultBackend({ configured: "file-enc", vaultDir: tmp, passphrase: "wrong-passphrase" });
    assert.throws(() => wrong.get("LLMKEY:openai.paid"), (err) => err instanceof FileVaultError && err.code === "E_VAULT_DECRYPT");

    // Tampered ciphertext fails auth tag verification
    const parsed = JSON.parse(rawDisk);
    const buf = Buffer.from(parsed.ciphertext, "base64");
    buf[0] ^= 0xff;
    parsed.ciphertext = buf.toString("base64");
    fs.writeFileSync(backend.filePath, JSON.stringify(parsed), "utf8");
    assert.throws(() => backend.get("LLMKEY:openai.paid"), (err) => err instanceof FileVaultError && err.code === "E_VAULT_DECRYPT");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("providers validation blocks auth headers in extraHeaders, detects catalogAs cycles, and validates shipped templates", () => {
  assert.equal(resolveWireProtocol({ wire: "gemini" }), "google-generative-ai");
  assert.throws(
    () =>
      validateProviderProfile({
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        wire: "openai",
        extraHeaders: { Authorization: "Bearer nope" },
      }),
    (err) => err instanceof ProviderValidationError && err.code === "E_AUTH_HEADER_FORBIDDEN",
  );
  assert.throws(
    () => validateCatalogAs({ a: { catalogAs: "b" }, b: { catalogAs: "a" } }),
    (err) => err instanceof ProviderValidationError && err.code === "E_CATALOG_AS_CYCLE",
  );

  const tpl = loadProviderTemplates();
  assert.ok(tpl.providers.length >= 15);
  for (const p of tpl.providers) {
    validateProviderProfile(p);
  }
});

test("vault metadata store lifecycle, filterRegistry, and multi-key tie-break enforcement", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-store-"));
  try {
    const backend = createVaultBackend({ configured: "file-enc", vaultDir: tmp, passphrase: "test" });
    saveProviders(
      {
        openai: { baseUrl: "https://api.openai.com/v1", wire: "openai-completions" },
        groq: { baseUrl: "https://api.groq.com/openai/v1", wire: "openai-completions" },
      },
      tmp,
    );

    addKey({ vaultDir: tmp, backend, id: "openai.primary", provider: "openai", secret: "k1", tier: "paid" });
    addKey({ vaultDir: tmp, backend, id: "openai.backup", provider: "openai", secret: "k2", tier: "paid" });
    addKey({ vaultDir: tmp, backend, id: "openai.admin", provider: "openai", secret: "k3", tier: "management" });
    addKey({ vaultDir: tmp, backend, id: "groq.free", provider: "groq", secret: "k4", tier: "free" });

    assert.equal(credentialTarget("groq.free"), "LLMKEY:groq.free");
    const keys = listKeys({ vaultDir: tmp, backend });
    assert.equal(keys.length, 4);
    assert.equal(keys.every((k) => k.hasSecret === true), true);

    const filtered = filterRegistry(keys, {
      openai: { baseUrl: "https://api.openai.com/v1", wire: "openai-completions" },
      groq: { baseUrl: "https://api.groq.com/openai/v1", wire: "openai-completions" },
    });
    assert.equal(filtered.length, 3); // management excluded

    // Two keys for openai without choice throws AmbiguousKeysError
    assert.throws(
      () => chooseKeys(filtered, {}),
      (err) => err instanceof AmbiguousKeysError && err.ambiguous[0].provider === "openai",
    );

    const choices = setKeyChoice({ vaultDir: tmp, provider: "openai", id: "openai.primary" });
    const chosen = chooseKeys(filtered, choices);
    assert.equal(chosen.openai.id, "openai.primary");
    assert.equal(chosen.groq.id, "groq.free");

    const rem = removeKey({ vaultDir: tmp, backend, id: "openai.backup" });
    assert.equal(rem.deletedSecret, true);
    assert.equal(rem.removedMeta, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
