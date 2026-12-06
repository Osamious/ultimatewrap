import { BENCH_PROMPT, BENCH_MAX_TOKENS } from "./bench-data.mjs";

/**
 * Incremental Server-Sent Events parser with chunk carry and buffer bound.
 */
export function createSseParser() {
  let buf = "";
  let carry = "";

  const parseBlock = (text) => {
    let event = null;
    const dataLines = [];
    for (const line of text.split("\n")) {
      if (!line || line[0] === ":") continue;
      const i = line.indexOf(":");
      const field = i < 0 ? line : line.slice(0, i);
      const value = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
      if (field === "event") event = value.trim();
      else if (field === "data") dataLines.push(value);
    }
    if (dataLines.length === 0) return null;
    const raw = dataLines.join("\n");
    if (raw === "[DONE]") return { type: "[DONE]", data: null };
    let json = null;
    try {
      json = JSON.parse(raw);
    } catch {
      // leave unparsed
    }
    return { type: event ?? json?.type ?? null, data: json, raw };
  };

  return {
    push(chunk) {
      let s = carry + chunk;
      carry = s.endsWith("\r") ? "\r" : "";
      if (carry) s = s.slice(0, -1);
      buf += s.replace(/\r\n/g, "\n");
      const out = [];
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const ev = parseBlock(buf.slice(0, i));
        buf = buf.slice(i + 2);
        if (ev) out.push(ev);
      }
      if (buf.length > 1_000_000) buf = "";
      return out;
    },
    flush() {
      const rem = (buf + carry).trim();
      buf = "";
      carry = "";
      if (!rem) return [];
      const ev = parseBlock(rem);
      return ev ? [ev] : [];
    },
  };
}

function normalizeWire(raw) {
  const w = String(raw ?? "openai-completions").toLowerCase();
  if (w === "openai" || w === "openai-completions") return "openai-completions";
  if (w === "openai-responses" || w === "responses") return "openai-responses";
  if (w === "anthropic" || w === "anthropic-messages") return "anthropic-messages";
  if (w === "google" || w === "gemini" || w === "google-generative-ai") return "google-generative-ai";
  return "openai-completions";
}

function joinBase(baseUrl, suffix) {
  const cleanBase = String(baseUrl ?? "").replace(/\/+$/, "");
  const cleanSuffix = suffix.startsWith("/") ? suffix : `/${suffix}`;
  return `${cleanBase}${cleanSuffix}`;
}

function mergeExtraHeaders(headers, extraHeaders) {
  if (!extraHeaders || typeof extraHeaders !== "object") return headers;
  const out = { ...headers };
  for (const [k, v] of Object.entries(extraHeaders)) {
    const lower = k.toLowerCase();
    if (lower === "authorization" || lower === "x-api-key" || lower === "x-goog-api-key") continue;
    out[k] = String(v);
  }
  return out;
}

function buildDirectRequest(target, req, { tools = null } = {}) {
  const wire = normalizeWire(target.wire ?? target.protocol);
  const prompt = req.prompt ?? BENCH_PROMPT;
  const maxTokens = req.maxTokens ?? BENCH_MAX_TOKENS;
  const apiKey = target.apiKey ?? "";
  const extraBody = target.extraBody && typeof target.extraBody === "object" ? target.extraBody : {};

  if (wire === "anthropic-messages") {
    const url = target.baseUrl.endsWith("/v1")
      ? joinBase(target.baseUrl, "/messages")
      : joinBase(target.baseUrl, "/v1/messages");
    const body = {
      ...extraBody,
      model: target.model,
      max_tokens: maxTokens,
      stream: true,
      messages: [{ role: "user", content: prompt }],
    };
    if (tools?.length) {
      body.tools = tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }
    const headers = mergeExtraHeaders(
      {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "x-api-key": apiKey,
        "anthropic-version": target.anthropicVersion ?? "2023-06-01",
      },
      target.extraHeaders,
    );
    return { wire, url, headers, body };
  }

  if (wire === "google-generative-ai") {
    const cleanModel = String(target.model).replace(/^models\//, "");
    const url = `${joinBase(target.baseUrl, `/models/${encodeURIComponent(cleanModel)}:streamGenerateContent`)}?alt=sse`;
    const body = {
      ...extraBody,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: maxTokens },
    };
    if (tools?.length) {
      body.tools = [
        {
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }
    const headers = mergeExtraHeaders(
      {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "x-goog-api-key": apiKey,
      },
      target.extraHeaders,
    );
    return { wire, url, headers, body };
  }

  if (wire === "openai-responses") {
    const url = joinBase(target.baseUrl, "/responses");
    const body = {
      ...extraBody,
      model: target.model,
      input: prompt,
      max_output_tokens: maxTokens,
      stream: true,
    };
    if (tools?.length) {
      body.tools = tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
    }
    const headers = mergeExtraHeaders(
      {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      target.extraHeaders,
    );
    return { wire, url, headers, body };
  }

  // Default: openai-completions
  const url = joinBase(target.baseUrl, "/chat/completions");
  const maxParam = target.maxTokensParam || "max_tokens";
  const body = {
    ...extraBody,
    model: target.model,
    [maxParam]: maxTokens,
    stream: true,
    messages: [{ role: "user", content: prompt }],
  };
  if (tools?.length) {
    body.tools = tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }
  const headers = mergeExtraHeaders(
    {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    target.extraHeaders,
  );
  return { wire, url, headers, body };
}

function parseRetryAfterMs(headers, nowMs) {
  const raw =
    typeof headers?.get === "function"
      ? headers.get("retry-after")
      : headers?.["retry-after"] ?? headers?.["Retry-After"] ?? null;
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const secs = Number(s);
    return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1000) : null;
  }
  const dateMs = Date.parse(s);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return null;
}

function captureStreamError(d, acc) {
  if (!d || typeof d !== "object") return false;
  const errPayload =
    d.error !== undefined && d.error !== null
      ? d.error
      : d.type === "error" || d.type === "response.failed"
        ? d.response?.error ?? d
        : null;
  if (!errPayload) return false;
  const rawCode = Number(errPayload?.code ?? errPayload?.status ?? d.status ?? d.code ?? NaN);
  const status = Number.isInteger(rawCode) && rawCode >= 400 && rawCode < 600 ? rawCode : null;
  acc.streamError = typeof errPayload === "string" ? errPayload : JSON.stringify(d.error ? { error: d.error } : d);
  if (status !== null) acc.streamErrorStatus = status;
  return true;
}

function consumeEvent(wire, ev, acc, markFirstToken) {
  const d = ev?.data;
  if (!d || typeof d !== "object") return;
  if (captureStreamError(d, acc)) return;

  if (wire === "anthropic-messages") {
    if (d.type === "message_start" && d.message?.usage) {
      acc.inputTokens = d.message.usage.input_tokens ?? acc.inputTokens;
    } else if (d.type === "message_delta" && (d.usage || d.delta?.stop_reason)) {
      if (d.usage) acc.outputTokens = d.usage.output_tokens ?? acc.outputTokens;
      if (d.delta?.stop_reason) acc.finishReason = String(d.delta.stop_reason);
    } else if (d.type === "content_block_start" && d.content_block?.type === "tool_use") {
      markFirstToken();
      acc.toolCalls.set(d.index ?? acc.toolCalls.size, {
        id: d.content_block.id ?? `call_${acc.toolCalls.size}`,
        name: d.content_block.name ?? "",
        argumentsRaw: "",
      });
    } else if (d.type === "content_block_delta") {
      if (d.delta?.type === "text_delta" && d.delta.text) {
        markFirstToken();
        acc.text += d.delta.text;
      } else if (d.delta?.type === "thinking_delta" && d.delta.thinking) {
        markFirstToken();
        acc.reasoningText += d.delta.thinking;
      } else if (d.delta?.type === "input_json_delta" && d.delta.partial_json) {
        const tc = acc.toolCalls.get(d.index ?? 0);
        if (tc) tc.argumentsRaw += d.delta.partial_json;
      }
    }
    return;
  }

  if (wire === "google-generative-ai") {
    if (d.usageMetadata) {
      acc.inputTokens = d.usageMetadata.promptTokenCount ?? acc.inputTokens;
      acc.outputTokens = d.usageMetadata.candidatesTokenCount ?? acc.outputTokens;
      if (Number.isFinite(d.usageMetadata.thoughtsTokenCount)) acc.reasoningTokens = d.usageMetadata.thoughtsTokenCount;
    }
    if (d.candidates?.[0]?.finishReason) acc.finishReason = String(d.candidates[0].finishReason);
    const parts = d.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      for (const p of parts) {
        if (typeof p?.text === "string" && p.text) {
          markFirstToken();
          if (p.thought) acc.reasoningText += p.text;
          else acc.text += p.text;
        } else if (p?.functionCall) {
          markFirstToken();
          acc.toolCalls.set(acc.toolCalls.size, {
            id: `call_${acc.toolCalls.size}`,
            name: p.functionCall.name ?? "",
            argumentsRaw: JSON.stringify(p.functionCall.args ?? {}),
          });
        }
      }
    }
    return;
  }

  if (wire === "openai-responses") {
    if (d.type === "response.output_text.delta" && typeof d.delta === "string") {
      markFirstToken();
      acc.text += d.delta;
    } else if (d.type === "response.reasoning_summary_text.delta" && typeof d.delta === "string") {
      markFirstToken();
      acc.reasoningText += d.delta;
    } else if (d.type === "response.output_item.added" && d.item?.type === "function_call") {
      markFirstToken();
      acc.toolCalls.set(d.output_index ?? acc.toolCalls.size, {
        id: d.item.call_id ?? d.item.id ?? `call_${acc.toolCalls.size}`,
        name: d.item.name ?? "",
        argumentsRaw: d.item.arguments ?? "",
      });
    } else if (d.type === "response.function_call_arguments.delta" && typeof d.delta === "string") {
      const tc = acc.toolCalls.get(d.output_index ?? 0);
      if (tc) tc.argumentsRaw += d.delta;
    } else if ((d.type === "response.completed" || d.type === "response.incomplete") && d.response) {
      if (d.response.usage) {
        acc.inputTokens = d.response.usage.input_tokens ?? acc.inputTokens;
        acc.outputTokens = d.response.usage.output_tokens ?? acc.outputTokens;
        const rt = d.response.usage.output_tokens_details?.reasoning_tokens;
        if (Number.isFinite(rt)) acc.reasoningTokens = rt;
      }
      const why = d.response.incomplete_details?.reason;
      acc.finishReason = why ? String(why) : d.type === "response.completed" ? "stop" : "incomplete";
    }
    return;
  }

  // openai-completions
  if (d.usage) {
    acc.inputTokens = d.usage.prompt_tokens ?? acc.inputTokens;
    acc.outputTokens = d.usage.completion_tokens ?? acc.outputTokens;
    const rt = d.usage.completion_tokens_details?.reasoning_tokens;
    if (Number.isFinite(rt)) acc.reasoningTokens = rt;
  }
  if (d.choices?.[0]?.finish_reason) acc.finishReason = String(d.choices[0].finish_reason);
  const delta = d.choices?.[0]?.delta;
  if (delta) {
    if (typeof delta.content === "string" && delta.content) {
      markFirstToken();
      acc.text += delta.content;
    } else if (Array.isArray(delta.content)) {
      // Content as typed PARTS (Mistral reasoning models: `[{type:"thinking",thinking:[{type:"text",text}]}]`, and
      // text parts `[{type:"text",text}]`). Dropping these lost the reasoning AND the first words of the answer.
      const { text, reasoning } = splitContentParts(delta.content);
      if (text) { markFirstToken(); acc.text += text; }
      if (reasoning) { markFirstToken(); acc.reasoningText += reasoning; }
    }
    const rText = delta.reasoning_content ?? delta.reasoning;
    if (typeof rText === "string" && rText) {
      markFirstToken();
      acc.reasoningText += rText;
    } else if (Array.isArray(delta.reasoning_details)) {
      // OpenRouter-style reasoning blocks (Inception mercury, OpenRouter): `reasoning.text` / `reasoning.summary` carry
      // readable text; `reasoning.encrypted` carries none but still proves the model is reasoning.
      for (const rd of delta.reasoning_details) {
        const t = typeof rd?.text === "string" ? rd.text : typeof rd?.summary === "string" ? rd.summary : "";
        if (t) { markFirstToken(); acc.reasoningText += t; }
        else if (rd?.type) acc.reasoningSeen = true;
      }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tcDelta of delta.tool_calls) {
        const idx = tcDelta.index ?? 0;
        let tc = acc.toolCalls.get(idx);
        if (!tc) {
          markFirstToken();
          tc = { id: tcDelta.id ?? `call_${idx}`, name: "", argumentsRaw: "" };
          acc.toolCalls.set(idx, tc);
        }
        if (tcDelta.id) tc.id = tcDelta.id;
        if (tcDelta.function?.name) tc.name += tcDelta.function.name;
        if (tcDelta.function?.arguments) tc.argumentsRaw += tcDelta.function.arguments;
      }
    }
  }
}

/** Text and reasoning out of an OpenAI-compatible `content` parts array (text / thinking / reasoning parts). */
export function splitContentParts(parts) {
  let text = "";
  let reasoning = "";
  const flat = (v) => (typeof v === "string" ? v : Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : x?.text ?? "")).join("") : v?.text ?? "");
  for (const p of Array.isArray(parts) ? parts : []) {
    if (typeof p === "string") { text += p; continue; }
    const type = String(p?.type ?? "");
    if (type === "thinking" || type === "reasoning" || type === "reasoning_text") reasoning += flat(p.thinking ?? p.reasoning ?? p.text);
    else if (type === "text" || type === "output_text" || !type) text += flat(p.text);
  }
  return { text, reasoning };
}

/** Default hard cap for a stream that IS answering (first byte arrived in time) but has not finished. */
export const DEFAULT_STREAM_CAP_MS = 90_000;
/** Bound on a non-SSE body kept for the plain-JSON fallback parse (the whole body, not a 4 KB head). */
const MAX_JSON_BODY_CHARS = 2 * 1024 * 1024;

/**
 * One direct probe. Timing (owner decision 2026-12-06):
 *   - `timeoutMs` (default 30 s): deadline for the FIRST BYTE of the response body. Nothing by then -> `timeout`
 *     (`timeoutKind: "first-byte"`): the model never answered.
 *   - `streamCapMs` (default 90 s, from request start): once bytes are flowing the stream may run to this cap. At the cap,
 *     whatever arrived is KEPT: with output -> `ok:true, truncated:true` (a slow but working model); without output ->
 *     `timeout` (`timeoutKind: "stream-cap"`, the stream was open but produced nothing).
 *   - the caller's `signal` aborting is a CANCEL (`aborted:true`), never a timeout.
 * Every result carries `firstByteMs` (null if none), `ttftMs`, `sseEventCount` and `endSeen` (the stream's own end marker
 * was received: `[DONE]`, `message_stop`, `response.completed|incomplete`, or a finish reason).
 */
async function executeDirectProbe(target, req, { tools = null, fetchImpl = globalThis.fetch, timeoutMs = 30_000, streamCapMs = DEFAULT_STREAM_CAP_MS, nowMs = () => Date.now(), signal } = {}) {
  const { wire, url, headers, body } = buildDirectRequest(target, req, { tools });
  const controller = new AbortController();
  let abortedBy = null; // "first-byte" | "stream-cap" | "caller"
  const abortWith = (why) => { if (!abortedBy) abortedBy = why; controller.abort(); };
  const onAbort = () => abortWith("caller");
  if (signal?.aborted) abortedBy = "caller";
  signal?.addEventListener?.("abort", onAbort, { once: true });
  const capMs = Math.max(timeoutMs, Number.isFinite(streamCapMs) && streamCapMs > 0 ? streamCapMs : timeoutMs);
  let firstByteTimer = setTimeout(() => abortWith("first-byte"), timeoutMs);
  const capTimer = setTimeout(() => abortWith("stream-cap"), capMs);
  const start = nowMs();
  let firstByteMs = null;
  const markFirstByte = () => {
    if (firstByteMs !== null) return;
    firstByteMs = Math.max(0, nowMs() - start);
    clearTimeout(firstByteTimer);
    firstByteTimer = null;
  };
  // Hoisted so an abort mid-stream can still report what had arrived.
  const acc = {
    text: "",
    reasoningText: "",
    toolCalls: new Map(),
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    finishReason: null,
    reasoningSeen: false,
    streamError: null,
    streamErrorStatus: null,
  };
  let ttftMs = null;
  let headersMs = null;
  let sseEventCount = 0;
  let endMarker = false;
  const finishToolCalls = () => Array.from(acc.toolCalls.values()).map((tc) => {
    let args = null;
    try {
      args = tc.argumentsRaw ? JSON.parse(tc.argumentsRaw) : {};
    } catch {
      args = null;
    }
    return { id: tc.id, name: tc.name, argumentsRaw: tc.argumentsRaw, arguments: args };
  });
  const endSeenNow = () => endMarker || acc.finishReason !== null;

  try {
    if (abortedBy === "caller") throw Object.assign(new Error("aborted"), { name: "AbortError" });
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    headersMs = Math.max(0, nowMs() - start);
    if (!res.ok) {
      markFirstByte();
      let errText = "";
      try {
        errText = await res.text();
      } catch {
        // ignore
      }
      const retryAfterMs = parseRetryAfterMs(res.headers, nowMs());
      return {
        ok: false,
        httpStatus: res.status,
        ...(retryAfterMs !== null ? { retryAfterMs } : {}),
        ttftMs: null,
        firstByteMs,
        durationMs: Math.max(0, nowMs() - start),
        text: "",
        reasoningText: "",
        toolCalls: [],
        usage: { inputTokens: null, outputTokens: null },
        errorText: errText,
      };
    }

    const markFirstToken = () => {
      if (ttftMs === null) ttftMs = Math.max(0, nowMs() - start);
    };

    const parser = createSseParser();
    // The whole non-SSE body (bounded) for the plain-JSON fallback; dropped once SSE events appear.
    let rawBody = "";
    const keepRaw = (chunk) => {
      if (sseEventCount === 0 && rawBody.length < MAX_JSON_BODY_CHARS) rawBody += chunk.slice(0, MAX_JSON_BODY_CHARS - rawBody.length);
    };
    const handleEvents = (evs) => {
      for (const ev of evs) {
        sseEventCount += 1;
        if (ev?.type === "[DONE]" || ev?.type === "message_stop" || ev?.type === "response.completed" || ev?.type === "response.incomplete" || ev?.data?.type === "message_stop") endMarker = true;
        consumeEvent(wire, ev, acc, markFirstToken);
      }
    };
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = typeof value === "string" ? value : decoder.decode(value, { stream: true });
        if (chunk) markFirstByte();
        keepRaw(chunk);
        handleEvents(parser.push(chunk));
      }
      const tail = decoder.decode();
      if (tail) {
        keepRaw(tail);
        handleEvents(parser.push(tail));
      }
      handleEvents(parser.flush());
    } else {
      const text = await res.text();
      if (text) markFirstByte();
      keepRaw(text);
      handleEvents(parser.push(text));
      handleEvents(parser.flush());
    }

    // Some endpoints ignore `stream: true` and return plain JSON (either an error object or a non-stream completion).
    if (sseEventCount === 0 && rawBody.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(rawBody);
        endMarker = true; // a complete JSON document is a finished reply
        if (!captureStreamError(parsed, acc)) {
          const msgContent = parsed?.choices?.[0]?.message?.content;
          if (typeof msgContent === "string" && msgContent) {
            markFirstToken();
            acc.text = msgContent;
          } else if (Array.isArray(msgContent)) {
            const { text, reasoning } = splitContentParts(msgContent);
            if (text || reasoning) markFirstToken();
            acc.text = text;
            acc.reasoningText = reasoning;
          }
          if (parsed?.choices?.[0]?.finish_reason) acc.finishReason = String(parsed.choices[0].finish_reason);
        }
      } catch {
        // leave unparsed
      }
    }

    const toolCalls = finishToolCalls();

    const hasOutput = Boolean(acc.text.trim() || acc.reasoningText.trim() || toolCalls.length > 0);
    if (acc.streamError && !hasOutput) {
      return {
        ok: false,
        httpStatus: acc.streamErrorStatus ?? res.status,
        ttftMs,
        firstByteMs,
        durationMs: Math.max(0, nowMs() - start),
        text: "",
        reasoningText: "",
        toolCalls: [],
        usage: { inputTokens: acc.inputTokens, outputTokens: acc.outputTokens },
        errorText: acc.streamError,
      };
    }

    return {
      ok: true,
      httpStatus: res.status,
      ttftMs,
      firstByteMs,
      durationMs: Math.max(0, nowMs() - start),
      text: acc.text,
      reasoningText: acc.reasoningText,
      toolCalls,
      usage: { inputTokens: acc.inputTokens, outputTokens: acc.outputTokens, reasoningTokens: acc.reasoningTokens },
      finishReason: acc.finishReason,
      reasoningSeen: Boolean(acc.reasoningSeen || acc.reasoningText.trim()),
      sseEventCount,
      endSeen: endSeenNow(),
      errorText: "",
    };
  } catch (err) {
    const durationMs = Math.max(0, nowMs() - start);
    const isAbort = err?.name === "AbortError" || controller.signal.aborted;
    const secs = (ms) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
    if (isAbort && abortedBy === "caller") {
      return {
        ok: false, aborted: true, timeout: false, httpStatus: null, ttftMs, firstByteMs, durationMs,
        text: "", reasoningText: "", toolCalls: [], usage: { inputTokens: null, outputTokens: null },
        errorText: "probe cancelled",
      };
    }
    if (isAbort && abortedBy === "stream-cap") {
      // The stream was answering when the cap hit: keep what it had said.
      const toolCalls = finishToolCalls();
      const hasOutput = Boolean(acc.text.trim() || acc.reasoningText.trim() || toolCalls.length > 0);
      if (hasOutput) {
        return {
          ok: true, truncated: true, httpStatus: 200, ttftMs, firstByteMs, durationMs,
          text: acc.text, reasoningText: acc.reasoningText, toolCalls,
          usage: { inputTokens: acc.inputTokens, outputTokens: acc.outputTokens, reasoningTokens: acc.reasoningTokens },
          finishReason: acc.finishReason, reasoningSeen: Boolean(acc.reasoningSeen || acc.reasoningText.trim()),
          sseEventCount, endSeen: false, streamCapMs: capMs,
          errorText: "",
        };
      }
      return {
        ok: false, timeout: true, timeoutKind: "stream-cap", httpStatus: null, ttftMs, firstByteMs, durationMs,
        text: "", reasoningText: "", toolCalls: [], usage: { inputTokens: null, outputTokens: null },
        sseEventCount,
        errorText: `stream open but no output within ${secs(capMs)} (first byte at ${secs(firstByteMs ?? 0)}, ${sseEventCount} events)`,
      };
    }
    if (isAbort) {
      return {
        ok: false, timeout: true, timeoutKind: "first-byte", httpStatus: null, ttftMs: null, firstByteMs, durationMs,
        text: "", reasoningText: "", toolCalls: [], usage: { inputTokens: null, outputTokens: null },
        errorText: headersMs === null
          ? `no response within ${secs(timeoutMs)} (no first byte)`
          : `no response body within ${secs(timeoutMs)} (HTTP headers at ${secs(headersMs)}, then nothing)`,
      };
    }
    return {
      ok: false,
      timeout: false,
      httpStatus: null,
      ttftMs: null,
      firstByteMs,
      durationMs,
      text: "",
      reasoningText: "",
      toolCalls: [],
      usage: { inputTokens: null, outputTokens: null },
      errorText: String(err?.message ?? err),
    };
  } finally {
    if (firstByteTimer) clearTimeout(firstByteTimer);
    clearTimeout(capTimer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

/**
 * Create the built-in zero-CCR `direct` ProbeTransport.
 */
export function createDirectTransport({ fetchImpl = globalThis.fetch, nowMs = () => Date.now() } = {}) {
  return {
    name: "direct",
    async healthCheck() {
      return { ok: true, reason: "direct HTTP transport requires no local gateway" };
    },
    async probeChat(target, req = {}, opts = {}) {
      return executeDirectProbe(target, req, { ...opts, fetchImpl, nowMs });
    },
    async probeTools(target, req = {}, opts = {}) {
      return executeDirectProbe(target, req, { ...opts, tools: req.tools ?? [], fetchImpl, nowMs });
    },
  };
}
