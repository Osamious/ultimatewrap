import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DISCOVERED_SCHEMA,
  REASONS,
  listingProfileFor,
  resolveListingUrl,
  parseListingPayload,
  buildAuthHeaders,
  discoverProvider,
  discoverAll,
  saveDiscovered,
  loadDiscovered,
} from "../src/discovery/index.mjs";

function mockResponse(status, body, headers = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => headers[String(k).toLowerCase()] ?? null,
    },
    text: async () => text,
  };
}

test("listingProfileFor distinguishes null (no-endpoint) from undefined (defaults)", () => {
  assert.equal(listingProfileFor({ listing: null }), null);
  const def = listingProfileFor({});
  assert.equal(def.url, "/models");
  assert.deepEqual(def.envelope, ["data", "models", "result"]);
});

test("resolveListingUrl enforces HTTPS except loopback and rejects userinfo/query", () => {
  assert.equal(resolveListingUrl({ baseUrl: "http://api.example.com/v1" }).reason, REASONS.NOT_HTTPS);
  assert.equal(resolveListingUrl({ baseUrl: "http://127.0.0.1:11434/v1" }).ok, true);
  assert.equal(resolveListingUrl({ baseUrl: "https://user:pass@api.example.com/v1" }).reason, REASONS.USERINFO);
  assert.equal(resolveListingUrl({ baseUrl: "https://api.example.com/v1" }, { url: "/models?key=secret" }).reason, REASONS.QUERY_STRING);
  assert.equal(resolveListingUrl({ baseUrl: "https://api.openai.com/v1" }).url, "https://api.openai.com/v1/models");
});

test("parseListingPayload separates empty from unsupported-shape and extracts metadata", () => {
  const empty = parseListingPayload({ data: [] });
  assert.equal(empty.outcome, "empty");

  const bad = parseListingPayload({ unexpected: { foo: 1 }, other: true });
  assert.equal(bad.outcome, "unsupported-shape");
  assert.deepEqual(bad.observedKeys, ["unexpected", "other"]);

  const ok = parseListingPayload(
    {
      models: [
        { name: "models/gemini-2.5-pro", inputTokenLimit: 1048576, outputTokenLimit: 65536 },
        { name: "models/gemini-2.5-pro" }, // duplicate
        { name: "  \x1b[31mbad id\x1b[0m  " }, // whitespace rejected
      ],
    },
    { ...listingProfileFor({}), stripPrefix: "models/" },
  );
  assert.equal(ok.outcome, "ok");
  assert.equal(ok.models.length, 1);
  assert.equal(ok.models[0].id, "gemini-2.5-pro");
  assert.equal(ok.models[0].contextWindow, 1048576);
  assert.equal(ok.models[0].maxOutputTokens, 65536);
});

test("buildAuthHeaders adapts per wire protocol and blocks auth overrides in extraHeaders", () => {
  const oai = buildAuthHeaders({ wire: "openai-completions", extraHeaders: { Authorization: "evil", "X-Custom": "1" } }, "sk-1");
  assert.equal(oai.Authorization, "Bearer sk-1");
  assert.equal(oai["X-Custom"], "1");

  const anth = buildAuthHeaders({ wire: "anthropic-messages" }, "sk-ant");
  assert.equal(anth["x-api-key"], "sk-ant");
  assert.equal(anth["anthropic-version"], "2023-06-01");

  const goog = buildAuthHeaders({ wire: "google-generative-ai" }, "AIza-1");
  assert.equal(goog["x-goog-api-key"], "AIza-1");
});

test("discoverProvider handles all six outcomes and discoverAll preserves stale models on error", async () => {
  const fakeFetch = async (url) => {
    if (url.includes("ok.example")) return mockResponse(200, { data: [{ id: "m1", context_length: 128000 }] });
    if (url.includes("auth.example")) return mockResponse(401, { error: "bad key" });
    if (url.includes("rate.example")) return mockResponse(429, { error: "slow down" });
    if (url.includes("redir.example")) return mockResponse(302, "");
    return mockResponse(500, "oops");
  };

  const noEp = await discoverProvider({ provider: "none", baseUrl: "https://ok.example/v1", listing: null }, "k", { fetchImpl: fakeFetch });
  assert.equal(noEp.outcome, "no-endpoint");

  const auth = await discoverProvider({ provider: "a", baseUrl: "https://auth.example/v1" }, "k", { fetchImpl: fakeFetch });
  assert.equal(auth.outcome, "auth");

  const rate = await discoverProvider({ provider: "r", baseUrl: "https://rate.example/v1" }, "k", { fetchImpl: fakeFetch });
  assert.equal(rate.outcome, "error");
  assert.equal(rate.reason, REASONS.RATE_LIMIT);

  const redir = await discoverProvider({ provider: "rd", baseUrl: "https://redir.example/v1" }, "k", { fetchImpl: fakeFetch });
  assert.equal(redir.reason, REASONS.REDIRECT);

  const prev = {
    schemaVersion: DISCOVERED_SCHEMA,
    providers: {
      flaky: { provider: "flaky", outcome: "ok", checkedAt: "2026-12-01T00:00:00.000Z", models: [{ id: "old-m" }] },
    },
  };
  const all = await discoverAll(
    [
      { provider: "good", baseUrl: "https://ok.example/v1" },
      { provider: "flaky", baseUrl: "https://err.example/v1" },
    ],
    () => "secret",
    { fetchImpl: fakeFetch, previousDoc: prev },
  );
  assert.equal(all.providers.good.outcome, "ok");
  assert.equal(all.providers.flaky.outcome, "error");
  assert.deepEqual(all.providers.flaky.staleModels, [{ id: "old-m" }]);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-disc-"));
  try {
    const f = path.join(tmp, "discovered.json");
    saveDiscovered(all, f);
    const loaded = loadDiscovered(f);
    assert.equal(loaded.providers.good.models[0].id, "m1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
