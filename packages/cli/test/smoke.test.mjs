import test from "node:test";
import assert from "node:assert/strict";
import { CLI_VERSION, detectInstalledAdapters } from "../src/index.mjs";

test("@uw/cli detects installed optional adapters dynamically", async () => {
  assert.equal(typeof CLI_VERSION, "string");
  const res = await detectInstalledAdapters();
  assert.ok(Array.isArray(res.adapters));
  assert.ok(res.adapters.some((a) => a.id === "dsh"));
  assert.ok(res.adapters.some((a) => a.id === "ccr"));
});
