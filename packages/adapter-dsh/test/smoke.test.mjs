import test from "node:test";
import assert from "node:assert/strict";
import { ADAPTER_ID, describeAdapter } from "../src/index.mjs";

test("@uw/adapter-dsh loads cleanly in isolation", () => {
  assert.equal(ADAPTER_ID, "dsh");
  const info = describeAdapter();
  assert.equal(info.id, "dsh");
  assert.equal(info.router, "pi-ai");
});
