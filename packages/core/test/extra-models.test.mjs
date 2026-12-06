import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  extractMentionedModels,
  mineMentionedModels,
  emptyExtraModels,
  addExtraModels,
  removeExtraModels,
  loadExtraModels,
  saveExtraModels,
  buildInventory,
} from "../src/inventory/index.mjs";
import { emptyBenchStore, setBenchRecord } from "../src/bench/index.mjs";

test("extractMentionedModels reads chat whitelists, Pydantic enums, available-model lists and suggestions; never half an id", () => {
  assert.deepEqual(
    extractMentionedModels('{"error":{"message":[{"msg":"Value error, Model must be one of the following: mercury, mercury-2, mercury-2.5, mercury-3-preview-1014, mercury-small"}]}}'),
    ["mercury", "mercury-2", "mercury-2.5", "mercury-3-preview-1014", "mercury-small"],
  );
  assert.deepEqual(
    extractMentionedModels("enum: Input should be 'Fanar', 'Fanar-Agentic', 'Fanar-C-2-27B' or 'Fanar-S-1-7B'"),
    ["Fanar", "Fanar-Agentic", "Fanar-C-2-27B", "Fanar-S-1-7B"],
  );
  assert.deepEqual(extractMentionedModels("Unknown model. Available models: alpha-1, beta-2"), ["alpha-1", "beta-2"]);
  assert.deepEqual(extractMentionedModels("Model not found. Did you mean 'gpt-6.1-sol'?"), ["gpt-6.1-sol"]);
  // clipped list: the trailing half id is dropped
  assert.deepEqual(extractMentionedModels("Model must be one of the following: mercury, mercury-2, merc…"), ["mercury", "mercury-2"]);
  // no enumeration, no names
  assert.deepEqual(extractMentionedModels("Add credits to continue, or switch to a free model"), []);
  assert.deepEqual(extractMentionedModels("Use /v1/images/generations instead."), []);
});

test("extra-models store: add/remove/load round-trip, merged into the inventory without duplicates", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uw-extra-"));
  const file = path.join(dir, "extra-models.json");
  let doc = emptyExtraModels();
  let r = addExtraModels(doc, "inceptionlabs", [{ id: "mercury-2", source: "mentioned", mentionedBy: "mercury-decide" }, "mercury-small", "../escape"]);
  assert.deepEqual(r.added, ["mercury-2", "mercury-small"], "denylisted ids are refused");
  doc = r.doc;
  saveExtraModels(doc, file);
  const back = loadExtraModels(file);
  assert.equal(back.providers.inceptionlabs.length, 2);
  assert.equal(back.providers.inceptionlabs[0].source, "mentioned");

  const inv = buildInventory({
    providers: { inceptionlabs: { baseUrl: "https://api.inceptionlabs.ai/v1", wire: "openai-completions" } },
    chosenKeys: { inceptionlabs: { id: "personal.inceptionlabs.free", tier: "free" } },
    discovered: { providers: { inceptionlabs: { outcome: "ok", models: ["mercury-3", "mercury-small"] } } },
    extraModels: back,
  });
  const ids = inv.models.filter((m) => m.provider === "inceptionlabs").map((m) => m.model);
  assert.deepEqual(ids, ["mercury-3", "mercury-small", "mercury-2"], "listed first, extras appended once");
  assert.equal(inv.models.find((m) => m.model === "mercury-2").provenance.extra, "mentioned");

  const rm = removeExtraModels(back, "inceptionlabs", ["mercury-2"]);
  assert.deepEqual(rm.removed, ["mercury-2"]);
});

test("mineMentionedModels re-reads the full refusal, probes each unlisted named model, and reports which answer", async () => {
  const fullErr = '{"error":{"message":[{"msg":"Value error, Model must be one of the following: mercury, mercury-2, mercury-3, mercury-coder"}]}}';
  const store = emptyBenchStore();
  setBenchRecord(store, "inceptionlabs/mercury-decide", { status: "nontext", transport: "direct", at: "2026-12-06T13:00:00Z", httpStatus: 400, message: "Value error, Model must be one of the following: mercury, merc…" });
  setBenchRecord(store, "inceptionlabs/mercury-3", { status: "ok", transport: "direct", at: "2026-12-06T13:00:00Z", httpStatus: 200, preview: "Hi" });
  const inventory = { models: [
    { provider: "inceptionlabs", model: "mercury-3", baseUrl: "https://x/v1", wire: "openai-completions", credentialTarget: "LLMKEY:k" },
    { provider: "inceptionlabs", model: "mercury-decide", baseUrl: "https://x/v1", wire: "openai-completions", credentialTarget: "LLMKEY:k" },
  ] };
  const calls = [];
  const transport = {
    name: "direct",
    probeChat: async (target, req) => {
      calls.push(`${target.model}@${req.maxTokens}`);
      if (target.model === "mercury-decide") return { ok: false, httpStatus: 400, errorText: fullErr };
      if (target.model === "mercury") return { ok: false, httpStatus: 403, errorText: '{"error":{"message":"Model `mercury` is only available to accounts created before February 24, 2026."}}' };
      if (target.model === "mercury-coder") return { ok: false, httpStatus: 403, errorText: "only available to accounts created before February 24, 2026" };
      return { ok: true, httpStatus: 200, text: `Hello from ${target.model}`, reasoningText: "", toolCalls: [] };
    },
  };
  const out = await mineMentionedModels({ store, inventory, transport, resolveTarget: async (row) => ({ ...row }) });
  const r = out.providers.inceptionlabs;
  assert.deepEqual(r.sources, ["mercury-decide"]);
  assert.deepEqual(r.candidates, ["mercury", "mercury-2", "mercury-coder"], "the listed mercury-3 is not a candidate; the clipped `merc…` never was");
  assert.deepEqual(r.verified.map((v) => v.id), ["mercury-2"]);
  assert.deepEqual(r.rejected.map((x) => `${x.id}:${x.status}`), ["mercury:auth", "mercury-coder:auth"]);
  assert.ok(calls.includes("mercury-decide@96"), "the source was re-called for its full refusal");
  assert.ok(calls.includes("mercury-2@1024"), "candidates are verified with a real budget");
});
