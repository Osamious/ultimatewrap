import test from "node:test";
import assert from "node:assert/strict";
import { buildInventory } from "../src/inventory/index.mjs";
import { listedChatOf } from "../src/inventory/builder.mjs";
import { runPolicyFunnel } from "../src/policy/funnel.mjs";
import { refineStatusForModel, reclassifyBenchStore, emptyBenchStore, setBenchRecord, getBenchRecord } from "../src/bench/index.mjs";

const baseRec = (provider, model, extra = {}) => ({
  provider,
  model,
  keyTier: "free",
  contextWindow: 128000,
  capabilities: { toolCalling: true, inputModalities: ["text"], outputModalities: ["text"] },
  pricing: { free: true, badge: "FREE", inputPerMillion: 0, outputPerMillion: 0 },
  bench: { primary: { status: "ok" } },
  health: { providerStatus: "ok", modelStatus: "ok" },
  ...extra,
});

test("buildInventory stamps autoRoute from the provider profile (absent = true)", () => {
  const inv = buildInventory({
    providers: {
      copilotlike: { baseUrl: "https://bridge.example.test/v1", wire: "openai-completions", autoRoute: false },
      normal: { baseUrl: "https://api.normal.test/v1", wire: "openai-completions" },
    },
    chosenKeys: {
      copilotlike: { id: "relay.copilotlike.free", tier: "free" },
      normal: { id: "personal.normal.free", tier: "free" },
    },
    discovered: { providers: {
      copilotlike: { outcome: "ok", models: ["gpt-a"] },
      normal: { outcome: "ok", models: ["model-b"] },
    } },
  });
  assert.equal(inv.models.find((m) => m.provider === "copilotlike").autoRoute, false);
  assert.equal(inv.models.find((m) => m.provider === "normal").autoRoute, true);
});

test("policy funnel drops autoRoute:false providers as manual-only, even when pinned in allow", () => {
  const recs = [baseRec("manual", "m1", { autoRoute: false }), baseRec("auto", "a1", { autoRoute: true }), baseRec("legacy", "l1")];
  const out = runPolicyFunnel(recs, { mode: "dynamic", allow: ["manual/m1"] });
  assert.equal(out.dropped["manual/m1"], "manual-only");
  assert.equal(out.counts.manualOnly, 1);
  const eligible = out.eligible.map((g) => g.selector);
  assert.ok(!eligible.includes("manual/m1"), "manual-only never eligible");
  assert.ok(eligible.includes("auto/a1"));
  assert.ok(eligible.includes("legacy/l1"), "a record without the field stays auto-routable");
});

test("listedChatOf reads the listing's boolean completion_chat only", () => {
  assert.equal(listedChatOf({ completion_chat: false, ocr: true }), false);
  assert.equal(listedChatOf({ completion_chat: true }), true);
  assert.equal(listedChatOf("chat"), null);
  assert.equal(listedChatOf({ vision: true }), null);
  assert.equal(listedChatOf(null), null);
});

test("buildInventory carries the listing's chat declaration as capabilities.listedChat", () => {
  const inv = buildInventory({
    providers: { mistral: { baseUrl: "https://api.mistral.ai/v1", wire: "openai-completions" } },
    chosenKeys: { mistral: { id: "personal.mistral.sub", tier: "sub" } },
    discovered: { providers: { mistral: { outcome: "ok", models: [
      { id: "mistral-ocr-latest", capability: { completion_chat: false, ocr: true } },
      { id: "mistral-small-latest", capability: { completion_chat: true } },
      "plain-id",
    ] } } },
  });
  const by = Object.fromEntries(inv.models.map((m) => [m.model, m.capabilities.listedChat]));
  assert.equal(by["mistral-ocr-latest"], false);
  assert.equal(by["mistral-small-latest"], true);
  assert.equal(by["plain-id"], undefined, "nothing said -> field absent");
});

test("refineStatusForModel: a listing-declared non-chat model refused as gone/error is nontext; account states untouched", () => {
  const err = '{"object":"error","message":"Invalid model: mistral-ocr-latest","type":"invalid_model","code":"1500"}';
  assert.equal(refineStatusForModel("gone", err, "mistral-ocr-latest", { listedChat: false }), "nontext");
  assert.equal(refineStatusForModel("error", err, "voxtral-mini-2602", { listedChat: false }), "nontext");
  assert.equal(refineStatusForModel("empty", "", "mistral-ocr-latest", { listedChat: false }), "nontext", "a declared non-chat model that answers nothing is nt");
  for (const s of ["auth", "pay", "rate", "timeout", "ok"]) {
    assert.equal(refineStatusForModel(s, err, "mistral-ocr-latest", { listedChat: false }), s, `${s} is never rewritten`);
  }
  assert.equal(refineStatusForModel("gone", err, "mistral-ocr-latest", { listedChat: true }), "gone", "a declared chat model that is refused really is gone");
  assert.equal(refineStatusForModel("gone", err, "mistral-ocr-latest"), "gone", "no declaration -> unchanged");
});

test("reclassifyBenchStore relabels stored gone records using the listing lookup", () => {
  const s = emptyBenchStore();
  const msg = "invalid_model: Invalid model: mistral-embed";
  setBenchRecord(s, "mistral/mistral-embed", { status: "gone", transport: "direct", at: "2026-12-06T17:00:00Z", httpStatus: 400, message: msg });
  setBenchRecord(s, "mistral/retired-chat", { status: "gone", transport: "direct", at: "2026-12-06T17:00:00Z", httpStatus: 400, message: "invalid_model: Invalid model: retired-chat" });
  const lookup = (p, m) => (p === "mistral" && m === "mistral-embed" ? false : null);
  const summary = reclassifyBenchStore(s, { listedChatOf: lookup });
  assert.equal(getBenchRecord(s, "mistral/mistral-embed").status, "nontext");
  assert.equal(getBenchRecord(s, "mistral/retired-chat").status, "gone");
  assert.equal(summary.changes["gone->nontext"], 1);
});
