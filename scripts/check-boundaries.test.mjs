import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkBoundaries } from "./check-boundaries.mjs";

function withTempTree(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uw-bound-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("checkBoundaries passes on a clean modular workspace", () => {
  const res = withTempTree(
    {
      "packages/core/package.json": JSON.stringify({ name: "@uw/core", version: "0.1.0" }),
      "packages/core/src/index.mjs": "export const ok = true;\n",
      "packages/adapter-dsh/src/index.mjs": 'import { ok } from "@uw/core";\nexport { ok };\n',
      "packages/adapter-ccr/src/index.mjs": 'import { ok } from "@uw/core";\nexport { ok };\n',
    },
    (dir) => checkBoundaries(dir),
  );
  assert.equal(res.ok, true);
  assert.equal(res.violations.length, 0);
});

test("checkBoundaries catches core importing adapter, third-party deps, and cross-adapter leaks", () => {
  const res = withTempTree(
    {
      "packages/core/package.json": JSON.stringify({
        name: "@uw/core",
        dependencies: { lodash: "^4.0.0" },
      }),
      "packages/core/src/bad.mjs": 'import x from "@uw/adapter-ccr";\nconst y = "claude-code-router";\n',
      "packages/adapter-dsh/src/leak.mjs": 'import c from "@uw/adapter-ccr";\n',
      "packages/adapter-ccr/src/leak.mjs": 'import d from "@deepseek-ai/sdk";\n',
    },
    (dir) => checkBoundaries(dir),
  );
  assert.equal(res.ok, false);
  const ids = new Set(res.violations.map((v) => v.ruleId));
  assert.ok(ids.has("core-zero-third-party-deps"));
  assert.ok(ids.has("core-no-adapter-or-cli-import"));
  assert.ok(ids.has("core-no-ccr-coupling"));
  assert.ok(ids.has("dsh-no-ccr-coupling"));
  assert.ok(ids.has("ccr-no-dsh-coupling"));
});

test("checkBoundaries catches personal paths, private relay ports, and raw API keys", () => {
  const badHome = "C:\\Users\\" + "osami\\secret";
  const badPort = "http://127.0.0.1:" + "4517/v1";
  const badKey = "sk-proj-" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
  const res = withTempTree(
    {
      "docs/note.md": `path: ${badHome}\nrelay: ${badPort}\nkey: ${badKey}\n`,
    },
    (dir) => checkBoundaries(dir),
  );
  assert.equal(res.ok, false);
  const ids = new Set(res.violations.map((v) => v.ruleId));
  assert.ok(ids.has("personal-home-path"));
  assert.ok(ids.has("personal-relay-port"));
  assert.ok(ids.has("hardcoded-api-key"));
});
