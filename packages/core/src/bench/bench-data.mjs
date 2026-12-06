import { writeJsonAtomic, readJsonOr } from "../util/atomic.mjs";

export const BENCH_SCHEMA = 2;
export const BENCH_PROMPT = "Say hello in 5 words.";
export const BENCH_MAX_TOKENS = 96;
export const PREVIEW_CHARS = 120;
export const MESSAGE_CHARS = 160;

export const STATUSES = Object.freeze([
  "ok",
  "empty",
  "auth",
  "pay",
  "rate",
  "gone",
  "nontext",
  "timeout",
  "error",
  "skip",
]);

export const TRANSIENT = new Set(["rate", "timeout", "error", "skip"]);

/**
 * Map a `skipReason` string to its underlying failure status column (`auth`, `pay`, `rate`, etc.)
 * so skipped models get a double label `(skip,<reason>)` and increment both `skip` and `<reason>`.
 */
export function skipReasonStatus(skipReason) {
  const w = String(skipReason ?? "").toLowerCase().trim();
  if (!w) return null;
  if (w === "provider-auth" || w === "auth") return "auth";
  if (
    w === "provider-pay" ||
    w === "provider-unfunded" ||
    w === "unfunded" ||
    w === "pay" ||
    w === "row-cost" ||
    w === "spend-cap"
  ) {
    return "pay";
  }
  if (w === "provider-rate" || w === "rate" || w === "rate-limit") return "rate";
  if (w === "provider-dead" || w === "provider-error" || w === "error") return "error";
  if (w === "provider-timeout" || w === "timeout") return "timeout";
  if (w === "provider-gone" || w === "gone") return "gone";
  if (w === "nontext" || w === "non-text") return "nontext";
  return null;
}

const stripSuffix = (id) => String(id).replace(/\[1m\]$/i, "");

export const benchKey = (provider, model) => `${provider}/${stripSuffix(model)}`;

// Classification patterns unified from battle-tested UW probe taxonomy & live 86-provider audit.

const INFORMATIVE_CODE_RE = /^[a-z][a-z0-9_.-]{2,48}$/i;
const GENERIC_ERROR_CODES = new Set([
  "error",
  "api_error",
  "invalid_request",
  "invalid_request_error",
  "bad_request",
  "server_error",
  "internal_server_error",
  "bad_response_status_code",
  "permission_error",
  "authentication_error",
  "billing_error",
]);

function extractJsonErrorParts(obj) {
  if (!obj || typeof obj !== "object") return { message: null, code: null };
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const parts = extractJsonErrorParts(item);
      if (parts.message || parts.code) return parts;
    }
    return { message: null, code: null };
  }
  const errObj = obj.error && typeof obj.error === "object" && !Array.isArray(obj.error) ? obj.error : null;
  const firstErr = Array.isArray(obj.errors) && obj.errors.length > 0 ? obj.errors[0] : null;
  const detailArr = Array.isArray(obj.detail) && obj.detail.length > 0 ? obj.detail[0] : null;

  let code =
    errObj?.code ??
    obj.code ??
    errObj?.type ??
    obj.type ??
    firstErr?.code ??
    null;
  if (code !== null && code !== undefined) {
    code = String(code).trim();
    if (!INFORMATIVE_CODE_RE.test(code) || GENERIC_ERROR_CODES.has(code.toLowerCase())) {
      const alt = errObj?.type ?? obj.type ?? null;
      code =
        alt && INFORMATIVE_CODE_RE.test(String(alt)) && !GENERIC_ERROR_CODES.has(String(alt).toLowerCase())
          ? String(alt).trim()
          : null;
    }
  } else {
    code = null;
  }

  let msg =
    errObj?.message ??
    firstErr?.message ??
    (typeof obj.message === "string" ? obj.message : null) ??
    (typeof obj.detail === "string" ? obj.detail : null) ??
    (typeof obj.error === "string" ? obj.error : null) ??
    (typeof detailArr?.msg === "string" ? detailArr.msg : null) ??
    null;

  if (Array.isArray(errObj?.message) && errObj.message.length > 0) {
    const first = errObj.message[0];
    msg = typeof first?.msg === "string" ? first.msg : JSON.stringify(first);
  } else if (msg && typeof msg !== "string") {
    msg = JSON.stringify(msg);
  }
  if (
    detailArr &&
    Array.isArray(detailArr.loc) &&
    detailArr.loc.includes("model") &&
    msg &&
    !/\bmodel\b/i.test(msg)
  ) {
    msg = `model: ${msg}`;
  }
  if (!msg && typeof errObj?.title === "string") msg = errObj.title;
  return { message: msg ? String(msg).replace(/\s+/g, " ").trim() : null, code };
}

function unescapeJsonFragment(s) {
  return String(s ?? "")
    .replace(/\\"/g, '"')
    .replace(/\\n/g, " ")
    .replace(/\\r/g, " ")
    .replace(/\\t/g, " ")
    .replace(/\\\\/g, "\\")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract a clean, human-readable provider error sentence from raw JSON, truncated JSON,
 * HTML error pages, or plain text. Prepends informative machine error codes (e.g.
 * `insufficient_user_quota`, `model_not_supported`) when absent from the message text.
 */
export function extractErrorMessage(rawText = "") {
  const raw = String(rawText ?? "").trim();
  if (!raw) return "";

  // HTML error pages (e.g. Cloudflare / CDN 429/5xx interstitials)
  if (/^<!doctype\s+html\b|^<html\b/i.test(raw)) {
    const title = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim();
    if (title) return title;
    const stripped = raw
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return stripped || "HTML error response";
  }

  // Try full JSON parse first (handles objects and Gemini-style arrays)
  const firstCh = raw[0];
  if (firstCh === "{" || firstCh === "[") {
    try {
      const parsed = JSON.parse(raw);
      const { message, code } = extractJsonErrorParts(parsed);
      if (message) {
        if (code && !message.toLowerCase().includes(code.toLowerCase())) {
          return `${code}: ${message}`;
        }
        return message;
      }
    } catch {
      // Truncated JSON (e.g. previously clipped at 160 chars) — salvage message & code safely
      const msgMatch =
        raw.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/) ??
        raw.match(/"detail"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/) ??
        raw.match(/"msg"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/) ??
        raw.match(/"error"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/);
      const codeMatch =
        raw.match(/"code"\s*:\s*"([a-zA-Z][a-zA-Z0-9_.-]{2,48})"/) ??
        raw.match(/"type"\s*:\s*"([a-zA-Z][a-zA-Z0-9_.-]{2,48})"/);
      const msg = msgMatch ? unescapeJsonFragment(msgMatch[1]) : "";
      const rawCode = codeMatch ? codeMatch[1] : null;
      const code =
        rawCode && !GENERIC_ERROR_CODES.has(rawCode.toLowerCase()) ? rawCode : null;
      if (msg) {
        if (code && !msg.toLowerCase().includes(code.toLowerCase())) {
          return `${code}: ${msg}`;
        }
        return msg;
      }
    }
  }

  return raw.replace(/\s+/g, " ").trim();
}

const NEAR = String.raw`(?:(?!\.\s)[\s\S]){0,120}?`;
const NOT_PARAM = String.raw`(?!\s+(?:param|parameter|argument|option|field|setting|value|config|configuration|type|format|version|size|architecture|output|input|response|request|content|schema|mode|behaviou?r|capabilit(?:y|ies))s?\b)`;

// Empty balance / credits / payment required (unambiguous account funding exhaustion).
const EMPTY_BALANCE_RE = new RegExp(
  [
    String.raw`insufficient[_ ]?(?:(?:account|user|available|wallet|credit)[_ ])?(?:credits?|balance|funds|quota)`,
    String.raw`credit[_ ]?insufficient[_ ]?balance`,
    String.raw`(?:credit )?limit is insufficient`,
    String.raw`\bno (?:available )?(?:platform )?credits?\b`,
    String.raw`\bno credits? remaining\b`,
    String.raw`\bout of credits?\b`,
    String.raw`\bcredits?\b.*\b(?:used up|exhaust\w*)\b`,
    String.raw`\bbalance is (?:too low|insufficient)\b`,
    String.raw`\b(?:requires?|needs?) (?:available )?(?:credits?|a? ?positive (?:[\w -]{0,24} )?balance|(?:team |account |wallet )?balance greater than)\b`,
    String.raw`\bwallet balance (?:is insufficient|can'?t cover)\b`,
    String.raw`\binsufficient [a-z]{2,4} wallet balance\b`,
    String.raw`\bpayment[_ ]method[_ ]required\b`,
    String.raw`\breject_no_credit\b`,
    String.raw`\bdoesn'?t have (?:any|enough) credits?\b`,
    String.raw`\btop[ -]?up your (?:balance|account|wallet)\b`,
    String.raw`\bmore than your balance\b`,
    String.raw`余额不足`,
    String.raw`无可用资源包`,
    String.raw`请充值`,
    String.raw`\bsaldo\b.*\bhabis\b`,
  ].join("|"),
  "i",
);

// Explicit plan / tier paywall (checked before 404/403).
const PLAN_STRICT_RE = new RegExp(
  [
    String.raw`\b(?:in|on|under|with|for) your (?:current |free )?(?:plan|subscription|tier)\b`,
    String.raw`\b(?:not available|unavailable) on (?:the )?(?:[\w -]{0,24} )?free (?:plan|tier)\b`,
    String.raw`\b(?:not part of|not included in) the free tier\b`,
    String.raw`\breserved for paid users\b`,
    String.raw`\b(?:only |currently )?available (?:on|to|for) (?:the )?(?:paid|pro|ultra|power|plus|team|enterprise|premium|accounts with (?:a |at least ))`,
    String.raw`\bpay-as-you-go credit\b`,
    String.raw`\brequires? (?:an? )?(?:active )?(?:paid|lite|premium|pro) (?:plan|subscription|tier)\b`,
    String.raw`\bno active plan\b`,
    String.raw`\broutes on an? [\w-]+ plan\b.*\bnone\b`,
  ].join("|"),
  "i",
);

// Broader payment / billing / plan indicators (for non-429 / non-5xx failures).
const PAY_RE = new RegExp(
  [
    EMPTY_BALANCE_RE.source,
    PLAN_STRICT_RE.source,
    String.raw`\btop[ -]?up\b`,
    String.raw`\brecharge\b`,
    String.raw`\bdeposit(?:ed)? (?:balance|required|needed|to unlock)\b`,
    String.raw`\bpurchase (?:pre-paid )?(?:credits?|those)\b`,
    String.raw`\badd credits?\b`,
    String.raw`\bupgrade (?:your|to) (?:a )?(?:paid |pro )?(?:plan|tier)\b`,
    String.raw`\bsubscribe to (?:a |pro|[\w-]+)\b`,
    String.raw`\bsubscription (?:is )?(?:required|needed)\b`,
    String.raw`\bmonthly spending limit\b`,
    String.raw`\b(?:billing|payment)[_ ]?(?:error|required|information)\b`,
    String.raw`\bcomplete your payment\b`,
    String.raw`\bpaid basis\b`,
    String.raw`\bfree quota (?:has been |is )?exhaust\w*\b`,
    String.raw`\btier[_ ]required\b`,
    String.raw`\blimit of the free model quota\b.*\bpaid model\b`,
    String.raw`\bfree usage limit reached\b.*\bsubscribe\b`,
  ].join("|"),
  "i",
);

// Explicit per-minute/second/burst rate-limit markers (must stay `rate` even if message suggests upgrading for higher RPM).
const RATE_STRICT_RE =
  /only try \d+ times|rate[_ -]?limit|too many requests|requests? per (?:minute|second|hour|day)|api calls?\s*\/\s*min|maximum \d+ requests in \d+ min|\b(?:rpm|tpm)\b|throttl|retry (?:in|after) \d+|firewall_burst|访问量过大|请您稍后再试/i;

const RATE_RE = new RegExp(
  `${RATE_STRICT_RE.source}|exceeded.*quota`,
  "i",
);

const TRANSIENT_MARK =
  /\b(?:retry|retrying|retries|try again|please retry later|temporar\w*|worker|pool|cache|shard|replica|queue|reload\w*|capacity|rotation|node|region|unavailable|no suitable clusters|draining|under maintenance|overloaded)\b/i;

const BYOK_OR_ACCOUNT_AUTH_RE =
  /requires your own (?:provider )?api key|insufficient (?:permissions?|privileges?|scopes?|access)|account does not have access to this model|\bmodel not authori[sz]ed\b|\bnot authori[sz]ed (?:to use|for) (?:this )?model\b|no longer available to new (?:users|customers)|not available (?:to|for) new (?:users|customers)|only available to existing (?:users|customers)/i;

// Explicit authentication / API-key failure messages (checked even when wrapped inside HTTP 500 or 400).
const AUTH_FAIL_RE = new RegExp(
  [
    String.raw`\bfailed to authenticate (?:the )?(?:api )?key\b`,
    String.raw`\b(?:invalid|incorrect|expired|revoked|missing|malformed) (?:api[ _-]?key|access[ _-]?token|bearer token|auth(?:entication)? (?:token|credentials?))\b`,
    String.raw`\bapi[ _-]?key (?:is )?(?:invalid|not valid|expired|revoked|missing|incorrect|unauthorized)\b`,
    String.raw`\b(?:authentication|auth) (?:failed|error|required)\b`,
    String.raw`\binvalid_api_key\b`,
    String.raw`\bauthentication_error\b`,
  ].join("|"),
  "i",
);

export function isExplicitAuthFailure(text = "") {
  const clean = extractErrorMessage(text);
  return AUTH_FAIL_RE.test(clean) && !TRANSIENT_MARK.test(clean);
}

export function isAccountWidePayError(text = "") {
  const clean = extractErrorMessage(text);
  return EMPTY_BALANCE_RE.test(clean) && !PLAN_STRICT_RE.test(clean);
}

// Non-chat / wrong-endpoint / modality-mismatch errors -> dedicated `nontext` (`nt`) status.
// Truly removed/invalid non-text models (e.g. "does not exist", "model_not_found", HTTP 410) stay `gone`.
const NON_CHAT_RE = new RegExp(
  [
    String.raw`\bis an? (?:image|video|audio|speech|embedding|embeddings|rerank|moderation|transcription|tts|asr|decision|diffusion|realtime|real-time|text-to-speech|speech-to-text|text-to-image|text-to-video|image-to-video|music)(?: generation)? model\b`,
    String.raw`\b(?:embedding|rerank|transcription|audio|tts|speech|classification) requests? do(?:es)? not support streaming\b`,
    String.raw`\bresponse modalities \(text\) is not supported\b`,
    String.raw`\bnot supported (?:on|by|for|with) the (?:chat(?: completions?)?|text) (?:api|endpoints?)\b`,
    String.raw`\bis a jev group decision model\b`,
    String.raw`\bis not a chat model\b`,
    String.raw`\btext classification models? do not support streaming\b`,
    String.raw`\bdoes not (?:serve|support) (?:chat|the chat|\/v1\/chat\/completions|chat completions|chat endpoints?|this endpoint)\b`,
    String.raw`\bnot supported (?:on|by|for) (?:\/v1\/)?(?:chat(?:\/completions| api)?|generateContent)\b`,
    String.raw`\bnot (?:compatible with|allowed on|available on|accessible via) (?:this api|(?:the )?(?:post )?(?:\/v1\/)?chat(?:\/completions| completions)(?: endpoint)?)\b`,
    String.raw`\bcannot be (?:used|called) (?:with|on|for) (?:the )?(?:(?:\/v1\/)?chat(?:\/completions)?|text endpoint)\b`,
    String.raw`\b(?:supports|answers) (?:embeddings|native decisions|decision questions|audio|image|video|realtime|real-time)(?:[^.]{0,40}),?\s*not chat\b`,
    String.raw`\bmodel_not_supported_on_endpoint\b`,
    String.raw`\brequires \/v1\/(?:decisions|embeddings|images|audio|video|realtime|systemone)\b`,
    String.raw`\bonly supports (?:real-time bidirectional streaming|websocket|\/v1\/systemone)\b`,
    String.raw`\bonly available through the interactions api\b`,
    String.raw`\bonly allows access to the llm model\b`,
    String.raw`\bper-image pricing requires the images endpoint\b`,
    String.raw`\bnot allowed to sample from this model\b`,
    String.raw`\brequired properties at '\/(?:audio)?' are '(?:text|prompt|multipart|audio|query,contexts|text,target_language|model,fields|model,state,questions|body,contentType)[^']*'`,
    String.raw`\badditional or unevaluated properties '\/messages\b`,
    String.raw`\binvalid data for json payload - reason missing field [\`'"]text[\`'"]`,
    String.raw`\boneOf at '\/' not met, 0 matches: (?:required properties at '\/(?:audio)?' are|Type mismatch of '\/')`,
  ].join("|"),
  "i",
);

const GONE_CODE_RE =
  /\b(?:model_(?:not_found|not_exist|decommissioned|retired|deleted|not_supported)|invalid_model)\b/i;

const GONE_STRONG = new RegExp(
  [
    String.raw`\bno such model\b`,
    String.raw`\bmodel not exist\b`,
    String.raw`\bis not a valid model (?:id|name)\b`,
    String.raw`\bmodels\/[\w.:@-]+ is not found\b`,
    String.raw`\b(?:unsupported|unknown|invalid|deprecated|retired)\s+model\s*[:\`'"]?\s*[a-z0-9._:/-]*[\d.-][a-z0-9._:/-]*`,
    String.raw`\bmodel\s+[\`'"]?[a-z0-9._:/-]*[\d.-][a-z0-9._:/-]*[\`'"]?\s+(?:not found|does not exist|has been deprecated|is retired|is not supported|has reached its end of life)`,
    String.raw`\bmodels?\b${NOT_PARAM}${NEAR}\b(?:has been (?:decommissioned|discontinued|retired)|has reached its end of life)\b`,
    String.raw`\bmodels?\b${NOT_PARAM}${NEAR}\b(?:does not|doesn't|do not|don't) exist\b`,
  ].join("|"),
  "i",
);

const GONE_LOOSE = new RegExp(
  [
    String.raw`\bmodels?\b${NOT_PARAM}${NEAR}\bnot found\b`,
    String.raw`\bmodels?\b${NOT_PARAM}${NEAR}\bno longer (?:available|supported|exists?|served|offered)\b`,
    String.raw`\bmodels?\b${NOT_PARAM}${NEAR}\b(?:is|are|was|has been|have been) (?:now )?(?:deprecated|retired|discontinued|removed|sunset|decommissioned)\b`,
    String.raw`\b(?:not a valid|invalid) model\b${NOT_PARAM}`,
    String.raw`\bmodel(?: id| name)? (?:is )?(?:not valid|invalid)\b`,
    String.raw`\brequested model is not supported\b`,
    String.raw`\bmodel must be one of the following\b`,
    String.raw`\b(?:model:\s*)?input should be '[^']+',\s*'[^']+'`,
  ].join("|"),
  "i",
);

// Model-field enum validation error (e.g. FastAPI/Pydantic 422 `loc: ["body", "model"]`)
const MODEL_ENUM_422_RE = /"loc"\s*:\s*\[\s*"body"\s*,\s*"model"\s*\].*"type"\s*:\s*"(?:enum|value_error)"|"type"\s*:\s*"(?:enum|value_error)".*"loc"\s*:\s*\[\s*"body"\s*,\s*"model"\s*\]/i;

function saysGone(httpStatus, msg, raw) {
  if (GONE_CODE_RE.test(raw) || GONE_CODE_RE.test(msg)) return true;
  if (httpStatus >= 500 && TRANSIENT_MARK.test(msg)) return false;
  if (GONE_STRONG.test(msg)) return true;
  if (httpStatus >= 500) return false;
  return GONE_LOOSE.test(msg) || MODEL_ENUM_422_RE.test(raw);
}

// The provider's own GATEWAY gave up waiting on the model (504 Gateway Timeout; Cloudflare 522 "Connection timed out",
// 524 "A timeout occurred"): a timeout on the provider's side -> `timeout`, as shared/observe.mjs TIMEOUT_STATUS reads live traffic.
export const GATEWAY_TIMEOUT_STATUSES = Object.freeze(new Set([504, 522, 524]));
// A model-capacity overload (Gemini 503 "currently experiencing high demand", Anthropic 529 "overloaded", NVIDIA 503
// "Overloaded: router queue ..."): temporary, retry later -> `rate`. Bench-only: a bench reply answers a fixed prompt, so its
// wording is the provider's own (live traffic can echo the user's words; observe.mjs keeps 5xx text ambiguous on purpose).
const OVERLOAD_RE = /\b(?:high demand|overloaded|over capacity|at capacity|capacity (?:exceeded|reached))\b/i;
export const isOverloadStatus = (httpStatus, text = "") =>
  (httpStatus === 503 || httpStatus === 529) && OVERLOAD_RE.test(String(text));

/**
 * The record message for a classified failure: names a provider-gateway timeout and a model overload outright (a 522 body is
 * often an HTML error page whose only readable part is `<![end…`), otherwise the clean provider message as-is.
 */
export function failureMessageFor(status, httpStatus, cleanErr = "") {
  const text = String(cleanErr ?? "").trim();
  const junk = !text || /^</.test(text) || /^HTTP \d+$/.test(text);
  if (status === "timeout" && GATEWAY_TIMEOUT_STATUSES.has(httpStatus)) {
    return `provider gateway timed out (HTTP ${httpStatus})${junk ? "" : `: ${text}`}`;
  }
  if (status === "rate" && isOverloadStatus(httpStatus, text)) return `model overloaded (HTTP ${httpStatus}): ${text}`;
  return text;
}

export function classifyHttpFailure(httpStatus, errorText = "") {
  const raw = String(errorText ?? "");
  const msg = extractErrorMessage(raw);
  const combined = msg && msg !== raw ? `${msg}\n${raw}` : raw;

  if (httpStatus === 401) return "auth";
  if (httpStatus === 402) return "pay";
  if (httpStatus === 410) return "gone";

  // Unambiguous empty-balance / credits exhaustion beats 403/404/429/400 (e.g. nscale 429, nousresearch 404, tokenrouter 403, bigmodel 429).
  if (httpStatus < 500 && EMPTY_BALANCE_RE.test(combined)) return "pay";

  if (httpStatus === 429) {
    if (RATE_STRICT_RE.test(combined)) return "rate";
    if (PAY_RE.test(combined)) return "pay";
    return "rate";
  }

  if (httpStatus === 403) {
    if (PAY_RE.test(combined)) return "pay";
    if (NON_CHAT_RE.test(combined)) return "nontext";
    if (TRANSIENT_MARK.test(msg) && /upstream_forbidden|retry later|请稍后重试/i.test(combined)) {
      return "error";
    }
    return "auth";
  }

  // Plan/tier paywall beats 404 (e.g. "Model X not found in your plan").
  if (httpStatus < 500 && PLAN_STRICT_RE.test(combined)) return "pay";

  if (httpStatus === 404) {
    if (NON_CHAT_RE.test(combined)) return "nontext";
    return "gone";
  }

  if (httpStatus >= 500) {
    // An aggregator wrapping the upstream's own non-chat refusal (`All upstream providers failed: HTTP 400: ...is a text-to-speech model`).
    if (NON_CHAT_RE.test(combined)) return "nontext";
    if (GATEWAY_TIMEOUT_STATUSES.has(httpStatus)) return "timeout";
    if (isOverloadStatus(httpStatus, combined)) return "rate";
    if (TRANSIENT_MARK.test(msg)) return "error";
    if (AUTH_FAIL_RE.test(msg)) return "auth";
    if (EMPTY_BALANCE_RE.test(msg)) return "pay";
    if (GONE_STRONG.test(msg) || GONE_CODE_RE.test(raw)) return "gone";
    return "error";
  }

  if (httpStatus >= 400) {
    if (RATE_STRICT_RE.test(combined)) return "rate";
    if (PAY_RE.test(combined)) return "pay";
    if (AUTH_FAIL_RE.test(msg) || BYOK_OR_ACCOUNT_AUTH_RE.test(msg)) return "auth";
    if (NON_CHAT_RE.test(combined)) return "nontext";
    if (saysGone(httpStatus, msg, raw)) return "gone";
    if (RATE_RE.test(combined)) return "rate";
    return "error";
  }

  // Unknown / null HTTP status (e.g. mid-stream SSE error or network error)
  if (EMPTY_BALANCE_RE.test(combined) || PLAN_STRICT_RE.test(combined)) return "pay";
  if (RATE_STRICT_RE.test(combined)) return "rate";
  if (AUTH_FAIL_RE.test(msg) || BYOK_OR_ACCOUNT_AUTH_RE.test(msg)) return "auth";
  if (NON_CHAT_RE.test(combined)) return "nontext";
  if (GONE_STRONG.test(msg) || GONE_CODE_RE.test(raw)) return "gone";
  return "error";
}

// HTTP 200 soft-notice detector: catches providers (like Pollinations) that return HTTP 200 SSE
// with a billing/paywall/rate/auth notice as the assistant text instead of an HTTP error.
const NOTICE_200_PAY_RE = new RegExp(
  [
    String.raw`this request needs about \$[\d.]+\s+available.*more than your balance`,
    String.raw`\bmore than your balance\b.*(?:quest|top[ -]?up|credits?|billing|https?:\/\/)`,
    String.raw`\b(?:needs?|requires?) a positive (?:[\w -]{0,24} )?balance\b`,
    String.raw`\bcomplete a quest\b.*https?:\/\/`,
    String.raw`\binsufficient (?:account |user |wallet )?(?:credits?|balance|funds)\b`,
    String.raw`\byour (?:account )?balance is (?:too low|empty|0)\b`,
    String.raw`\bout of credits?\b`,
    String.raw`\bdoesn'?t have (?:any|enough) credits?\b`,
    String.raw`\badd credits? to continue\b`,
    String.raw`\btop[ -]?up your (?:balance|account|wallet)\b`,
    String.raw`\bpurchase credits? to continue\b`,
    String.raw`\bupgrade your plan to continue\b`,
  ].join("|"),
  "i",
);

const NOTICE_200_RATE_RE =
  /^(?:error[:\s-]+)?(?:rate limit exceeded|too many requests|quota exceeded)\b/i;

const NOTICE_200_AUTH_RE =
  /^(?:error[:\s-]+)?(?:invalid api key|unauthorized|authentication failed|access denied)\b/i;

/**
 * Inspect an HTTP 200 assistant reply to detect soft provider notices (paywall, rate limit, auth).
 * Returns `{ status, message }` if it is a notice rather than a genuine model answer, else `null`.
 */
export function detectHttp200Notice(text = "") {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return null;
  if (NOTICE_200_PAY_RE.test(clean)) return { status: "pay", message: clean };
  if (NOTICE_200_RATE_RE.test(clean)) return { status: "rate", message: clean };
  if (NOTICE_200_AUTH_RE.test(clean)) return { status: "auth", message: clean };
  return null;
}

/**
 * Re-classify all records in a bench store in-place using the current unified classifier,
 * HTTP-200 notice detector, and clean error-message extractor.
 * Returns `{ total, reclassified, previewsFilled, changes }`.
 * `listedChatOf(provider, model)` (optional): the provider listing's chat declaration
 * (`true`/`false`/`null`, inventory `capabilities.listedChat`), fed to `refineStatusForModel`.
 */
export function reclassifyBenchStore(store, { listedChatOf = null } = {}) {
  let total = 0;
  let reclassified = 0;
  let previewsFilled = 0;
  const changes = {};

  for (const [recKey, entry] of Object.entries(store?.records ?? {})) {
    if (!entry?.byTransport || typeof entry.byTransport !== "object") continue;
    const modelId = recKey.includes("/") ? recKey.slice(recKey.indexOf("/") + 1) : recKey;
    const providerId = recKey.includes("/") ? recKey.slice(0, recKey.indexOf("/")) : "";
    const listedChat = typeof listedChatOf === "function" ? (listedChatOf(providerId, modelId) ?? null) : null;
    for (const [tName, rec] of Object.entries(entry.byTransport)) {
      if (!rec || typeof rec !== "object") continue;
      total += 1;
      const oldStatus = rec.status;
      let newStatus = oldStatus;
      let newPreview = rec.preview ?? "";
      let newMessage = rec.message ?? "";
      let newTimeoutKind = null;

      if (oldStatus === "skip") {
        // Output messages must only come from real calls; skipped rows stay empty.
        newPreview = "";
        newMessage = "";
      } else if (oldStatus === "empty") {
        // Before the HTTP-200 branch: an `empty` IS an HTTP 200, but its text is our own explanation, not a notice.
        newStatus = refineStatusForModel("empty", rec.message || rec.preview || "", modelId, { listedChat });
      } else if (oldStatus === "ok" || rec.httpStatus === 200) {
        const notice = detectHttp200Notice(rec.preview || rec.message);
        if (notice) {
          newStatus = notice.status;
          newMessage = notice.message;
          newPreview = notice.message;
        }
      } else if (oldStatus !== "timeout") {
        const sourceText = rec.message || rec.preview || "";
        if (sourceText) {
          const inferredHttp =
            rec.httpStatus ??
            Number(
              sourceText.match(/\[upstream_response\|(\d{3})\]/)?.[1] ??
                sourceText.match(/^HTTP (\d{3})\b/)?.[1] ??
                NaN,
            );
          if (Number.isFinite(inferredHttp) && inferredHttp >= 100) {
            newStatus = classifyHttpFailure(inferredHttp, sourceText);
          } else {
            const candidate = classifyHttpFailure(0, sourceText);
            if (candidate !== "error") newStatus = candidate;
          }
          newStatus = refineStatusForModel(newStatus, sourceText, modelId, { listedChat });
          const extracted = extractErrorMessage(sourceText);
          if (extracted && !newPreview) {
            newPreview = extracted;
            previewsFilled += 1;
          }
          if (extracted && newMessage && (newMessage.startsWith("{") || newMessage.startsWith("[") || newMessage.startsWith("<!"))) {
            newMessage = extracted;
          }
          // A gateway timeout / model overload says so in its message (and a gateway timeout records its kind).
          if (newStatus !== oldStatus && (newStatus === "timeout" || newStatus === "rate") && Number.isFinite(inferredHttp)) {
            const named = failureMessageFor(newStatus, inferredHttp, extracted || newMessage);
            if (named) { newMessage = named; newPreview = named; }
            if (newStatus === "timeout" && GATEWAY_TIMEOUT_STATUSES.has(inferredHttp)) newTimeoutKind = "gateway";
          }
        }
      }

      if (newStatus !== oldStatus) {
        reclassified += 1;
        const pair = `${oldStatus}->${newStatus}`;
        changes[pair] = (changes[pair] || 0) + 1;
      }

      entry.byTransport[tName] = cleanBenchRecord({
        ...rec,
        status: newStatus,
        preview: newPreview,
        message: newMessage,
        ...(newTimeoutKind ? { timeoutKind: newTimeoutKind } : {}),
        ...(newStatus !== "ok" && oldStatus === "ok" ? { costUsd: 0 } : {}),
      });
    }
  }

  return { total, reclassified, previewsFilled, changes };
}

function clipText(text, maxChars) {
  const cleaned = String(text ?? "")
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/g, "[REDACTED]")
    .trim();
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
}

export function cleanBenchRecord(raw) {
  if (!raw || typeof raw !== "object" || !STATUSES.includes(raw.status)) return null;
  const num = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
  const isSkip = raw.status === "skip";
  return {
    status: raw.status,
    transport: typeof raw.transport === "string" && raw.transport ? raw.transport : "direct",
    at: typeof raw.at === "string" ? raw.at : null,
    httpStatus: num(raw.httpStatus),
    ttftMs: num(raw.ttftMs),
    durationMs: num(raw.durationMs),
    inputTokens: num(raw.inputTokens),
    outputTokens: num(raw.outputTokens),
    costUsd: num(raw.costUsd),
    preview: isSkip ? "" : clipText(raw.preview ?? "", PREVIEW_CHARS),
    message: isSkip ? "" : clipText(raw.message ?? "", MESSAGE_CHARS),
    thinkingOnly: Boolean(raw.thinkingOnly),
    skipReason: typeof raw.skipReason === "string" ? raw.skipReason : null,
    // Present only when known, so older records keep their exact shape.
    ...(Number.isInteger(raw.maxTokens) && raw.maxTokens > 0 ? { maxTokens: raw.maxTokens } : {}),
    ...(typeof raw.finishReason === "string" && raw.finishReason ? { finishReason: raw.finishReason.slice(0, 40) } : {}),
    ...(Number.isFinite(raw.reasoningTokens) && raw.reasoningTokens >= 0 ? { reasoningTokens: raw.reasoningTokens } : {}),
    ...(raw.reasoningMandatory === true ? { reasoningMandatory: true } : {}),
    // Timing evidence (2026-12-06): when the first body byte arrived, and whether a slow answer was cut at the stream cap.
    ...(Number.isFinite(raw.firstByteMs) && raw.firstByteMs >= 0 ? { firstByteMs: raw.firstByteMs } : {}),
    ...(raw.truncated === true ? { truncated: true } : {}),
    ...(raw.timeoutKind === "first-byte" || raw.timeoutKind === "stream-cap" || raw.timeoutKind === "gateway" ? { timeoutKind: raw.timeoutKind } : {}),
  };
}

// The provider refused to run the model WITHOUT reasoning (OpenRouter: "Reasoning is mandatory for this endpoint and
// cannot be disabled."). Not a model failure: a request-shape fact about the model.
export const REASONING_MANDATORY_RE =
  /\breasoning is mandatory\b|\b(?:reasoning|thinking) (?:cannot|can't|can not) be (?:disabled|turned off)\b|\b(?:reasoning|thinking) (?:is )?required (?:for|by) this (?:model|endpoint)\b|\bdoes not support disabling (?:reasoning|thinking)\b/i;

// The provider demands a larger output budget than the probe sent ("max_tokens must be at least 1024").
const MIN_BUDGET_RE =
  /\b(?:max_tokens|max_output_tokens|max_completion_tokens|maxOutputTokens|budget_tokens)\b[^.]{0,60}?\b(?:at least|>=|minimum(?: of| is)?|greater than(?: or equal to)?|no less than)\s*(\d{2,6})\b/i;

/** The minimum output budget a refusal demands, or null. */
export function minBudgetFromError(text = "") {
  const m = MIN_BUDGET_RE.exec(String(text));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// The chat endpoint answered with its own whitelist of chat models (FastAPI/Pydantic enum: "Model must be one of the
// following: ...", "Input should be 'a', 'b'"). The refusal never names the model it refused.
const CHAT_ENUM_REFUSAL_RE = /\bmodel must be one of the following\b|\binput should be '[^']+',\s*'|"loc"\s*:\s*\[\s*"body"\s*,\s*"model"\s*\]/i;
// A model id that names a non-chat product (decision, embedding, rerank, speech, image, video models).
const NONCHAT_ID_RE = /(?:^|[\/._:-])(?:decide|decision|decisions|embed|embedding|embeddings|rerank|reranker|whisper|tts|transcribe|transcription|moderation|image|imagen|veo|sora)(?:$|[\/._:-]|\d)/i;
// Realtime (websocket-only) and speech-input products, used only to explain an EMPTY HTTP chat reply.
const REALTIME_ID_RE = /(?:^|[\/._:-])(?:realtime|asr|livetranslate)(?:$|[\/._:-]|\d)/i;

/**
 * Status refinement that needs the MODEL ID, which the provider's sentence lacks: a `gone` that is really the chat
 * endpoint's whitelist refusing a model whose own name says it is a non-chat product (Inception `mercury-decide`:
 * listed by `/models`, refused by `/chat/completions` with "Model must be one of the following: mercury, mercury-2, ...")
 * is `nontext` -- the model exists, it just is not a chat model.
 *
 * `listedChat === false`: the provider's OWN `/models` listing declares the model non-chat (Mistral
 * `capabilities.completion_chat: false` on its embed/OCR/moderation/voxtral transcribe+tts+realtime models).
 * Its chat refusal ("invalid_model: Invalid model: mistral-ocr-latest") reads like `gone`, but the model is
 * listed and alive -- just not a chat model -- so a `gone`/`error` refusal becomes `nontext`. Account-state
 * outcomes (auth/pay/rate/timeout) are never rewritten. Anything else is returned unchanged.
 */
export function refineStatusForModel(status, errorText = "", modelId = "", { listedChat = null } = {}) {
  if (listedChat === false && (status === "gone" || status === "error" || status === "empty")) return "nontext";
  // An HTTP-200 reply with NO output from a model whose own id names a realtime/speech/non-chat product (Alibaba
  // `*-realtime` are websocket-only; `*-asr-*`/`*-transcribe`/`*-livetranslate-*` need audio in): the HTTP chat
  // endpoint is the wrong door for it -- `nontext`, not a model that answered with nothing.
  if (status === "empty" && (NONCHAT_ID_RE.test(String(modelId)) || REALTIME_ID_RE.test(String(modelId)))) return "nontext";
  if (status === "gone" && CHAT_ENUM_REFUSAL_RE.test(String(errorText)) && NONCHAT_ID_RE.test(String(modelId))) return "nontext";
  return status;
}

/** Whether a finish/stop reason means the output budget ran out. */
export function isBudgetStop(reason) {
  return /^(?:length|max_tokens|max_output_tokens|MAX_TOKENS|incomplete)$/i.test(String(reason ?? ""));
}

export function emptyBenchStore() {
  return {
    schemaVersion: BENCH_SCHEMA,
    updatedAt: null,
    records: {},
  };
}

export function loadBenchStore(filePath) {
  const doc = readJsonOr(filePath, null);
  if (!doc || typeof doc !== "object" || !doc.records || typeof doc.records !== "object") {
    return emptyBenchStore();
  }
  const cleanRecords = {};
  for (const [k, entry] of Object.entries(doc.records)) {
    if (!entry || typeof entry !== "object") continue;
    const byTransport = {};
    if (entry.byTransport && typeof entry.byTransport === "object") {
      for (const [tName, rec] of Object.entries(entry.byTransport)) {
        const c = cleanBenchRecord({ ...rec, transport: rec?.transport ?? tName });
        if (c) byTransport[tName] = c;
      }
    } else {
      const single = cleanBenchRecord(entry);
      if (single) byTransport[single.transport] = single;
    }
    if (Object.keys(byTransport).length === 0) continue;
    const primaryTransport =
      typeof entry.primaryTransport === "string" && byTransport[entry.primaryTransport]
        ? entry.primaryTransport
        : Object.keys(byTransport)[0];
    cleanRecords[k] = {
      primaryTransport,
      byTransport,
    };
  }
  return {
    schemaVersion: BENCH_SCHEMA,
    updatedAt: typeof doc.updatedAt === "string" ? doc.updatedAt : null,
    records: cleanRecords,
  };
}

export function setBenchRecord(store, key, record, { setAsPrimary = true } = {}) {
  const clean = cleanBenchRecord(record);
  if (!clean) throw new Error(`Invalid bench record for ${key}`);
  const existing = store.records[key] ?? { primaryTransport: clean.transport, byTransport: {} };
  existing.byTransport[clean.transport] = clean;
  if (setAsPrimary || !existing.primaryTransport || !existing.byTransport[existing.primaryTransport]) {
    existing.primaryTransport = clean.transport;
  }
  store.records[key] = existing;
  store.updatedAt = clean.at ?? new Date().toISOString();
  return clean;
}

export function getBenchRecord(store, key, transport = null) {
  const entry = store?.records?.[key];
  if (!entry) return null;
  if (transport) return entry.byTransport?.[transport] ?? null;
  return entry.byTransport?.[entry.primaryTransport] ?? null;
}

export function saveBenchStore(store, filePath) {
  writeJsonAtomic(filePath, {
    schemaVersion: BENCH_SCHEMA,
    updatedAt: store.updatedAt ?? new Date().toISOString(),
    records: store.records ?? {},
  });
}

export function isFreshForTtl(record, { ttlDays = 6, nowMs = Date.now() } = {}) {
  if (!record || !record.at) return false;
  if (TRANSIENT.has(record.status)) return false;
  const ts = Date.parse(record.at);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts < ttlDays * 86_400_000;
}
