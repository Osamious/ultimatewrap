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
  extractErrorMessage,
  detectHttp200Notice,
  reclassifyBenchStore,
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

  const events = [];
  const res = await runBenchSweep({
    transport: fakeTransport,
    rows,
    store,
    ttlDays: 6,
    interleaveProviders: false,
    now: () => new Date("2026-12-05T12:00:00.000Z"),
    onResult: (key, rec, meta) => events.push({ key, status: rec.status, skipReason: rec.skipReason, meta }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.reused, 1);
  assert.equal(res.probed, 2); // good-free + badauth/m1
  assert.equal(res.skipped, 2); // expensive (row-cost) + badauth/m2 (provider-auth)
  assert.deepEqual(probedModels, ["good-free", "m1"]);
  assert.equal(events.length, 4);
  assert.equal(events[0].key, "p1/expensive");
  assert.equal(events[0].meta.index, 2);
  assert.equal(events[0].meta.total, 5);
  assert.equal(events[0].meta.reused, 1);
  assert.equal(events[0].meta.action, "skipped");
  assert.equal(events[1].key, "p1/good-free");
  assert.equal(events[1].meta.index, 3);
  assert.equal(events[1].meta.probed, 1);
  assert.equal(events[1].meta.action, "probed");
  assert.equal(events[3].key, "badauth/m2");
  assert.equal(events[3].meta.index, 5);
  assert.equal(events[3].meta.skipped, 2);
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

test("classifyHttpFailure and extractErrorMessage handle audited provider failure modes accurately", () => {
  // tokenrouter 403 insufficient_user_quota -> pay
  assert.equal(
    classifyHttpFailure(
      403,
      '{"error":{"message":"Forbidden. (request id: 123)","type":"api_error","code":"insufficient_user_quota"}}',
    ),
    "pay",
  );
  // nscale 429 singular insufficient credit -> pay
  assert.equal(
    classifyHttpFailure(429, '{"error":{"message":"You have insufficient credit to run this request","type":"rate_limit_error"}}'),
    "pay",
  );
  // nousresearch 404 low credits -> pay (not gone!)
  assert.equal(
    classifyHttpFailure(
      404,
      '{"status":404,"message":"Model \'anthropic/claude-sonnet-5.5\' requires available credits. Your account balance is too low to use paid models — add credits"}',
    ),
    "pay",
  );
  // bigmodel 429 Chinese insufficient balance -> pay
  assert.equal(classifyHttpFailure(429, '{"error":{"code":"1113","message":"余额不足或无可用资源包,请充值。"}}'), "pay");
  // infron 429 requires balance -> pay
  assert.equal(
    classifyHttpFailure(429, '{"error":{"message":"Free model requires Team balance greater than $4.499999."}}'),
    "pay",
  );
  // cloudflare / xkiro 403 plan paywall -> pay
  assert.equal(
    classifyHttpFailure(403, '{"errors":[{"message":"AiError: Model @cf/x is not available on the Workers Free plan"}]}'),
    "pay",
  );
  assert.equal(
    classifyHttpFailure(
      403,
      '{"error":{"message":"openai/gpt-6.2-astra is currently available on the Ultra and Power plans, or with pay-as-you-go credit."}}',
    ),
    "pay",
  );
  // beatapi / apinex / cohere 429 RPM rate limits mentioning upgrade/top-up -> stay rate!
  assert.equal(
    classifyHttpFailure(
      429,
      '{"error":{"code":"rate_limit_exceeded","message":"Rate limit exceeded: at most 1 successful requests per 1 minute(s). Retry after 60 seconds. Free-tier keys are limited until the first top-up."}}',
    ),
    "rate",
  );
  assert.equal(
    classifyHttpFailure(
      429,
      '{"error":{"message":"Rate limit exceeded. Max 15 requests per minute for this account. Retry in 54s. Upgrade to 30-200 RPM"}}',
    ),
    "rate",
  );
  assert.equal(
    classifyHttpFailure(
      429,
      '{"error":{"message":"You are using a Trial key, which is limited to 20 API calls / minute. Upgrade to a Production key."}}',
    ),
    "rate",
  );
  // hashneuronspace 403 transient retry -> error (not auth)
  assert.equal(
    classifyHttpFailure(
      403,
      '{"error":{"message":"请求被拒绝，请稍后重试。Request was denied, please retry later.","type":"permission_error","code":"upstream_forbidden"}}',
    ),
    "error",
  );
  // modelscope 403 per-model access -> auth (and engine must NOT skip rest of provider on 403)
  assert.equal(
    classifyHttpFailure(403, '{"error":{"message":"your current account does not have access to this model"}}'),
    "auth",
  );
  // Non-chat / wrong-endpoint models -> dedicated `nontext` (`nt`) status
  assert.equal(
    classifyHttpFailure(403, '{"error":{"message":"You are not allowed to sample from this model"}}'),
    "nontext",
  );
  assert.equal(
    classifyHttpFailure(400, '{"error":{"message":"Model \'gpt-image-2\' is an image model and is not supported on /v1/chat/completions."}}'),
    "nontext",
  );
  assert.equal(
    classifyHttpFailure(400, '{"error":{"message":"The model `whisper-large-v3-turbo` does not support chat completions"}}'),
    "nontext",
  );
  assert.equal(
    classifyHttpFailure(400, '{"error":{"message":"The current request only allows access to the llm model"}}'),
    "nontext",
  );
  assert.equal(
    classifyHttpFailure(400, 'AiError: Bad input: Error: required properties at \'/\' are \'text\' (abc)'),
    "nontext",
  );
  assert.equal(
    classifyHttpFailure(400, '{"error":{"message":"model \\"jev-1.13.0\\" requires /v1/decisions","code":"model_not_supported_on_endpoint"}}'),
    "nontext",
  );
  // Truly removed / invalid / EOL models (even non-text ones) stay `gone`
  assert.equal(
    classifyHttpFailure(400, '{"error":{"message":"The requested model is not supported.","code":"model_not_supported"}}'),
    "gone",
  );
  assert.equal(
    classifyHttpFailure(404, '{"error":{"message":"The model `whisper-old` does not exist"}}'),
    "gone",
  );
  assert.equal(
    classifyHttpFailure(410, '{"error":{"message":"The model \'x\' has reached its end of life and is no longer available."}}'),
    "gone",
  );
  assert.equal(
    classifyHttpFailure(422, '{"detail":[{"type":"enum","loc":["body","model"],"msg":"Input should be \'Fanar\', \'Fanar-Agentic\'"}]}'),
    "gone",
  );
  // Cohere embed/rerank on the chat API -> nontext (not gone)
  assert.equal(
    classifyHttpFailure(400, "invalid request: model 'embed-english-light-v3.0-image' is not supported by the chat API"),
    "nontext",
  );
  assert.equal(
    classifyHttpFailure(400, "invalid request: model 'rerank-v5.0-pro' is not supported by the chat API"),
    "nontext",
  );
  // Aggregator 502 wrapping an upstream TTS refusal -> nontext
  assert.equal(
    classifyHttpFailure(502, 'All upstream providers failed: HTTP 400: {"error":{"message":"heygen/heygen-voice-1-turbo:free is a text-to-speech model and cannot be used"}}'),
    "nontext",
  );
  // Gemini TTS: TEXT response modality refused -> nontext
  assert.equal(
    classifyHttpFailure(400, "The requested combination of response modalities (TEXT) is not supported by the model. models/gemini-2.5-flash-preview-tts"),
    "nontext",
  );
  // A real 5xx outage stays error
  assert.equal(classifyHttpFailure(503, "Service temporarily unavailable, please retry"), "error");
  // HTTP 500 explicit API-key auth failure (e.g. routllm) -> auth (not error)
  assert.equal(
    classifyHttpFailure(500, "Failed to authenticate API key [upstream_response|500] Upstream request failed."),
    "auth",
  );
  // Pollinations 200-notice "doesn't have enough credits" -> pay
  assert.equal(
    classifyHttpFailure(0, "HTTP 200 stream carried a notice, not an answer: The account behind this API key doesn't have enough credits. Please top up"),
    "pay",
  );
  // Alibaba 403 exhausted free quota -> pay
  assert.equal(
    classifyHttpFailure(
      403,
      '{"error":{"message":"The free quota has been exhausted. To continue accessing the model on a paid basis, please complete your payment information"}}',
    ),
    "pay",
  );
  // Alibaba 500 BalanceError "no suitable clusters" -> error (NOT pay)
  assert.equal(
    classifyHttpFailure(500, '{"error":{"message":"There are no suitable clusters.","type":"BalanceError","code":"BalanceError"}}'),
    "error",
  );

  // Clean error message extraction (full JSON, code prefix, truncated JSON, HTML)
  assert.equal(
    extractErrorMessage('{"error":{"message":"Forbidden.","code":"insufficient_user_quota"}}'),
    "insufficient_user_quota: Forbidden.",
  );
  assert.equal(
    extractErrorMessage('{"error":{"message":"You have insufficient credit to run this request","type":"rate_limit_error"}}'),
    "rate_limit_error: You have insufficient credit to run this request",
  );
  assert.equal(
    extractErrorMessage('{"error":{"message":"Truncated balance message without closing quote'),
    "Truncated balance message without closing quote",
  );
  assert.equal(
    extractErrorMessage("<!doctype html><html><head><title>429 Too Many Requests</title></head><body>Busy</body></html>"),
    "429 Too Many Requests",
  );
});

test("detectHttp200Notice catches Pollinations-style HTTP-200 paywall notices without false positives", () => {
  const payNotice = detectHttp200Notice(
    "This request needs about $0.0001 available. That is more than your balance. [Complete a Quest](<https://enter.pollinations.ai/>)",
  );
  assert.equal(payNotice?.status, "pay");
  const questNotice = detectHttp200Notice(
    "Free requests need a positive Quest or paid balance. [Complete a Quest](<https://enter.pollinations.ai/quests?ref=agent>)",
  );
  assert.equal(questNotice?.status, "pay");
  assert.equal(detectHttp200Notice("Hello there, my friendly world!"), null);
  assert.equal(detectHttp200Notice('{"User Safety": "safe"}'), null);
  assert.equal(detectHttp200Notice("你好呀，我是小跃！"), null);
});

test("direct transport detects mid-stream SSE error frames and parses Retry-After header", async () => {
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.model === "stream-err") {
      return sseResponse([
        'data: {"error":{"message":"Upstream credits exhausted","code":402}}\n\n',
      ]);
    }
    return {
      ok: false,
      status: 429,
      headers: new Headers({ "retry-after": "12" }),
      text: async () => '{"error":{"message":"Rate limit exceeded"}}',
    };
  };
  const direct = createDirectTransport({ fetchImpl: fakeFetch });
  const r1 = await direct.probeChat({
    provider: "demo",
    model: "stream-err",
    wire: "openai-completions",
    baseUrl: "https://api.demo.test/v1",
    apiKey: "sk-test",
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.httpStatus, 402);
  assert.ok(r1.errorText.includes("Upstream credits exhausted"));

  const r2 = await direct.probeChat({
    provider: "demo",
    model: "rate-limited",
    wire: "openai-completions",
    baseUrl: "https://api.demo.test/v1",
    apiKey: "sk-test",
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.httpStatus, 429);
  assert.equal(r2.retryAfterMs, 12_000);
});

test("runBenchSweep skips only on HTTP 401 without prior ok, preserves trigger message, detects 200 notices, and interleaves with 429 retry", async () => {
  let clockMs = Date.parse("2026-12-06T12:00:00.000Z");
  const sleeps = [];
  const probeOrder = [];
  let rateAttempts = 0;

  const fakeTransport = {
    name: "direct",
    healthCheck: async () => ({ ok: true }),
    probeChat: async (target) => {
      probeOrder.push(`${target.provider}/${target.model}`);
      if (target.provider === "auth401") {
        return { ok: false, httpStatus: 401, errorText: '{"error":{"message":"Invalid token","code":"UNAUTHORIZED"}}' };
      }
      if (target.provider === "permodel403") {
        if (target.model === "early-access") {
          return { ok: false, httpStatus: 403, errorText: '{"error":{"message":"your current account does not have access to this model"}}' };
        }
        return { ok: true, httpStatus: 200, text: "Hello from accessible model!", reasoningText: "", usage: {} };
      }
      if (target.provider === "pollinations") {
        return {
          ok: true,
          httpStatus: 200,
          text: "This request needs about $0.0002 available. That is more than your balance. [Complete a Quest](https://example.test)",
          reasoningText: "",
          usage: { inputTokens: 5, outputTokens: 20 },
        };
      }
      if (target.provider === "bursty") {
        rateAttempts += 1;
        if (target.model === "m1" && rateAttempts === 1) {
          return {
            ok: false,
            httpStatus: 429,
            retryAfterMs: 2_000,
            errorText: '{"error":{"message":"Rate limit exceeded. Retry in 2s"}}',
          };
        }
        return { ok: true, httpStatus: 200, text: "Hello after cooldown!", reasoningText: "", usage: {} };
      }
      return { ok: true, httpStatus: 200, text: "Hello!", reasoningText: "", usage: {} };
    },
  };

  const store = emptyBenchStore();
  const rows = [
    { provider: "auth401", model: "a1", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
    { provider: "auth401", model: "a2", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
    { provider: "permodel403", model: "early-access", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
    { provider: "permodel403", model: "public-model", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
    { provider: "pollinations", model: "p1", pricing: { inputPerMillion: 10, outputPerMillion: 10 } },
    { provider: "bursty", model: "m1", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
  ];

  const res = await runBenchSweep({
    transport: fakeTransport,
    rows,
    store,
    now: () => new Date(clockMs),
    sleep: async (ms) => {
      sleeps.push(ms);
      clockMs += ms;
    },
  });

  assert.equal(res.ok, true);
  // First 4 probes round-robin across the 4 distinct providers
  assert.deepEqual(probeOrder.slice(0, 4), [
    "auth401/a1",
    "permodel403/early-access",
    "pollinations/p1",
    "bursty/m1",
  ]);
  // HTTP 401 skipped auth401/a2 with provider-auth AND empty message/preview (only real calls carry output)
  assert.equal(getBenchRecord(store, "auth401/a1").status, "auth");
  assert.equal(getBenchRecord(store, "auth401/a1").preview, "UNAUTHORIZED: Invalid token");
  assert.equal(getBenchRecord(store, "auth401/a2").status, "skip");
  assert.equal(getBenchRecord(store, "auth401/a2").skipReason, "provider-auth");
  assert.equal(getBenchRecord(store, "auth401/a2").message, "");
  assert.equal(getBenchRecord(store, "auth401/a2").preview, "");

  // HTTP 403 on permodel403/early-access did NOT skip permodel403/public-model
  assert.equal(getBenchRecord(store, "permodel403/early-access").status, "auth");
  assert.equal(getBenchRecord(store, "permodel403/public-model").status, "ok");

  // Pollinations HTTP-200 paywall detected as pay with 0 cost
  assert.equal(getBenchRecord(store, "pollinations/p1").status, "pay");
  assert.equal(getBenchRecord(store, "pollinations/p1").costUsd, 0);

  // Bursty 429 cooled down for 2000ms and succeeded on retry
  assert.equal(getBenchRecord(store, "bursty/m1").status, "ok");
  assert.deepEqual(sleeps, [2000]);
});

test("reclassifyBenchStore fixes stored ok-notices, misclassified errors, and fills clean previews", () => {
  const store = emptyBenchStore();
  setBenchRecord(store, "pollinations/gpt-5", {
    status: "ok",
    transport: "direct",
    at: "2026-12-06T13:10:00.000Z",
    httpStatus: 200,
    preview: "This request needs about $0.0001 available. That is more than your balance. [Complete a Quest](https://enter.pollinations.ai)",
    costUsd: 0.001,
  });
  setBenchRecord(store, "nscale/llama", {
    status: "rate",
    transport: "direct",
    at: "2026-12-06T13:10:00.000Z",
    httpStatus: 429,
    preview: "",
    message: '{"error":{"message":"You have insufficient credit to run this request","type":"rate_limit_error"}}',
  });
  setBenchRecord(store, "nousresearch/claude", {
    status: "gone",
    transport: "direct",
    at: "2026-12-06T13:10:00.000Z",
    httpStatus: 404,
    preview: "",
    message: '{"status":404,"message":"Model \'claude\' requires available credits. Your account balance is too low"}',
  });

  const summary = reclassifyBenchStore(store);
  assert.equal(summary.reclassified, 3);
  assert.equal(getBenchRecord(store, "pollinations/gpt-5").status, "pay");
  assert.equal(getBenchRecord(store, "pollinations/gpt-5").costUsd, 0);
  assert.equal(getBenchRecord(store, "nscale/llama").status, "pay");
  assert.ok(getBenchRecord(store, "nscale/llama").preview.includes("You have insufficient credit"));
  assert.equal(getBenchRecord(store, "nousresearch/claude").status, "pay");
  assert.ok(getBenchRecord(store, "nousresearch/claude").preview.includes("requires available credits"));
});

test("runBenchSweep smart protocol: skips remaining models on persistent rate-limit, long cooldown, and account-wide pay (preserving :free models)", async () => {
  let clockMs = Date.parse("2026-12-06T12:00:00.000Z");
  const sleeps = [];
  const probedKeys = [];

  const fakeTransport = {
    name: "direct",
    healthCheck: async () => ({ ok: true }),
    probeChat: async (target) => {
      probedKeys.push(`${target.provider}/${target.model}`);
      if (target.provider === "always429") {
        return {
          ok: false,
          httpStatus: 429,
          retryAfterMs: 1_500,
          errorText: '{"error":{"message":"Rate limit exceeded"}}',
        };
      }
      if (target.provider === "long429") {
        return {
          ok: false,
          httpStatus: 429,
          retryAfterMs: 120_000,
          errorText: '{"error":{"message":"Rate limit exceeded. Retry in 120s"}}',
        };
      }
      if (target.provider === "hybridpay") {
        if (target.model.endsWith(":free")) {
          return { ok: true, httpStatus: 200, text: "Hello from free model!", reasoningText: "", usage: {} };
        }
        return {
          ok: false,
          httpStatus: 402,
          errorText: '{"error":{"message":"Insufficient credits. Please top up your balance."}}',
        };
      }
      return { ok: true, httpStatus: 200, text: "Hi!", reasoningText: "", usage: {} };
    },
  };

  const store = emptyBenchStore();
  const rows = [
    { provider: "always429", model: "r1", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
    { provider: "always429", model: "r2", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
    { provider: "always429", model: "r3", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
    { provider: "long429", model: "l1", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
    { provider: "long429", model: "l2", pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
    { provider: "hybridpay", model: "paid-1", pricing: { inputPerMillion: 1, outputPerMillion: 2 } },
    { provider: "hybridpay", model: "paid-2", pricing: { inputPerMillion: 1, outputPerMillion: 2 } },
    { provider: "hybridpay", model: "paid-3", pricing: { inputPerMillion: 1, outputPerMillion: 2 } },
    { provider: "hybridpay", model: "free-1:free", pricing: { free: true, inputPerMillion: 0, outputPerMillion: 0 } },
  ];

  const res = await runBenchSweep({
    transport: fakeTransport,
    rows,
    store,
    maxRateRetries: 1,
    maxRateBackoffMs: 15_000,
    now: () => new Date(clockMs),
    sleep: async (ms) => {
      sleeps.push(ms);
      clockMs += ms;
    },
  });

  assert.equal(res.ok, true);
  // always429: probed r1 twice (initial + 1 quick retry after 1500ms), then skipped r2 & r3 with provider-rate + empty output
  assert.equal(probedKeys.filter((k) => k.startsWith("always429/")).length, 2);
  assert.equal(getBenchRecord(store, "always429/r1").status, "rate");
  assert.ok(getBenchRecord(store, "always429/r1").preview.includes("Rate limit exceeded"));
  for (const m of ["r2", "r3"]) {
    const rec = getBenchRecord(store, `always429/${m}`);
    assert.equal(rec.status, "skip");
    assert.equal(rec.skipReason, "provider-rate");
    assert.equal(rec.preview, "");
    assert.equal(rec.message, "");
  }

  // long429: demanded 120s cooldown (> 15s cap) -> zero retry sleep, immediately skipped l2 with provider-rate
  assert.deepEqual(probedKeys.filter((k) => k.startsWith("long429/")), ["long429/l1"]);
  assert.equal(getBenchRecord(store, "long429/l1").status, "rate");
  assert.equal(getBenchRecord(store, "long429/l2").status, "skip");
  assert.equal(getBenchRecord(store, "long429/l2").skipReason, "provider-rate");
  assert.equal(getBenchRecord(store, "long429/l2").preview, "");

  // hybridpay: paid-1 & paid-2 hit account-wide empty balance -> skipped paid-3 (provider-pay) while STILL probing free-1:free -> ok!
  assert.deepEqual(probedKeys.filter((k) => k.startsWith("hybridpay/")), [
    "hybridpay/paid-1",
    "hybridpay/paid-2",
    "hybridpay/free-1:free",
  ]);
  assert.equal(getBenchRecord(store, "hybridpay/paid-3").status, "skip");
  assert.equal(getBenchRecord(store, "hybridpay/paid-3").skipReason, "provider-pay");
  assert.equal(getBenchRecord(store, "hybridpay/paid-3").preview, "");
  assert.equal(getBenchRecord(store, "hybridpay/free-1:free").status, "ok");
  assert.deepEqual(sleeps, [1500]);
});

test("runBenchSweep retries a budget-starved reasoning model once with a real budget and explains a persistent empty", async () => {
  const calls = [];
  const fakeTransport = {
    name: "direct",
    healthCheck: async () => ({ ok: true }),
    probeChat: async (target, req) => {
      calls.push(`${target.provider}/${target.model}@${req.maxTokens}`);
      const empty = { ok: true, httpStatus: 200, text: "", reasoningText: "", toolCalls: [], finishReason: "length", usage: { inputTokens: 6, outputTokens: 0 } };
      if (target.model === "tinsel") {
        return req.maxTokens >= 1024 ? { ok: true, httpStatus: 200, text: "Hello! I am Tinsel Alpha.", reasoningText: "", toolCalls: [], finishReason: "stop", usage: {} } : empty;
      }
      if (target.model === "hollow") return { ...empty, finishReason: "stop" };
      if (target.model === "minbudget") {
        return req.maxTokens >= 2000
          ? { ok: true, httpStatus: 200, text: "Hi there friend, hello!", reasoningText: "", toolCalls: [], usage: {} }
          : { ok: false, httpStatus: 400, errorText: '{"error":{"message":"max_tokens must be at least 2000 for this model"}}' };
      }
      if (target.model === "mandatory") {
        return req.maxTokens >= 1024
          ? { ok: true, httpStatus: 200, text: "Hello there, nice day!", reasoningText: "", toolCalls: [], usage: {} }
          : { ok: false, httpStatus: 400, errorText: '{"message":"Reasoning is mandatory for this endpoint and cannot be disabled.","code":400}' };
      }
      return { ok: true, httpStatus: 200, text: "Hello!", reasoningText: "", toolCalls: [], usage: {} };
    },
  };
  const store = emptyBenchStore();
  const rows = ["tinsel", "hollow", "minbudget", "mandatory", "plain"].map((model) => ({ provider: `p-${model}`, model, pricing: { inputPerMillion: 0, outputPerMillion: 0 } }));
  const res = await runBenchSweep({ transport: fakeTransport, rows, store, sleep: async () => {} });
  assert.equal(res.ok, true);

  const tinsel = getBenchRecord(store, "p-tinsel/tinsel");
  assert.equal(tinsel.status, "ok", "empty at 96 tokens, ok at 1024 -> ok");
  assert.equal(tinsel.maxTokens, 1024);
  assert.ok(tinsel.preview.includes("Tinsel Alpha"));

  const hollow = getBenchRecord(store, "p-hollow/hollow");
  assert.equal(hollow.status, "empty");
  assert.match(hollow.message, /no text/i, "an empty record now says why");
  assert.match(hollow.message, /also empty at 96 tokens/);
  assert.equal(hollow.preview, hollow.message);

  assert.equal(getBenchRecord(store, "p-minbudget/minbudget").status, "ok");
  assert.equal(getBenchRecord(store, "p-minbudget/minbudget").maxTokens, 2000);
  const mand = getBenchRecord(store, "p-mandatory/mandatory");
  assert.equal(mand.status, "ok");
  assert.equal(mand.reasoningMandatory, true);

  assert.deepEqual(calls.filter((c) => c.startsWith("p-plain/")), ["p-plain/plain@96"], "a model that answers is probed exactly once");
});

test("direct transport reads typed content parts (Mistral thinking/text arrays) instead of dropping them", async () => {
  const { createDirectTransport, splitContentParts } = await import("../src/bench/direct-transport.mjs");
  assert.deepEqual(splitContentParts([{ type: "thinking", thinking: [{ type: "text", text: "The user wants" }] }, { type: "text", text: "Hello" }]), { text: "Hello", reasoning: "The user wants" });
  const sse = [
    { choices: [{ delta: { role: "assistant", content: "" } }] },
    { choices: [{ delta: { content: [{ type: "thinking", thinking: [{ type: "text", text: "Plan a greeting." }], closed: true }] } }] },
    { choices: [{ delta: { content: [{ type: "text", text: "Hello there," }] } }] },
    { choices: [{ delta: { content: " how are you?" }, finish_reason: "stop" }], usage: { prompt_tokens: 22, completion_tokens: 30 } },
  ].map((o) => `data: ${JSON.stringify(o)}\n\n`).join("") + "data: [DONE]\n\n";
  const fetchImpl = async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  const t = createDirectTransport({ fetchImpl });
  const res = await t.probeChat({ provider: "mistral", model: "mistral-large-latest", wire: "openai-completions", baseUrl: "https://api.example/v1", apiKey: "k" }, { prompt: "hi", maxTokens: 96 });
  assert.equal(res.ok, true);
  assert.equal(res.text, "Hello there, how are you?", "the first words are no longer lost");
  assert.equal(res.reasoningText, "Plan a greeting.");
  assert.equal(res.finishReason, "stop");
});

test("reasoning_details blocks are read, a reasoning-only budget stop is retried for a real answer, and a decision model refused by the chat whitelist is nontext", async () => {
  const { createDirectTransport } = await import("../src/bench/direct-transport.mjs");
  const { refineStatusForModel, reclassifyBenchStore, setBenchRecord, getBenchRecord, emptyBenchStore: freshStore } = await import("../src/bench/index.mjs");
  const { modalityFromId } = await import("../src/catalog/index.mjs");

  // Inception mercury: reasoning arrives ONLY as `reasoning_details`
  const sse = [
    { choices: [{ delta: { role: "assistant", reasoning_details: [{ type: "reasoning.text", text: "Plan: five words." }] } }] },
    { choices: [{ delta: { reasoning_details: [{ type: "reasoning.encrypted", data: "xyz" }] }, finish_reason: "length" }] },
  ].map((o) => `data: ${JSON.stringify(o)}\n\n`).join("") + "data: [DONE]\n\n";
  const t = createDirectTransport({ fetchImpl: async () => new Response(sse, { status: 200 }) });
  const r = await t.probeChat({ provider: "inceptionlabs", model: "mercury-3", wire: "openai-completions", baseUrl: "https://x/v1", apiKey: "k" }, { prompt: "hi", maxTokens: 96 });
  assert.equal(r.reasoningText, "Plan: five words.");
  assert.equal(r.reasoningSeen, true);
  assert.equal(r.finishReason, "length");

  // reasoning-only at 96 tokens (budget stop) -> retried; the real answer wins
  const calls = [];
  const fake = {
    name: "direct",
    healthCheck: async () => ({ ok: true }),
    probeChat: async (target, req) => {
      calls.push(req.maxTokens);
      return req.maxTokens >= 1024
        ? { ok: true, httpStatus: 200, text: "Hello there, nice to meet!", reasoningText: "", toolCalls: [], finishReason: "stop", usage: {} }
        : { ok: true, httpStatus: 200, text: "", reasoningText: "The user wants me to say hello", toolCalls: [], finishReason: "length", usage: {} };
    },
  };
  const store = emptyBenchStore();
  await runBenchSweep({ transport: fake, rows: [{ provider: "mistral", model: "zai-glm-5-4", pricing: { inputPerMillion: 0, outputPerMillion: 0 } }], store, sleep: async () => {} });
  const glm = getBenchRecord(store, "mistral/zai-glm-5-4");
  assert.deepEqual(calls, [96, 1024]);
  assert.equal(glm.status, "ok");
  assert.equal(glm.thinkingOnly, false, "the record now holds a real answer, not the reasoning");
  assert.ok(glm.preview.startsWith("Hello there"));

  // decision model refused by the chat endpoint's whitelist -> nontext; a chat model refused the same way stays gone
  const enumErr = '{"error":{"message":[{"type":"value_error","loc":["body","model"],"msg":"Value error, Model must be one of the following: mercury, mercury-2, mercury-3"}]}}';
  assert.equal(refineStatusForModel("gone", enumErr, "mercury-decide"), "nontext");
  assert.equal(refineStatusForModel("gone", enumErr, "mercury-coder-old"), "gone");
  assert.equal(refineStatusForModel("gone", "model not found", "mercury-decide"), "gone");
  assert.equal(modalityFromId("mercury-decide"), "other");

  const s2 = freshStore();
  setBenchRecord(s2, "inceptionlabs/mercury-decide", { status: "gone", transport: "direct", at: "2026-12-06T13:43:08.970Z", httpStatus: 400, preview: "", message: "value_error: Value error, Model must be one of the following: mercury, mercury-2, mercury-2.5" });
  assert.equal(reclassifyBenchStore(s2).reclassified, 1);
  assert.equal(getBenchRecord(s2, "inceptionlabs/mercury-decide").status, "nontext");
});
