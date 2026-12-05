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

function consumeEvent(wire, ev, acc, markFirstToken) {
  const d = ev?.data;
  if (!d || typeof d !== "object") return;

  if (wire === "anthropic-messages") {
    if (d.type === "message_start" && d.message?.usage) {
      acc.inputTokens = d.message.usage.input_tokens ?? acc.inputTokens;
    } else if (d.type === "message_delta" && d.usage) {
      acc.outputTokens = d.usage.output_tokens ?? acc.outputTokens;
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
    }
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
    } else if (d.type === "response.completed" && d.response?.usage) {
      acc.inputTokens = d.response.usage.input_tokens ?? acc.inputTokens;
      acc.outputTokens = d.response.usage.output_tokens ?? acc.outputTokens;
    }
    return;
  }

  // openai-completions
  if (d.usage) {
    acc.inputTokens = d.usage.prompt_tokens ?? acc.inputTokens;
    acc.outputTokens = d.usage.completion_tokens ?? acc.outputTokens;
  }
  const delta = d.choices?.[0]?.delta;
  if (delta) {
    if (typeof delta.content === "string" && delta.content) {
      markFirstToken();
      acc.text += delta.content;
    }
    const rText = delta.reasoning_content ?? delta.reasoning;
    if (typeof rText === "string" && rText) {
      markFirstToken();
      acc.reasoningText += rText;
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

async function executeDirectProbe(target, req, { tools = null, fetchImpl = globalThis.fetch, timeoutMs = 30_000, nowMs = () => Date.now(), signal } = {}) {
  const { wire, url, headers, body } = buildDirectRequest(target, req, { tools });
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener?.("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = nowMs();

  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      let errText = "";
      try {
        errText = await res.text();
      } catch {
        // ignore
      }
      return {
        ok: false,
        httpStatus: res.status,
        ttftMs: null,
        durationMs: Math.max(0, nowMs() - start),
        text: "",
        reasoningText: "",
        toolCalls: [],
        usage: { inputTokens: null, outputTokens: null },
        errorText: errText,
      };
    }

    const acc = {
      text: "",
      reasoningText: "",
      toolCalls: new Map(),
      inputTokens: null,
      outputTokens: null,
    };
    let ttftMs = null;
    const markFirstToken = () => {
      if (ttftMs === null) ttftMs = Math.max(0, nowMs() - start);
    };

    const parser = createSseParser();
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = typeof value === "string" ? value : decoder.decode(value, { stream: true });
        for (const ev of parser.push(chunk)) {
          consumeEvent(wire, ev, acc, markFirstToken);
        }
      }
      const tail = decoder.decode();
      if (tail) {
        for (const ev of parser.push(tail)) consumeEvent(wire, ev, acc, markFirstToken);
      }
      for (const ev of parser.flush()) consumeEvent(wire, ev, acc, markFirstToken);
    } else {
      const text = await res.text();
      for (const ev of parser.push(text)) consumeEvent(wire, ev, acc, markFirstToken);
      for (const ev of parser.flush()) consumeEvent(wire, ev, acc, markFirstToken);
    }

    const toolCalls = Array.from(acc.toolCalls.values()).map((tc) => {
      let args = null;
      try {
        args = tc.argumentsRaw ? JSON.parse(tc.argumentsRaw) : {};
      } catch {
        args = null;
      }
      return { id: tc.id, name: tc.name, argumentsRaw: tc.argumentsRaw, arguments: args };
    });

    return {
      ok: true,
      httpStatus: res.status,
      ttftMs,
      durationMs: Math.max(0, nowMs() - start),
      text: acc.text,
      reasoningText: acc.reasoningText,
      toolCalls,
      usage: { inputTokens: acc.inputTokens, outputTokens: acc.outputTokens },
      errorText: "",
    };
  } catch (err) {
    const isTimeout = err?.name === "AbortError";
    return {
      ok: false,
      timeout: isTimeout,
      httpStatus: null,
      ttftMs: null,
      durationMs: Math.max(0, nowMs() - start),
      text: "",
      reasoningText: "",
      toolCalls: [],
      usage: { inputTokens: null, outputTokens: null },
      errorText: isTimeout ? "request timed out" : String(err?.message ?? err),
    };
  } finally {
    clearTimeout(timer);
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
