import {
  BENCH_PROMPT,
  BENCH_MAX_TOKENS,
  benchKey,
  classifyHttpFailure,
  detectHttp200Notice,
  extractErrorMessage,
  isAccountWidePayError,
  isExplicitAuthFailure,
  getBenchRecord,
  setBenchRecord,
  isFreshForTtl,
  emptyBenchStore,
  REASONING_MANDATORY_RE,
  minBudgetFromError,
  isBudgetStop,
  refineStatusForModel,
  failureMessageFor,
  GATEWAY_TIMEOUT_STATUSES,
  isOverloadStatus,
} from "./bench-data.mjs";
import { validateTransport } from "./transport.mjs";

/** The output budget of the ONE follow-up probe a budget-starved (or budget-refused) model gets. */
export const BENCH_RETRY_MAX_TOKENS = 1024;
const MAX_RETRY_BUDGET = 4096;

const hasAnyOutput = (res) =>
  Boolean(res?.ok && ((res.text && res.text.trim()) || (res.reasoningText && res.reasoningText.trim()) || res.toolCalls?.length));

/**
 * Should this probe result be retried once with a bigger output budget, and with which budget?
 *   - HTTP 200 with NO text, NO reasoning and NO tool call (an `empty`): the classic cause is a reasoning model whose
 *     hidden reasoning spent the whole 96-token probe budget (`finish_reason: length`, nothing streamed back).
 *   - a refusal that names a minimum budget ("max_tokens must be at least 1024").
 *   - a refusal saying reasoning is mandatory (the retry still sends NO reasoning-disable field; it only gives the
 *     mandatory reasoning room to finish).
 * Returns the budget to retry with, or null.
 */
export function retryBudgetFor(res, sentMaxTokens, retryMaxTokens = BENCH_RETRY_MAX_TOKENS) {
  if (!res || res.timeout) return null;
  if (res.ok) {
    if ((res.text && res.text.trim()) || res.toolCalls?.length) return null;
    // Reasoning arrived but the budget ran out before the answer: retry so the record holds a real answer.
    const reasoned = Boolean(res.reasoningText && res.reasoningText.trim());
    if (reasoned && !isBudgetStop(res.finishReason)) return null;
    return retryMaxTokens > sentMaxTokens ? retryMaxTokens : null;
  }
  const status = res.httpStatus;
  if (!(status >= 400 && status < 500) || status === 429 || status === 401 || status === 402) return null;
  const demanded = minBudgetFromError(res.errorText);
  if (demanded && demanded > sentMaxTokens) return Math.min(MAX_RETRY_BUDGET, Math.max(demanded, retryMaxTokens));
  if (REASONING_MANDATORY_RE.test(String(res.errorText ?? ""))) return retryMaxTokens > sentMaxTokens ? retryMaxTokens : null;
  return null;
}

/** The `message` an `empty` record carries: why the HTTP-200 stream had nothing to show. */
export function emptyReason(res, maxTokens) {
  const why = res?.finishReason ? `finish_reason ${res.finishReason}` : "no finish_reason";
  const rt = Number.isFinite(res?.usage?.reasoningTokens) && res.usage.reasoningTokens > 0 ? `, ${res.usage.reasoningTokens} reasoning tokens` : "";
  if (isBudgetStop(res?.finishReason)) {
    return `HTTP 200 but no text: the ${maxTokens}-token budget ran out before any answer (${why}${rt}; hidden reasoning)`;
  }
  // How the stream ENDED is the evidence (a missing finish_reason alone is not: some hosts never send one).
  if (typeof res?.endSeen === "boolean") {
    const n = Number.isInteger(res.sseEventCount) ? res.sseEventCount : null;
    if (res.endSeen) {
      return `HTTP 200, finished cleanly with no output at ${maxTokens} tokens (end marker received, ${why}${rt})`;
    }
    return `HTTP 200 but the stream closed before finishing at ${maxTokens} tokens (no end marker, ${n ?? "?"} event${n === 1 ? "" : "s"}${rt})`;
  }
  return `HTTP 200 but no text and no reasoning came back at ${maxTokens} tokens (${why}${rt})`;
}

function isLikelyFreeModel(row) {
  if (row?.pricing?.free === true) return true;
  const badge = String(row?.pricing?.badge ?? "").toUpperCase();
  if (badge === "FREE" || badge === "FREE?") return true;
  if (/(?::free|-free)$/i.test(String(row?.model ?? ""))) return true;
  const inp = row?.pricing?.inputPerMillion;
  const out = row?.pricing?.outputPerMillion;
  if (inp === 0 && out === 0) return true;
  return false;
}

function defaultSleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function extractRequestedCooldownMs(res) {
  if (Number.isFinite(res?.retryAfterMs) && res.retryAfterMs > 0) {
    return Math.round(res.retryAfterMs);
  }
  const text = String(res?.errorText ?? "");
  const retryMatch = text.match(
    /\bretry\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)\b/i,
  );
  if (retryMatch) {
    const val = Number(retryMatch[1]);
    const unit = retryMatch[2].toLowerCase();
    if (Number.isFinite(val) && val > 0) {
      const ms = unit.startsWith("ms") || unit.startsWith("milli")
        ? val
        : unit.startsWith("h")
          ? val * 3_600_000
          : unit.startsWith("m")
            ? val * 60_000
            : val * 1_000;
      return Math.round(ms);
    }
  }
  const perMinMatch = text.match(/\bper\s+(\d+)\s*minute/i);
  if (perMinMatch) {
    const mins = Number(perMinMatch[1]);
    if (Number.isFinite(mins) && mins > 0) return Math.round(mins * 60_000);
  }
  return null;
}

function parseRateBackoffMs(res, hits, maxBackoffMs) {
  const requested = extractRequestedCooldownMs(res);
  if (requested !== null) {
    return Math.max(1_000, Math.min(maxBackoffMs, requested));
  }
  const exp = 2_000 * 2 ** Math.min(3, Math.max(0, hits - 1));
  return Math.max(1_000, Math.min(maxBackoffMs, exp));
}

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
 * round-robin provider pacing with 429 cooldown/retry, HTTP-200 notice detection,
 * and genuine HTTP-401 provider-auth short-circuiting.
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
  streamCapMs = 90_000,
  interleaveProviders = true,
  maxRateRetries = 1,
  retryMaxTokens = BENCH_RETRY_MAX_TOKENS,
  maxRateBackoffMs = 15_000,
  maxIdleWaitMs = 15_000,
  maxConsecutiveRateFailures = 2,
  providerPaySkipThreshold = 2,
  sleep = defaultSleep,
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
  const providerSkipReason = new Map(); // provider -> { reason, paidOnly: boolean }
  const providerHadSuccess = new Set();
  const providerNextAllowedMs = new Map();
  const providerPaceMs = new Map();
  const providerRateHits = new Map();
  const providerConsecutiveRates = new Map();
  const providerConsecutiveAccountPay = new Map();

  let probed = 0;
  let skipped = 0;
  let reused = 0;
  let totalSpentUsd = 0;
  let stoppedEarly = null;
  let index = 0;

  const makeMeta = (row, action) => ({
    index,
    total: rows.length,
    probed,
    skipped,
    reused,
    totalSpentUsd: Number(totalSpentUsd.toFixed(6)),
    provider: row.provider,
    model: row.model,
    action,
  });

  // Build per-provider FIFO queues preserving first-appearance provider & model order.
  const queues = new Map();
  const providerOrder = [];
  for (const row of rows) {
    let q = queues.get(row.provider);
    if (!q) {
      q = [];
      queues.set(row.provider, q);
      providerOrder.push(row.provider);
    }
    q.push({ row, rateRetries: 0 });
  }

  let rrCursor = 0;
  const hasWork = () => {
    for (const p of providerOrder) {
      if ((queues.get(p)?.length ?? 0) > 0) return true;
    }
    return false;
  };

  while (hasWork()) {
    if (signal?.aborted) {
      stoppedEarly = "aborted";
      break;
    }
    const loopNowMs = now().getTime();
    if (loopNowMs >= deadlineMs) {
      stoppedEarly = "time-slice";
      break;
    }

    let chosenProvider = null;
    if (!interleaveProviders) {
      for (const p of providerOrder) {
        if ((queues.get(p)?.length ?? 0) > 0) {
          chosenProvider = p;
          break;
        }
      }
      if (chosenProvider && !providerSkipReason.has(chosenProvider)) {
        const nextAt = providerNextAllowedMs.get(chosenProvider) ?? 0;
        const waitMs = nextAt - loopNowMs;
        if (waitMs > 0) {
          if (waitMs <= maxIdleWaitMs && loopNowMs + waitMs < deadlineMs) {
            await sleep(waitMs, signal);
            continue;
          }
          // Cooldown exceeds quick wait ceiling: skip remaining models for this provider for this sweep.
          providerNextAllowedMs.delete(chosenProvider);
          providerSkipReason.set(chosenProvider, { reason: "provider-rate", paidOnly: false });
        }
      }
    } else {
      const n = providerOrder.length;
      for (let step = 0; step < n; step++) {
        const idx = (rrCursor + step) % n;
        const p = providerOrder[idx];
        const q = queues.get(p);
        if (!q || q.length === 0) continue;
        const skipInfo = providerSkipReason.get(p);
        const nextRowSkipped = skipInfo && (!skipInfo.paidOnly || !isLikelyFreeModel(q[0]?.row));
        const nextAt = providerNextAllowedMs.get(p) ?? 0;
        if (nextRowSkipped || nextAt <= loopNowMs) {
          chosenProvider = p;
          rrCursor = (idx + 1) % n;
          break;
        }
      }
      if (!chosenProvider) {
        // Every remaining provider is cooling down from a 429: find earliest ready provider.
        let earliestProvider = null;
        let earliestAt = Infinity;
        for (const p of providerOrder) {
          const q = queues.get(p);
          if (!q || q.length === 0) continue;
          const nextAt = providerNextAllowedMs.get(p) ?? 0;
          if (nextAt < earliestAt) {
            earliestAt = nextAt;
            earliestProvider = p;
          }
        }
        if (!earliestProvider) break;
        const waitMs = earliestAt - loopNowMs;
        if (waitMs > 0 && waitMs <= maxIdleWaitMs && loopNowMs + waitMs < deadlineMs) {
          await sleep(waitMs, signal);
          continue;
        }
        // Cooldown exceeds maxIdleWaitMs (or deadline): skip remaining models for this provider without stalling.
        providerNextAllowedMs.delete(earliestProvider);
        providerSkipReason.set(earliestProvider, { reason: "provider-rate", paidOnly: false });
        chosenProvider = earliestProvider;
      }
    }

    if (!chosenProvider) break;
    const queue = queues.get(chosenProvider);
    const item = queue.shift();
    if (!item) continue;
    const { row, rateRetries } = item;

    const key = benchKey(row.provider, row.model);
    const existing = getBenchRecord(store, key, transport.name);
    if (rateRetries === 0 && isFreshForTtl(existing, { ttlDays, nowMs: now().getTime() })) {
      index++;
      reused++;
      continue;
    }

    const providerSkip = providerSkipReason.get(row.provider);
    if (providerSkip && (!providerSkip.paidOnly || !isLikelyFreeModel(row))) {
      index++;
      const rec = setBenchRecord(
        store,
        key,
        {
          status: "skip",
          transport: transport.name,
          at: now().toISOString(),
          skipReason: providerSkip.reason,
          preview: "",
          message: "",
        },
        { setAsPrimary },
      );
      skipped++;
      onResult?.(key, rec, makeMeta(row, "skipped"));
      continue;
    }

    const estCost = estimateRowCostUsd(row);
    if (estCost > maxRowCostUsd) {
      index++;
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
      onResult?.(key, rec, makeMeta(row, "skipped"));
      continue;
    }

    if (totalSpentUsd + estCost > maxSpendUsd) {
      index++;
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
      onResult?.(key, rec, makeMeta(row, "skipped"));
      break;
    }

    const target = await resolveTarget(row);
    let usedMaxTokens = BENCH_MAX_TOKENS;
    let res = await transport.probeChat(
      target,
      { prompt: BENCH_PROMPT, maxTokens: usedMaxTokens },
      { timeoutMs, streamCapMs, signal },
    );
    // A cancelled probe (the caller's signal) says nothing about the model: record nothing, stop the sweep.
    if (res.aborted) {
      stoppedEarly = "aborted";
      break;
    }
    let firstEmptyRes = null;
    let retryNote = "";
    let reasoningMandatory = !res.ok && REASONING_MANDATORY_RE.test(String(res.errorText ?? ""));
    // ONE smarter retry: a budget-starved reasoning model (empty at 96 tokens), a refusal naming a minimum budget,
    // or a "reasoning is mandatory" refusal gets a single follow-up probe with a real budget before it is labelled.
    const retryBudget = signal?.aborted ? null : retryBudgetFor(res, usedMaxTokens, retryMaxTokens);
    if (retryBudget) {
      if (res.ok) firstEmptyRes = res;
      usedMaxTokens = retryBudget;
      const retry = await transport.probeChat(
        target,
        { prompt: BENCH_PROMPT, maxTokens: usedMaxTokens },
        { timeoutMs, streamCapMs, signal },
      );
      if (retry.aborted) {
        stoppedEarly = "aborted";
        break;
      }
      if (!retry.ok && REASONING_MANDATORY_RE.test(String(retry.errorText ?? ""))) reasoningMandatory = true;
      // What the retry did, for the record's message when the FIRST result is kept.
      if (retry.timeout) retryNote = `retry at ${usedMaxTokens} tokens timed out (${retry.errorText || "timeout"})`;
      else if (!retry.ok) retryNote = `retry at ${usedMaxTokens} tokens failed: ${extractErrorMessage(retry.errorText) || `HTTP ${retry.httpStatus ?? "network error"}`}`;
      else if (!hasAnyOutput(retry)) retryNote = `retry at ${usedMaxTokens} tokens also returned nothing`;
      // Keep the retry unless it is a worse kind of non-answer than the first (a failure, or no output at all, after a
      // first probe that at least reasoned).
      const retryWorse = firstEmptyRes && (!retry.ok || (!hasAnyOutput(retry) && hasAnyOutput(firstEmptyRes)));
      res = retryWorse ? firstEmptyRes : retry;
      if (res === firstEmptyRes) usedMaxTokens = BENCH_MAX_TOKENS;
      if (firstEmptyRes && hasAnyOutput(firstEmptyRes)) firstEmptyRes = null; // the first probe was not empty
    }

    const atDate = now();
    const at = atDate.toISOString();
    let status;
    let preview = "";
    let message = "";
    let thinkingOnly = false;
    let isSoftNotice = false;

    const secs = (ms) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
    // A slow but WORKING model: the answer was still streaming at the cap; what it had said is kept.
    const slowNote = res.ok && res.truncated
      ? `slow: answer still streaming at ${secs(res.streamCapMs ?? streamCapMs)} (first token at ${secs(res.ttftMs ?? res.firstByteMs ?? 0)}); partial answer kept`
      : "";
    if (res.ok) {
      if (res.text && res.text.trim()) {
        const notice = detectHttp200Notice(res.text);
        if (notice) {
          status = notice.status;
          preview = notice.message;
          message = notice.message;
          isSoftNotice = true;
        } else {
          status = "ok";
          preview = res.text;
          message = slowNote;
        }
      } else if (res.reasoningText && res.reasoningText.trim()) {
        const notice = detectHttp200Notice(res.reasoningText);
        if (notice) {
          status = notice.status;
          preview = notice.message;
          message = notice.message;
          isSoftNotice = true;
        } else {
          status = "ok";
          preview = res.reasoningText;
          thinkingOnly = true;
          message = slowNote;
        }
      } else {
        let why = firstEmptyRes && res !== firstEmptyRes
          ? `${emptyReason(res, usedMaxTokens)}; also empty at ${BENCH_MAX_TOKENS} tokens`
          : emptyReason(res, usedMaxTokens);
        if (res === firstEmptyRes && retryNote) why += `; ${retryNote}`;
        status = refineStatusForModel("empty", why, row.model, { listedChat: row.capabilities?.listedChat ?? null });
        message = status === "nontext"
          ? `not a chat model on this endpoint (realtime/speech/non-chat model id): ${why}`
          : why;
        preview = message;
      }
    } else if (res.timeout) {
      status = "timeout";
      message = res.errorText || "request timed out";
      preview = message;
    } else {
      status = refineStatusForModel(classifyHttpFailure(res.httpStatus, res.errorText), res.errorText, row.model, {
        listedChat: row.capabilities?.listedChat ?? null,
      });
      const cleanErr = extractErrorMessage(res.errorText) || `HTTP ${res.httpStatus ?? "network error"}`;
      message = failureMessageFor(status, res.httpStatus, cleanErr) || cleanErr;
      preview = message;
    }
    // Where a timeout came from: the transport's own clock (first-byte / stream-cap) or the provider's gateway (504/522/524).
    const timeoutKind = status === "timeout"
      ? (res.timeout ? res.timeoutKind ?? null : GATEWAY_TIMEOUT_STATUSES.has(res.httpStatus) ? "gateway" : null)
      : null;
    // A MODEL overload (503/529 "high demand"/"overloaded") is recorded as `rate` but is about this one model: it does not
    // retry-and-escalate into the provider-wide rate backoff, which would skip the provider's other, healthy models.
    const modelOverload = status === "rate" && !res.ok && isOverloadStatus(res.httpStatus, res.errorText);

    if (status === "rate" && !modelOverload) {
      const hits = (providerRateHits.get(row.provider) ?? 0) + 1;
      providerRateHits.set(row.provider, hits);
      const requestedCooldownMs = extractRequestedCooldownMs(res);
      const backoffMs = parseRateBackoffMs(res, hits, maxRateBackoffMs);
      const prevPace = providerPaceMs.get(row.provider) ?? 0;
      const nextPace = Math.min(maxRateBackoffMs, prevPace ? prevPace * 2 : Math.max(1_500, Math.min(4_000, backoffMs)));
      providerPaceMs.set(row.provider, nextPace);

      const cooldownTooLong = requestedCooldownMs !== null && requestedCooldownMs > maxRateBackoffMs;
      const nextAt = atDate.getTime() + backoffMs;

      if (
        !cooldownTooLong &&
        rateRetries < maxRateRetries &&
        nextAt < deadlineMs &&
        !signal?.aborted
      ) {
        providerNextAllowedMs.set(row.provider, nextAt);
        queue.unshift({ row, rateRetries: rateRetries + 1 });
        continue;
      }

      // Quick slowdown/retry did not clear the rate limit (or provider demanded a long cooldown):
      // record this probed model as `rate` and skip the rest of this provider's models for this sweep.
      const consecutiveRates = (providerConsecutiveRates.get(row.provider) ?? 0) + 1;
      providerConsecutiveRates.set(row.provider, consecutiveRates);
      if (cooldownTooLong || rateRetries > 0 || consecutiveRates >= maxConsecutiveRateFailures) {
        providerSkipReason.set(row.provider, { reason: "provider-rate", paidOnly: false });
        providerNextAllowedMs.delete(row.provider);
      } else {
        providerNextAllowedMs.set(row.provider, atDate.getTime() + nextPace);
      }
    } else {
      providerConsecutiveRates.set(row.provider, 0);
      if (status === "ok" || status === "empty") {
        providerRateHits.set(row.provider, 0);
        const pace = providerPaceMs.get(row.provider) ?? 0;
        if (pace > 0) {
          // Keep slowed pacing briefly after recovery, then gradually relax back to 0.
          providerNextAllowedMs.set(row.provider, atDate.getTime() + pace);
          const relaxed = pace >= 1_500 ? Math.floor(pace / 2) : 0;
          if (relaxed > 0) providerPaceMs.set(row.provider, relaxed);
          else providerPaceMs.delete(row.provider);
        } else {
          providerNextAllowedMs.delete(row.provider);
        }
      }
    }

    if (status === "ok" || status === "empty") {
      providerHadSuccess.add(row.provider);
      if (!isLikelyFreeModel(row)) {
        providerConsecutiveAccountPay.set(row.provider, 0);
      }
    } else if (status !== "pay") {
      providerConsecutiveAccountPay.set(row.provider, 0);
    }

    const spent = res.ok && !isSoftNotice ? actualCostUsd(row, res.usage) : 0;
    totalSpentUsd += spent;

    // Smart provider-level auth short-circuit: HTTP 401 or explicit API-key auth failure with no prior ok.
    // Never short-circuit on HTTP 403 per-model/plan access errors or after a model on this provider succeeded.
    if (
      status === "auth" &&
      (res.httpStatus === 401 || isExplicitAuthFailure(res.errorText || message)) &&
      !providerHadSuccess.has(row.provider)
    ) {
      providerSkipReason.set(row.provider, { reason: "provider-auth", paidOnly: false });
    }

    // Smart provider-level pay short-circuit:
    // - If row.requiresBalance and no prior ok: skip all remaining models immediately (`provider-pay`).
    // - If account-wide empty balance (not a per-model premium tier paywall): after `providerPaySkipThreshold`
    //   consecutive hits, skip remaining non-free models (preserving any `:free` models on hybrid providers;
    //   if even a free model returns account-wide empty balance with no prior ok, skip all remaining models).
    if (status === "pay") {
      if (row.requiresBalance && !providerHadSuccess.has(row.provider)) {
        providerSkipReason.set(row.provider, { reason: "provider-pay", paidOnly: false });
      } else if (isAccountWidePayError(res.errorText || message)) {
        const payHits = (providerConsecutiveAccountPay.get(row.provider) ?? 0) + 1;
        providerConsecutiveAccountPay.set(row.provider, payHits);
        if (payHits >= providerPaySkipThreshold) {
          const skipAll = isLikelyFreeModel(row) && !providerHadSuccess.has(row.provider);
          const existingSkip = providerSkipReason.get(row.provider);
          if (!existingSkip || (existingSkip.paidOnly && skipAll)) {
            providerSkipReason.set(row.provider, { reason: "provider-pay", paidOnly: !skipAll });
          }
        }
      }
    }

    index++;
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
        ...(usedMaxTokens !== BENCH_MAX_TOKENS ? { maxTokens: usedMaxTokens } : {}),
        ...(res.finishReason ? { finishReason: res.finishReason } : {}),
        ...(Number.isFinite(res.usage?.reasoningTokens) ? { reasoningTokens: res.usage.reasoningTokens } : {}),
        ...(reasoningMandatory ? { reasoningMandatory: true } : {}),
        ...(Number.isFinite(res.firstByteMs) ? { firstByteMs: res.firstByteMs } : {}),
        ...(res.ok && res.truncated ? { truncated: true } : {}),
        ...(timeoutKind ? { timeoutKind } : {}),
      },
      { setAsPrimary },
    );
    probed++;
    onResult?.(key, rec, makeMeta(row, "probed"));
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
