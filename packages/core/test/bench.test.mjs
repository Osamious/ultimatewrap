import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createTransportRegistry,
  createDirectTransport,
  createSseParser,
  classifyHttpFailure,
  runBenchSweep,
  probeToolFidelity,
  emptyBenchStore,
  getBenchRecord,
  setBenchRecord,
  saveBenchStore,
  loadBenchStore,
  benchKey,
} from "../src/bench/index.mjs";

function sseResponse(events, status = 200) {
  const chunks = events.map((e) => new TextEncoder().encode(e));
  let idx = 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    body: {
      getReader() {
        return {
          async read() {
            if (idx >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: chunks[idx++] };
          },
        };
      },
    },
    text: async () => events.join(""),
  };
}

test("createSseParser handles split CRLF chunks and [DONE]", () => {
  const p = createSseParser();
  assert.deepEqual(p.push('data: {"a":1}\r'), []);
  const evs = p.push('\n\r\ndata: [DONE]\n\n');
  assert.equal(evs.length, 2);
  assert.deepEqual(evs[0].data, { a: 1 });
  assert.equal(evs[1].type, "[DONE]");
});

test("classifyHttpFailure accurately categorizes auth, pay, rate, gone, and transient 5xx", () => {
  assert.equal(classifyHttpFailure(401, "invalid api key"), "auth");
  assert.equal(classifyHttpFailure(402, "insufficient credits"), "pay");
  assert.equal(classifyHttpFailure(429, "rate limit exceeded"), "rate");
  assert.equal(classifyHttpFailure(404, "model not found"), "gone");
  assert.equal(classifyHttpFailure(500, "model not found in KV cache, retrying"), "error");
  assert.equal(classifyHttpFailure(400, "Model not exist."), "gone");
});

test("direct transport streams OpenAI, Anthropic, and Google SSE without any gateway", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (url.includes("/chat/completions")) {
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"world!"}}],"usage":{"prompt_tokens":10,"completion_tokens":4}}\n\n',
        "data: [DONE]\n\n",
      ]);
    }
    if (url.includes("/v1/messages")) {
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi there"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":3}}\n\n',
      ]);
    }
    if (url.includes(":streamGenerateContent")) {
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Hola amigo"}]}}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":2}}\n\n',
      ]);
    }
    throw new Error(`unexpected url ${url}`);
  };

  const direct = createDirectTransport({ fetchImpl: fakeFetch });
  const registry = createTransportRegistry([direct]);
  assert.deepEqual(registry.names(), ["direct"]);

  const r1 = await direct.probeChat({
    provider: "openai",
    model: "gpt-4o-mini",
    wire: "openai-completions",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-test",
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.text, "Hello world!");
  assert.equal(r1.usage.outputTokens, 4);

  const r2 = await direct.probeChat({
    provider: "anthropic",
    model: "claude-sonnet-4",
    wire: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    apiKey: "sk-ant-test",
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.text, "Hi there");
  assert.equal(r2.usage.inputTokens, 12);

  const r3 = await direct.probeChat({
    provider: "google",
    model: "gemini-2.5-flash",
    wire: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    apiKey: "AIza-test",
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.text, "Hola amigo");
  assert.equal(calls.length, 3);
});

test("runBenchSweep enforces TTL reuse, row-cost ceiling, spend cap, provider-auth skip, and multi-transport storage", async () => {
  const probedModels = [];
  const fakeTransport = {
    name: "direct",
    healthCheck: async () => ({ ok: true }),
    probeChat: async (target) => {
      probedModels.push(target.model);
      if (target.provider === "badauth") {
        return { ok: false, httpStatus: 401, errorText: "invalid key", usage: {} };
      }
      return {
        ok: true,
        httpStatus: 200,
        ttftMs: 120,
        durationMs: 300,
        text: "Hello there friend today!",
        reasoningText: "",
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    },
  };

  const store = emptyBenchStore();
  // Pre-seed one fresh record for direct transport
  setBenchRecord(store, benchKey("p1", "cached-model"), {
    status: "ok",
    transport: "direct",
    at: "2026-12-04T00:00:00.000Z",
    preview: "Hi",
  });

  const rows = [
    { provider: "p1", model: "cached-model", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
    { provider: "p1", model: "expensive", pricing: { inputPerMillion: 0, outputPerMillion: 5000 } }, // > $0.10 row ceiling
    { provider: "p1", model: "good-free", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
    { provider: "badauth", model: "m1", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
    { provider: "badauth", model: "m2", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
  ];

  const res = await runBenchSweep({
    transport: fakeTransport,
    rows,
    store,
    ttlDays: 6,
    now: () => new Date("2026-12-05T12:00:00.000Z"),
  });

  assert.equal(res.ok, true);
  assert.equal(res.reused, 1);
  assert.equal(res.probed, 2); // good-free + badauth/m1
  assert.equal(res.skipped, 2); // expensive (row-cost) + badauth/m2 (provider-auth)
  assert.deepEqual(probedModels, ["good-free", "m1"]);
  assert.equal(getBenchRecord(store, "p1/good-free", "direct").status, "ok");
  assert.equal(getBenchRecord(store, "badauth/m2", "direct").skipReason, "provider-auth");

  // Also test storing a secondary transport record without overwriting primary
  setBenchRecord(
    store,
    "p1/good-free",
    { status: "error", transport: "ccr", at: "2026-12-05T12:01:00.000Z", message: "ccr quirk" },
    { setAsPrimary: false },
  );
  assert.equal(getBenchRecord(store, "p1/good-free").transport, "direct");
  assert.equal(getBenchRecord(store, "p1/good-free", "ccr").status, "error");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uw-bench-"));
  try {
    const file = path.join(tmp, "bench.json");
    saveBenchStore(store, file);
    const reloaded = loadBenchStore(file);
    assert.equal(getBenchRecord(reloaded, "p1/good-free", "direct").status, "ok");
    assert.equal(getBenchRecord(reloaded, "p1/good-free", "ccr").status, "error");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("probeToolFidelity validates structured tool call through direct transport", async () => {
  const fakeFetch = async () =>
    sseResponse([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_weather","arguments":"{\\"city\\":\\"To"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"kyo\\",\\"unit\\":\\"celsius\\"}"}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ]);
  const direct = createDirectTransport({ fetchImpl: fakeFetch });
  const res = await probeToolFidelity(direct, {
    provider: "openai",
    model: "gpt-4o-mini",
    wire: "openai-completions",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-test",
  });
  assert.equal(res.ok, true);
  assert.equal(res.tier, "pass");
  assert.equal(res.transport, "direct");
});
