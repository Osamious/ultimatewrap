import test from "node:test";
import assert from "node:assert/strict";
import { ADAPTER_ID, describeAdapter } from "../src/index.mjs";

test("@uw/adapter-ccr loads cleanly in isolation", () => {
  assert.equal(ADAPTER_ID, "ccr");
  const info = describeAdapter();
  assert.equal(info.id, "ccr");
  assert.equal(info.router, "claude-code-router");
});
