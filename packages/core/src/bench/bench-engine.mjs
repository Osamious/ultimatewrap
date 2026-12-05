import {
  BENCH_PROMPT,
  BENCH_MAX_TOKENS,
  benchKey,
  classifyHttpFailure,
  getBenchRecord,
  setBenchRecord,
  isFreshForTtl,
  emptyBenchStore,
} from "./bench-data.mjs";
import { validateTransport } from "./transport.mjs";

export function estimateRowCostUsd(row, { promptTokens = 20, maxOutputTokens = BENCH_MAX_TOKENS } = {}) {
  const inp = Number(row?.pricing?.inputPerMillion ?? row?.inputPerMillion ?? 0);
  const out = Number(row?.pricing?.outputPerMillion ?? row?.outputPerMillion ?? 0);
  if (!Number.isFinite(inp) || !Number.isFinite(out) || (inp <= 0 && out <= 0)) return 0;
  return (promptTokens * inp + maxOutputTokens * out) / 1_000_000;
}

export function actualCostUsd(row, usage) {
  const inp = Number(row?.pricing?.inputPerMillion ?? row?.inputPerMillion ?? 0);
  const out = Number(row?.pricing?.outputPerMillion ?? row?.outputPerMillion ?? 0);
  if (!Number.isFinite(inp) || !Number.isFinite(out)) return 0;
  const inTok = Number(usage?.inputTokens ?? 20);
  const outTok = Number(usage?.outputTokens ?? BENCH_MAX_TOKENS);
  return Math.max(0, (inTok * inp + outTok * out) / 1_000_000);
}

/**
 * Run a streaming chat benchmark sweep over `rows` using any registered ProbeTransport.
 * Enforces TTL reuse, per-row cost ceiling, cumulative spend cap, time slice deadline,
 * and provider auth/pay short-circuiting.
 */
export async function runBenchSweep({
  transport,
  rows,
  store = emptyBenchStore(),
  resolveTarget = (row) => row,
  setAsPrimary = true,
  maxSpendUsd = 5.0,
  maxRowCostUsd = 0.1,
  maxMinutes = 150,
  ttlDays = 6,
  timeoutMs = 30_000,
  now = () => new Date(),
  signal,
  onResult,
} = {}) {
  validateTransport(transport);

  const health = await transport.healthCheck();
  if (!health?.ok) {
    return {
      ok: false,
      abortedReason: `transport '${transport.name}' unhealthy: ${health?.reason ?? "unknown"}`,
      probed: 0,
      skipped: 0,
      reused: 0,
      totalSpentUsd: 0,
      store,
    };
  }

  const startMs = now().getTime();
  const deadlineMs = startMs + maxMinutes * 60_000;
  const providerSkipReason = new Map();

  let probed = 0;
  let skipped = 0;
  let reused = 0;
  let totalSpentUsd = 0;
  let stoppedEarly = null;

  for (const row of rows) {
    if (signal?.aborted) {
      stoppedEarly = "aborted";
      break;
    }
    if (now().getTime() >= deadlineMs) {
      stoppedEarly = "time-slice";
      break;
    }

    const key = benchKey(row.provider, row.model);
    const existing = getBenchRecord(store, key, transport.name);
    if (isFreshForTtl(existing, { ttlDays, nowMs: now().getTime() })) {
      reused++;
      continue;
    }

    const providerReason = providerSkipReason.get(row.provider);
    if (providerReason) {
      const rec = setBenchRecord(
        store,
        key,
        {
          status: "skip",
          transport: transport.name,
          at: now().toISOString(),
          skipReason: providerReason,
        },
        { setAsPrimary },
      );
      skipped++;
      onResult?.(key, rec);
      continue;
    }

    const estCost = estimateRowCostUsd(row);
    if (estCost > maxRowCostUsd) {
      const rec = setBenchRecord(
        store,
        key,
        {
          status: "skip",
          transport: transport.name,
          at: now().toISOString(),
          skipReason: "row-cost",
          costUsd: estCost,
        },
        { setAsPrimary },
      );
      skipped++;
      onResult?.(key, rec);
      continue;
    }

    if (totalSpentUsd + estCost > maxSpendUsd) {
      stoppedEarly = "spend-cap";
      const rec = setBenchRecord(
        store,
        key,
        {
          status: "skip",
          transport: transport.name,
          at: now().toISOString(),
          skipReason: "spend-cap",
        },
        { setAsPrimary },
      );
      skipped++;
      onResult?.(key, rec);
      break;
    }

    const target = await resolveTarget(row);
    const res = await transport.probeChat(
      target,
      { prompt: BENCH_PROMPT, maxTokens: BENCH_MAX_TOKENS },
      { timeoutMs, signal },
    );

    const at = now().toISOString();
    let status;
    let preview = "";
    let message = "";
    let thinkingOnly = false;

    if (res.ok) {
      if (res.text && res.text.trim()) {
        status = "ok";
        preview = res.text;
      } else if (res.reasoningText && res.reasoningText.trim()) {
        status = "ok";
        preview = res.reasoningText;
        thinkingOnly = true;
      } else {
        status = "empty";
      }
    } else if (res.timeout) {
      status = "timeout";
      message = res.errorText || "request timed out";
    } else {
      status = classifyHttpFailure(res.httpStatus, res.errorText);
      message = res.errorText || `HTTP ${res.httpStatus ?? "network error"}`;
    }

    const spent = res.ok ? actualCostUsd(row, res.usage) : 0;
    totalSpentUsd += spent;

    if (status === "auth") providerSkipReason.set(row.provider, "provider-auth");
    if (status === "pay" && row.requiresBalance) providerSkipReason.set(row.provider, "provider-unfunded");

    const rec = setBenchRecord(
      store,
      key,
      {
        status,
        transport: transport.name,
        at,
        httpStatus: res.httpStatus,
        ttftMs: res.ttftMs,
        durationMs: res.durationMs,
        inputTokens: res.usage?.inputTokens ?? null,
        outputTokens: res.usage?.outputTokens ?? null,
        costUsd: spent,
        preview,
        message,
        thinkingOnly,
      },
      { setAsPrimary },
    );
    probed++;
    onResult?.(key, rec);
  }

  return {
    ok: true,
    transport: transport.name,
    probed,
    skipped,
    reused,
    totalSpentUsd: Number(totalSpentUsd.toFixed(6)),
    stoppedEarly,
    store,
  };
}

const DEFAULT_FIDELITY_TOOL = Object.freeze({
  name: "get_weather",
  description: "Return the current weather for a city.",
  parameters: {
    type: "object",
    properties: {
      city: { type: "string", description: "City name" },
      unit: { type: "string", enum: ["celsius", "fahrenheit"] },
    },
    required: ["city"],
  },
});

/**
 * Transport-agnostic basic tool-fidelity probe (verifies the model emits a valid
 * structured tool call with matching name and required argument type).
 */
export async function probeToolFidelity(
  transport,
  target,
  { timeoutMs = 30_000, now = () => new Date(), signal } = {},
) {
  validateTransport(transport);
  if (typeof transport.probeTools !== "function") {
    return {
      ok: false,
      tier: "unsupported",
      transport: transport.name,
      at: now().toISOString(),
      reason: `transport '${transport.name}' does not support tool probes`,
    };
  }

  const res = await transport.probeTools(
    target,
    {
      prompt: "Call get_weather for Tokyo in celsius. Do not answer without calling the tool.",
      maxTokens: 128,
      tools: [DEFAULT_FIDELITY_TOOL],
    },
    { timeoutMs, signal },
  );

  const at = now().toISOString();
  if (!res.ok) {
    return {
      ok: false,
      tier: "fail",
      transport: transport.name,
      at,
      status: res.timeout ? "timeout" : classifyHttpFailure(res.httpStatus, res.errorText),
      message: res.errorText ?? "",
    };
  }

  const call = (res.toolCalls ?? []).find((tc) => tc.name === "get_weather");
  if (!call) {
    return {
      ok: false,
      tier: "no-tool-call",
      transport: transport.name,
      at,
      durationMs: res.durationMs,
    };
  }

  const validCity = typeof call.arguments?.city === "string" && call.arguments.city.trim().length > 0;
  return {
    ok: validCity,
    tier: validCity ? "pass" : "bad-args",
    transport: transport.name,
    at,
    durationMs: res.durationMs,
    toolCallCount: res.toolCalls.length,
  };
}
