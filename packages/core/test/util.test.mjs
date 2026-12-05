import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  writeAtomic,
  writeJsonAtomic,
  readJsonOr,
  readJsonStrict,
  acquireLock,
  lockIsStale,
  EXIT_BUSY,
  redactMessage,
  redactClip,
  sanitizeDisplay,
  sanitizeCells,
  admitId,
  classifyRefusal,
} from "../src/util/index.mjs";

test("atomic file read/write round-trips cleanly and readJsonOr handles missing/corrupt files", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-util-"));
  try {
    const f = path.join(tmp, "nested", "data.json");
    assert.deepEqual(readJsonOr(f, { fallback: true }), { fallback: true });
    writeJsonAtomic(f, { a: 1, b: "ok" });
    assert.deepEqual(readJsonStrict(f), { a: 1, b: "ok" });

    const txt = path.join(tmp, "note.txt");
    writeAtomic(txt, "hello\n");
    assert.equal(fs.readFileSync(txt, "utf8"), "hello\n");

    const bad = path.join(tmp, "bad.json");
    fs.writeFileSync(bad, "{not-json", "utf8");
    assert.equal(readJsonOr(bad, null), null);
    assert.throws(() => readJsonStrict(bad));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("acquireLock enforces exclusivity, owner-safe release, and dead-PID stale recovery", () => {
  assert.equal(EXIT_BUSY, 75);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-lock-"));
  try {
    const lockFile = path.join(tmp, "refresh.lock");
    const first = acquireLock(lockFile, { staleMs: 60_000, heartbeatMs: 10_000 });
    assert.ok(first);
    assert.equal(acquireLock(lockFile, { staleMs: 60_000 }), null);

    first.release();
    assert.equal(fs.existsSync(lockFile), false);

    // Simulate dead-PID stale lock
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, token: "old" }), "utf8");
    assert.equal(lockIsStale(lockFile, { staleMs: 60_000 }), true);

    const reclaimed = acquireLock(lockFile, { staleMs: 60_000 });
    assert.ok(reclaimed);
    reclaimed[Symbol.dispose]();
    assert.equal(fs.existsSync(lockFile), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("redactMessage and redactClip scrub API keys, bearer tokens, query params, and stay idempotent", () => {
  const fakeSk = "sk-ant-" + "1234567890abcdef";
  const fakeG = "AIza" + "SyA12345678901234567890123456789";
  const raw = `Auth failed: Bearer tok_1234567890abcd and ${fakeSk} and ${fakeG} and ?key=secret999`;
  const once = redactMessage(raw);
  assert.equal(once.includes("tok_1234567890abcd"), false);
  assert.equal(once.includes(fakeSk), false);
  assert.equal(once.includes("AIzaSyA"), false);
  assert.equal(once.includes("secret999"), false);
  assert.equal(redactMessage(once), once);

  const clipped = redactClip(`prefix ${"sk-" + "1234567890abcdef123456"} ${"x".repeat(100)}`, 40);
  assert.ok(clipped.length <= 40);
  assert.equal(clipped.includes("sk-123456"), false);
});

test("sanitizeDisplay, sanitizeCells, and admitId block escapes, bidi, and path traversal", () => {
  assert.equal(sanitizeDisplay("\x1b[31mhello\x1b[0m\u202Eworld"), "helloworld");
  assert.equal(sanitizeCells("ok-model", 10), "ok-model");
  assert.equal(admitId("openai/gpt-4o"), "openai/gpt-4o");
  assert.equal(admitId("../etc/passwd"), null);
  assert.equal(classifyRefusal("bad\nid"), "control-char");
  assert.equal(classifyRefusal("a b"), "whitespace");
});
