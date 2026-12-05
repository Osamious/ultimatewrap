// Optional CCR ProbeTransport implementing @uw/core/bench's ProbeTransport contract.
// Registered into the core transport registry ONLY when `"ccr"` is enabled.
import {
  BENCH_PROMPT,
  BENCH_MAX_TOKENS,
  createSseParser,
  redactClip,
  validateTransport,
} from "@uw/core";
import { readCcrService, checkCcrHealth } from "./client.mjs";

/**
 * Create a `ProbeTransport` (`name: "ccr"`) that sends chat & tool-fidelity
 * probes through the local Claude Code Router gateway.
 */
export function createCcrTransport({
  service = null,
  fetchImpl = globalThis.fetch,
  nowMs = () => Date.now(),
  env = process.env,
} = {}) {
  function resolveOriginAndHeaders() {
    const svc = service ?? readCcrService({ env });
    if (!svc) throw new Error("CCR service.json not found");
    const headers = {
      "content-type": "application/json",
      "x-uw-probe": "ccr-transport",
    };
    if (svc.token) headers["x-ccr-web-auth"] = svc.token;
    return { origin: svc.origin, headers };
  }

  const transport = {
    name: "ccr",

    async healthCheck() {
      return checkCcrHealth({ service, fetchImpl, env });
    },

    async probeChat(target, req = {}, opts = {}) {
      const { origin, headers } = resolveOriginAndHeaders();
      const timeoutMs = opts.timeoutMs ?? 30_000;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error("timeout")), timeoutMs);
      timer.unref?.();

      const startedAt = nowMs();
      try {
        const res = await fetchImpl(`${origin}/v1/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: `${target.provider},${target.model}`,
            max_tokens: req.maxTokens ?? BENCH_MAX_TOKENS,
            stream: true,
            messages: [{ role: "user", content: req.prompt ?? BENCH_PROMPT }],
          }),
          signal: opts.signal ? AbortSignal.any([ac.signal, opts.signal]) : ac.signal,
        });

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          return {
            ok: false,
            httpStatus: res.status,
            errorText: redactClip(text || `HTTP ${res.status}`, 180),
            durationMs: Math.max(0, nowMs() - startedAt),
          };
        }

        let ttftMs = null;
        let textOut = "";
        let inputTokens = 0;
        let outputTokens = 0;

        const parser = createSseParser();
        const consumeEvents = (events) => {
          for (const ev of events ?? []) {
            if (!ev || ev.type === "[DONE]" || !ev.data) continue;
            const j = ev.data;
            const delta =
              j?.delta?.text ??
              j?.choices?.[0]?.delta?.content ??
              j?.content_block?.text ??
              "";
            if (delta) {
              if (ttftMs === null) ttftMs = Math.max(0, nowMs() - startedAt);
              textOut += delta;
            }
            if (Number.isFinite(j?.usage?.input_tokens)) inputTokens = j.usage.input_tokens;
            if (Number.isFinite(j?.usage?.output_tokens)) outputTokens = j.usage.output_tokens;
          }
        };

        if (res.body && typeof res.body.getReader === "function") {
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            consumeEvents(parser.push(dec.decode(value, { stream: true })));
          }
          consumeEvents(parser.flush());
        } else {
          const bodyText = await res.text();
          consumeEvents(parser.push(bodyText));
          consumeEvents(parser.flush());
        }

        const durationMs = Math.max(1, nowMs() - startedAt);
        const estOutput = outputTokens > 0 ? outputTokens : Math.max(1, Math.ceil(textOut.length / 4));

        return {
          ok: true,
          httpStatus: res.status,
          ttftMs: ttftMs ?? durationMs,
          durationMs,
          text: textOut,
          usage: {
            inputTokens: inputTokens || 20,
            outputTokens: estOutput,
          },
        };
      } catch (err) {
        const msg = String(err?.message ?? err);
        return {
          ok: false,
          timeout: /timeout|abort/i.test(msg),
          errorText: redactClip(msg, 180),
          durationMs: Math.max(0, nowMs() - startedAt),
        };
      } finally {
        clearTimeout(timer);
      }
    },

    async probeTools(target, req = {}, opts = {}) {
      const { origin, headers } = resolveOriginAndHeaders();
      const timeoutMs = opts.timeoutMs ?? 30_000;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error("timeout")), timeoutMs);
      timer.unref?.();

      const startedAt = nowMs();
      try {
        const res = await fetchImpl(`${origin}/v1/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: `${target.provider},${target.model}`,
            max_tokens: req.maxTokens ?? 128,
            stream: false,
            tools: req.tools ?? [],
            messages: [{ role: "user", content: req.prompt ?? "" }],
          }),
          signal: opts.signal ? AbortSignal.any([ac.signal, opts.signal]) : ac.signal,
        });
        const durationMs = Math.max(1, nowMs() - startedAt);
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          return {
            ok: false,
            httpStatus: res.status,
            errorText: redactClip(text || `HTTP ${res.status}`, 180),
            durationMs,
          };
        }
        const json = await res.json();
        const toolCalls = [];

        const blocks = Array.isArray(json?.content) ? json.content : [];
        for (const b of blocks) {
          if (b?.type === "tool_use" && b.name) {
            toolCalls.push({ name: b.name, arguments: b.input ?? {} });
          }
        }
        const openaiCalls = json?.choices?.[0]?.message?.tool_calls ?? [];
        for (const tc of openaiCalls) {
          let parsedArgs = {};
          try {
            parsedArgs =
              typeof tc.function?.arguments === "string"
                ? JSON.parse(tc.function.arguments)
                : (tc.function?.arguments ?? {});
          } catch {
            parsedArgs = {};
          }
          if (tc.function?.name) {
            toolCalls.push({ name: tc.function.name, arguments: parsedArgs });
          }
        }

        return { ok: true, httpStatus: res.status, durationMs, toolCalls };
      } catch (err) {
        const msg = String(err?.message ?? err);
        return {
          ok: false,
          timeout: /timeout|abort/i.test(msg),
          errorText: redactClip(msg, 180),
          durationMs: Math.max(0, nowMs() - startedAt),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };

  return validateTransport(transport);
}

/**
 * Convenience helper to register the CCR transport into a core TransportRegistry.
 */
export function registerCcrTransport(registry, opts = {}) {
  const transport = createCcrTransport(opts);
  registry.register(transport);
  return transport;
}
