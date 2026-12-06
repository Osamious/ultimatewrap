import test from "node:test";
import assert from "node:assert/strict";
import { createDirectTransport } from "../src/bench/direct-transport.mjs";
import { runBenchSweep, emptyReason } from "../src/bench/bench-engine.mjs";
import { emptyBenchStore, getBenchRecord, setBenchRecord, reclassifyBenchStore } from "../src/bench/index.mjs";
import { classifyHttpFailure, failureMessageFor } from "../src/bench/bench-data.mjs";

test("classifier: a provider gateway timeout (504/522/524) is timeout; a 503/529 model overload is rate; other 5xx unchanged", () => {
  assert.equal(classifyHttpFailure(522, "gmi-serving.com | 522: Connection timed out"), "timeout");
  assert.equal(classifyHttpFailure(524, "<!DOCTYPE html><title>A timeout occurred</title>"), "timeout");
  assert.equal(classifyHttpFailure(504, "Gateway Time-out"), "timeout");
  assert.equal(classifyHttpFailure(503, '{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}'), "rate");
  assert.equal(classifyHttpFailure(529, '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), "rate");
  assert.equal(classifyHttpFailure(503, "overloaded: Fanar-C-1-8.7B is temporarily unavailable. Please try again later."), "rate");
  assert.equal(classifyHttpFailure(503, "Service temporarily unavailable"), "error", "a plain 503 without overload wording stays error");
  assert.equal(classifyHttpFailure(502, "Bad gateway"), "error");
  assert.equal(classifyHttpFailure(500, "This model is currently experiencing high demand"), "error", "overload wording counts only on 503/529");
  assert.equal(failureMessageFor("timeout", 522, "<![end…"), "provider gateway timed out (HTTP 522)");
  assert.equal(failureMessageFor("timeout", 522, "gmi-serving.com | 522: Connection timed out"), "provider gateway timed out (HTTP 522): gmi-serving.com | 522: Connection timed out");
  assert.match(failureMessageFor("rate", 503, "This model is currently experiencing high demand."), /^model overloaded \(HTTP 503\): This model/);
});

test("engine: a model overload is rate for THAT model only (no provider-wide skip); a gateway timeout records kind gateway", async () => {
  const store = emptyBenchStore();
  const seen = [];
  await runBenchSweep({
    transport: fakeTransport(async (t) => {
      seen.push(t.model);
      if (t.model === "busy") return { ok: false, httpStatus: 503, errorText: '{"error":{"message":"This model is currently experiencing high demand."}}', usage: {} };
      if (t.model === "gw") return { ok: false, httpStatus: 522, errorText: "<!DOCTYPE html><![end", usage: {} };
      return { ok: true, httpStatus: 200, text: "Hello there friend", reasoningText: "", toolCalls: [], usage: {} };
    }),
    rows: [row("busy"), row("gw"), row("fine")],
    store, sleep: async () => {},
  });
  const busy = getBenchRecord(store, "demo/busy");
  assert.equal(busy.status, "rate");
  assert.match(busy.message, /^model overloaded \(HTTP 503\)/);
  assert.equal(seen.filter((m) => m === "busy").length, 1, "an overload is not re-queued as a provider rate limit");
  assert.equal(getBenchRecord(store, "demo/fine").status, "ok", "the provider's other models still probed");
  const gw = getBenchRecord(store, "demo/gw");
  assert.equal(gw.status, "timeout");
  assert.equal(gw.timeoutKind, "gateway");
  assert.equal(gw.message, "provider gateway timed out (HTTP 522)");
});

test("reclassify: stored 522 errors become gateway timeouts and 503 high-demand errors become rate, with named messages", () => {
  const s = emptyBenchStore();
  setBenchRecord(s, "gmicloudai/zai-org/GLM-4.7-FP8", { status: "error", transport: "direct", at: "2026-12-06T17:00:00Z", httpStatus: 522, message: "<![end…" });
  setBenchRecord(s, "google/gemini-flash-latest", { status: "error", transport: "direct", at: "2026-12-06T17:00:00Z", httpStatus: 503, message: "This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later." });
  const sum = reclassifyBenchStore(s);
  const a = getBenchRecord(s, "gmicloudai/zai-org/GLM-4.7-FP8");
  assert.equal(a.status, "timeout");
  assert.equal(a.timeoutKind, "gateway");
  assert.equal(a.message, "provider gateway timed out (HTTP 522)");
  const b = getBenchRecord(s, "google/gemini-flash-latest");
  assert.equal(b.status, "rate");
  assert.match(b.message, /^model overloaded \(HTTP 503\)/);
  assert.equal(sum.changes["error->timeout"], 1);
  assert.equal(sum.changes["error->rate"], 1);
});

const target = (model = "m") => ({ provider: "demo", model, wire: "openai-completions", baseUrl: "https://api.demo.test/v1", apiKey: "sk-test" });
const abortErr = () => Object.assign(new Error("aborted"), { name: "AbortError" });
const enc = new TextEncoder();

/**
 * A fetch whose response body emits `chunks` (each `{ at: ms, data: string }`) and then, unless `end`, hangs until aborted.
 * `headersAfterMs: null` = the request itself hangs (no headers ever).
 */
function scriptedFetch({ headersAfterMs = 0, chunks = [], end = false, contentType = "text/event-stream" } = {}) {
  return (url, init) => new Promise((resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) return reject(abortErr());
    const timers = [];
    const onAbort = () => { timers.forEach(clearTimeout); reject(abortErr()); };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (headersAfterMs === null) return;
    timers.push(setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      const body = new ReadableStream({
        start(controller) {
          const ts = [];
          const fail = () => { ts.forEach(clearTimeout); try { controller.error(abortErr()); } catch { /* closed */ } };
          if (signal?.aborted) return fail();
          signal?.addEventListener("abort", fail, { once: true });
          for (const c of chunks) ts.push(setTimeout(() => { try { controller.enqueue(enc.encode(c.data)); } catch { /* closed */ } }, c.at));
          if (end) {
            const last = chunks.reduce((m, c) => Math.max(m, c.at), 0);
            ts.push(setTimeout(() => { signal?.removeEventListener("abort", fail); try { controller.close(); } catch { /* closed */ } }, last + 1));
          }
        },
      });
      resolve(new Response(body, { status: 200, headers: { "content-type": contentType } }));
    }, headersAfterMs));
  });
}

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const text = (t) => sse({ choices: [{ delta: { content: t } }] });

test("no headers within the first-byte deadline -> timeout (first-byte)", async () => {
  const t = createDirectTransport({ fetchImpl: scriptedFetch({ headersAfterMs: null }) });
  const r = await t.probeChat(target(), {}, { timeoutMs: 40, streamCapMs: 200 });
  assert.equal(r.ok, false);
  assert.equal(r.timeout, true);
  assert.equal(r.timeoutKind, "first-byte");
  assert.match(r.errorText, /no response within .* \(no first byte\)/);
  assert.equal(r.firstByteMs, null);
});

test("headers arrive but no body by the deadline -> timeout (first-byte) naming the headers", async () => {
  const t = createDirectTransport({ fetchImpl: scriptedFetch({ headersAfterMs: 0, chunks: [] }) });
  const r = await t.probeChat(target(), {}, { timeoutMs: 40, streamCapMs: 200 });
  assert.equal(r.timeoutKind, "first-byte");
  assert.match(r.errorText, /HTTP headers at .*then nothing/);
});

test("a slow stream that IS answering is kept at the cap: ok + truncated, partial text, ttft recorded", async () => {
  const t = createDirectTransport({ fetchImpl: scriptedFetch({ chunks: [{ at: 5, data: text("Hello ") }, { at: 15, data: text("there") }] }) });
  const r = await t.probeChat(target(), {}, { timeoutMs: 40, streamCapMs: 120 });
  assert.equal(r.ok, true);
  assert.equal(r.truncated, true);
  assert.equal(r.text, "Hello there");
  assert.ok(Number.isFinite(r.ttftMs) && r.ttftMs < 120);
  assert.ok(Number.isFinite(r.firstByteMs));
  assert.equal(r.endSeen, false);
});

test("a stream that opened but produced no output by the cap -> timeout (stream-cap) with event count", async () => {
  const t = createDirectTransport({ fetchImpl: scriptedFetch({ chunks: [{ at: 5, data: sse({ choices: [{ delta: { role: "assistant" } }] }) }] }) });
  const r = await t.probeChat(target(), {}, { timeoutMs: 40, streamCapMs: 120 });
  assert.equal(r.ok, false);
  assert.equal(r.timeout, true);
  assert.equal(r.timeoutKind, "stream-cap");
  assert.match(r.errorText, /stream open but no output within .*1 events/);
});

test("the caller's cancel is a cancel, never a timeout", async () => {
  const ac = new AbortController();
  const t = createDirectTransport({ fetchImpl: scriptedFetch({ headersAfterMs: null }) });
  setTimeout(() => ac.abort(), 10);
  const r = await t.probeChat(target(), {}, { timeoutMs: 500, streamCapMs: 1000, signal: ac.signal });
  assert.equal(r.aborted, true);
  assert.equal(r.timeout, false);
  assert.equal(r.errorText, "probe cancelled");
});

test("a plain-JSON reply longer than 4 KB is parsed in full (was: looked empty)", async () => {
  const body = JSON.stringify({ padding: "x".repeat(6000), choices: [{ message: { content: "Hi from JSON" }, finish_reason: "stop" }] });
  const t = createDirectTransport({ fetchImpl: scriptedFetch({ chunks: [{ at: 0, data: body }], end: true, contentType: "application/json" }) });
  const r = await t.probeChat(target(), {}, { timeoutMs: 200, streamCapMs: 400 });
  assert.equal(r.ok, true);
  assert.equal(r.text, "Hi from JSON");
  assert.equal(r.endSeen, true);
});

test("end evidence: [DONE] with no output = finished cleanly; closed without it = cut off", async () => {
  const clean = createDirectTransport({ fetchImpl: scriptedFetch({ chunks: [{ at: 0, data: sse({ choices: [{ delta: { role: "assistant" } }] }) + "data: [DONE]\n\n" }], end: true }) });
  const a = await clean.probeChat(target(), {}, { timeoutMs: 200, streamCapMs: 400 });
  assert.equal(a.ok, true);
  assert.equal(a.endSeen, true);
  assert.match(emptyReason(a, 96), /finished cleanly with no output/);
  const cut = createDirectTransport({ fetchImpl: scriptedFetch({ chunks: [{ at: 0, data: sse({ choices: [{ delta: { role: "assistant" } }] }) }], end: true }) });
  const b = await cut.probeChat(target(), {}, { timeoutMs: 200, streamCapMs: 400 });
  assert.equal(b.endSeen, false);
  assert.match(emptyReason(b, 96), /stream closed before finishing .*no end marker, 1 event\)/);
});

const fakeTransport = (fn) => ({ name: "direct", healthCheck: async () => ({ ok: true }), probeChat: fn });
const row = (model, extra = {}) => ({ provider: "demo", model, pricing: { inputPerMillion: 0, outputPerMillion: 0 }, ...extra });

test("engine: empty first probe whose retry TIMES OUT keeps the empty and says the retry timed out", async () => {
  const store = emptyBenchStore();
  await runBenchSweep({
    transport: fakeTransport(async (_t, req) => req.maxTokens >= 1024
      ? { ok: false, timeout: true, timeoutKind: "stream-cap", httpStatus: null, errorText: "stream open but no output within 90s", usage: {} }
      : { ok: true, httpStatus: 200, text: "", reasoningText: "", toolCalls: [], endSeen: true, sseEventCount: 2, usage: {} }),
    rows: [row("slowthinker")], store, sleep: async () => {},
  });
  const r = getBenchRecord(store, "demo/slowthinker");
  assert.equal(r.status, "empty");
  assert.match(r.message, /retry at 1024 tokens timed out/);
});

test("engine: a truncated (slow) answer is ok with a slow note; a timeout records its kind and first byte", async () => {
  const store = emptyBenchStore();
  await runBenchSweep({
    transport: fakeTransport(async (t) => t.model === "slow"
      ? { ok: true, truncated: true, streamCapMs: 90_000, httpStatus: 200, ttftMs: 2000, firstByteMs: 1500, text: "Hello the", reasoningText: "", toolCalls: [], usage: {} }
      : { ok: false, timeout: true, timeoutKind: "first-byte", firstByteMs: null, httpStatus: null, errorText: "no response within 30s (no first byte)", usage: {} }),
    rows: [row("slow"), row("dead")], store, sleep: async () => {},
  });
  const slow = getBenchRecord(store, "demo/slow");
  assert.equal(slow.status, "ok");
  assert.equal(slow.truncated, true);
  assert.equal(slow.firstByteMs, 1500);
  assert.match(slow.message, /slow: answer still streaming at 90s \(first token at 2\.0s\)/);
  const dead = getBenchRecord(store, "demo/dead");
  assert.equal(dead.status, "timeout");
  assert.equal(dead.timeoutKind, "first-byte");
});

test("engine: a cancelled probe records nothing and stops the sweep", async () => {
  const store = emptyBenchStore();
  const res = await runBenchSweep({
    transport: fakeTransport(async () => ({ ok: false, aborted: true, timeout: false, errorText: "probe cancelled", usage: {} })),
    rows: [row("a"), row("b")], store, sleep: async () => {},
  });
  assert.equal(res.stoppedEarly, "aborted");
  assert.equal(getBenchRecord(store, "demo/a"), null);
  assert.equal(res.probed, 0);
});

test("engine + reclassify: an empty reply from a realtime/speech model id is nontext", async () => {
  const store = emptyBenchStore();
  await runBenchSweep({
    transport: fakeTransport(async () => ({ ok: true, httpStatus: 200, text: "", reasoningText: "", toolCalls: [], endSeen: false, sseEventCount: 0, usage: {} })),
    rows: [row("qwen3.5-omni-flash-realtime"), row("qwen3-asr-flash"), row("plain-chat")], store, sleep: async () => {},
  });
  assert.equal(getBenchRecord(store, "demo/qwen3.5-omni-flash-realtime").status, "nontext");
  assert.match(getBenchRecord(store, "demo/qwen3.5-omni-flash-realtime").message, /not a chat model on this endpoint/);
  assert.equal(getBenchRecord(store, "demo/qwen3-asr-flash").status, "nontext");
  assert.equal(getBenchRecord(store, "demo/plain-chat").status, "empty", "an ordinary id stays empty");

  const s2 = emptyBenchStore();
  setBenchRecord(s2, "alibaba/qwen3.8-livetranslate-flash-realtime", { status: "empty", transport: "direct", at: "2026-12-06T17:00:00Z", httpStatus: 200, message: "HTTP 200 but no text" });
  setBenchRecord(s2, "demo/ordinary", { status: "empty", transport: "direct", at: "2026-12-06T17:00:00Z", httpStatus: 200, message: "HTTP 200 but no text" });
  reclassifyBenchStore(s2);
  assert.equal(getBenchRecord(s2, "alibaba/qwen3.8-livetranslate-flash-realtime").status, "nontext");
  assert.equal(getBenchRecord(s2, "demo/ordinary").status, "empty");
});
