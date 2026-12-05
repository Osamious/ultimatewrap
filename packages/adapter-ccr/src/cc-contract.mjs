// Claude Code contract & HUD statusline transform helpers.
// Isolated inside @uw/adapter-ccr; zero hardcoded user or machine paths.
import os from "node:os";
import path from "node:path";
import { admitId } from "@uw/core";

export const CC_CONTRACT = Object.freeze({
  product: "claude-code",
  fingerprint: "2.1.310",
  handoff: Object.freeze({ argvIndex: 2, acceptExit: 0, discardExit: 1 }),
  command: Object.freeze({ model: "/model " }),
  paths: Object.freeze({
    statusLineKey: "statusLine",
  }),
  subagent: Object.freeze({
    headers: Object.freeze({
      agentId: "x-claude-code-agent-id",
      sessionId: "x-claude-code-session-id",
      sessionIdAlt: "x-claude-session-id",
      requestClass: "x-claude-code-request-class",
      agentType: "x-claude-code-agent-type",
      beta: "anthropic-beta",
      contentLength: "content-length",
    }),
    billingPrefix: "x-anthropic-billing-header",
    beta1m: "context-1m-2025-08-07",
    toolNames: Object.freeze(["agent", "task"]),
    envKeys: Object.freeze({
      model: "ANTHROPIC_MODEL",
      opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
      sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
      haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      fable: "ANTHROPIC_DEFAULT_FABLE_MODEL",
      smallFast: "ANTHROPIC_SMALL_FAST_MODEL",
      subagentOverride: "CLAUDE_CODE_SUBAGENT_MODEL",
    }),
  }),
  statusline: Object.freeze({
    modelPath: "model.id",
    displayPath: "model.display_name",
    contextPath: "context_window.context_window_size",
    usageKeys: Object.freeze([
      "input_tokens",
      "cache_creation_input_tokens",
      "cache_read_input_tokens",
    ]),
  }),
});

/**
 * Resolve the Claude Code configuration directory (`$CLAUDE_CONFIG_DIR` or `~/.claude`).
 * When a custom `env` is supplied without `CLAUDE_CONFIG_DIR`, `HOME`, or `USERPROFILE`,
 * and `homedir` is not explicitly provided, returns `null` so isolated tests never bleed
 * into the host machine's `~/.claude`.
 */
export function resolveClaudeConfigDir({ env = process.env, homedir = null } = {}) {
  const explicit = env?.CLAUDE_CONFIG_DIR && String(env.CLAUDE_CONFIG_DIR).trim();
  if (explicit) return path.resolve(explicit);

  if (homedir) return path.join(path.resolve(homedir), ".claude");

  const envHome =
    (env?.USERPROFILE && String(env.USERPROFILE).trim()) ||
    (env?.HOME && String(env.HOME).trim()) ||
    null;
  if (envHome) return path.join(path.resolve(envHome), ".claude");

  if (env === process.env) {
    return path.join(os.homedir(), ".claude");
  }
  return null;
}

/**
 * Resolve Claude Code's `settings.json` path (or `null` in an isolated env with no home).
 */
export function resolveClaudeSettingsPath(opts = {}) {
  const dir = resolveClaudeConfigDir(opts);
  return dir ? path.join(dir, "settings.json") : null;
}

export function handoffTarget(argv) {
  const p = argv?.[CC_CONTRACT.handoff.argvIndex];
  return typeof p === "string" && p.length ? p : null;
}

export function modelCommand(provider, model) {
  const id = admitId(model);
  if (id === null) {
    throw new Error(`modelCommand: model id rejected: ${JSON.stringify(String(model))}`);
  }
  return `${CC_CONTRACT.command.model}${provider}/${id}`;
}

export function parseStatusline(text) {
  let p = null;
  try {
    p = JSON.parse(String(text));
  } catch {
    return null;
  }
  if (!p || typeof p !== "object") return null;
  if (!p.model || typeof p.model.id !== "string") return null;
  if (!p.context_window || typeof p.context_window !== "object") return null;
  return p;
}

export function usedTokens(payload) {
  const u = payload?.context_window?.current_usage;
  if (!u || typeof u !== "object") return null;
  let total = 0;
  for (const k of CC_CONTRACT.statusline.usageKeys) total += Number(u[k] ?? 0);
  return Number.isFinite(total) ? total : null;
}

const undecorate = (id) => String(id).replace(/\[[^\]]*\]$/, "");

/**
 * Correct a Claude Code statusline JSON payload's `context_window_size` (and
 * derived used/remaining percentages) from a `Map<target, contextTokens>`.
 * Returns the transformed JSON string, or `null` when unchanged/unparseable.
 */
export function transformStatusline(raw, contextIndex) {
  const p = parseStatusline(raw);
  if (!p || !contextIndex || typeof contextIndex.get !== "function") return null;
  const real = contextIndex.get(p.model.id) ?? contextIndex.get(undecorate(p.model.id));
  if (!Number.isFinite(real) || real === p.context_window.context_window_size) return null;

  const cw = { ...p.context_window, context_window_size: real };
  const used = usedTokens(p);
  if (used != null) {
    cw.used_percentage = Math.max(0, Math.min(100, Math.round((used / real) * 100)));
    cw.remaining_percentage = 100 - cw.used_percentage;
  }
  return JSON.stringify({ ...p, context_window: cw });
}

const PREFIX_RE = /^node\s+"([^"]*hud-shim\.mjs)"\s+--\s+/;

export function wrapStatuslineCommand(shimPath, existing) {
  return `node "${String(shimPath).replace(/\\/g, "/")}" -- ${existing}`;
}

export function unwrapStatuslineCommand(wrapped) {
  const m = PREFIX_RE.exec(String(wrapped ?? ""));
  return m ? String(wrapped).slice(m[0].length) : null;
}
