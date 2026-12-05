// Projects canonical @uw/core inventory into Claude Code Router (`config.json`)
// with pre-apply backups, secret-safe diffs, `--dry-run`, and `--no-restart`.
import fs from "node:fs";
import path from "node:path";
import {
  writeJsonAtomic,
  readJsonOr,
  uwPaths,
  resolveUwHome,
  validateExtraFields,
} from "@uw/core";
import { resolveCcrPaths, ccrRpc } from "./client.mjs";

const CCR_WIRE_MAP = Object.freeze({
  "openai-completions": "openai_chat_completions",
  "openai-responses": "openai_responses",
  "anthropic-messages": "anthropic_messages",
  "google-generative-ai": "gemini_generate_content",
});

/**
 * Group canonical inventory models into CCR `Providers` entries.
 * Secret values are resolved via `resolveSecret(credentialTarget)` ONLY when
 * `includeSecrets` is true (never included in dry-run diffs or logs).
 */
export function buildCcrProviders({
  inventory,
  resolveSecret = () => null,
  includeSecrets = false,
} = {}) {
  const models = Array.isArray(inventory?.models) ? inventory.models : [];
  const byProvider = new Map();

  for (const m of models) {
    if (!m?.provider || !m?.model) continue;
    let entry = byProvider.get(m.provider);
    if (!entry) {
      validateExtraFields({
        provider: m.provider,
        extraHeaders: m.extraHeaders,
        extraBody: m.extraBody,
        maxTokensParam: m.maxTokensParam,
      });
      const secret = includeSecrets ? resolveSecret(m.credentialTarget) : null;
      entry = {
        name: m.provider,
        api_base_url: m.baseUrl,
        api_key: includeSecrets ? (secret ?? "") : "<REDACTED>",
        wire_protocol: CCR_WIRE_MAP[m.wire] ?? "openai_chat_completions",
        ...(m.extraHeaders ? { headers: { ...m.extraHeaders } } : {}),
        ...(m.extraBody ? { extra_body: { ...m.extraBody } } : {}),
        models: [],
      };
      byProvider.set(m.provider, entry);
    }
    if (!entry.models.includes(m.model)) {
      entry.models.push(m.model);
    }
  }

  return Array.from(byProvider.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Compute a secret-free structural diff between existing and next CCR Providers.
 */
export function diffCcrProviders(existingProviders = [], nextProviders = []) {
  const prevMap = new Map((existingProviders ?? []).map((p) => [p.name, p]));
  const nextMap = new Map((nextProviders ?? []).map((p) => [p.name, p]));

  const added = [];
  const removed = [];
  const updated = [];

  for (const [name, next] of nextMap) {
    const prev = prevMap.get(name);
    if (!prev) {
      added.push({ name, modelCount: next.models?.length ?? 0 });
    } else {
      const prevModels = JSON.stringify([...(prev.models ?? [])].sort());
      const nextModels = JSON.stringify([...(next.models ?? [])].sort());
      if (prev.api_base_url !== next.api_base_url || prevModels !== nextModels) {
        updated.push({
          name,
          prevModels: prev.models?.length ?? 0,
          nextModels: next.models?.length ?? 0,
        });
      }
    }
  }

  for (const [name] of prevMap) {
    if (!nextMap.has(name)) removed.push({ name });
  }

  return {
    added,
    removed,
    updated,
    hasChanges: added.length > 0 || removed.length > 0 || updated.length > 0,
  };
}

/**
 * Snapshot existing CCR config.json into `$UW_HOME/backups` before writing.
 */
export function backupCcrConfig(configFile, { uwHome = resolveUwHome(), now = () => new Date() } = {}) {
  if (!fs.existsSync(configFile)) return null;
  const stamp = now().toISOString().replace(/[:.]/g, "-");
  const backupFile = path.join(uwPaths(uwHome).backupsDir, `ccr-config-${stamp}.json`);
  fs.mkdirSync(path.dirname(backupFile), { recursive: true });
  fs.copyFileSync(configFile, backupFile);
  return backupFile;
}

/**
 * Apply canonical inventory to CCR's `config.json` with atomic write, backup,
 * `--dry-run`, and `--no-restart` safety.
 */
export async function applyCcrConfig({
  inventory,
  uwHome = resolveUwHome(),
  configFile = null,
  resolveSecret = () => null,
  dryRun = false,
  noRestart = true,
  rpcImpl = ccrRpc,
  env = process.env,
  now = () => new Date(),
} = {}) {
  const targetFile = path.resolve(configFile ?? resolveCcrPaths({ env }).configFile);
  const existingDoc = readJsonOr(targetFile, {});
  const existingProviders = Array.isArray(existingDoc?.Providers) ? existingDoc.Providers : [];

  const previewProviders = buildCcrProviders({ inventory, includeSecrets: false });
  const diff = diffCcrProviders(existingProviders, previewProviders);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      configFile: targetFile,
      backupFile: null,
      restarted: false,
      providerCount: previewProviders.length,
      diff,
    };
  }

  const backupFile = backupCcrConfig(targetFile, { uwHome, now });
  const realProviders = buildCcrProviders({ inventory, resolveSecret, includeSecrets: true });
  const nextDoc = {
    ...(existingDoc && typeof existingDoc === "object" ? existingDoc : {}),
    Providers: realProviders,
  };
  writeJsonAtomic(targetFile, nextDoc);

  let restarted = false;
  let restartError = null;
  if (!noRestart) {
    try {
      await rpcImpl("reloadConfig", {}, { env });
      restarted = true;
    } catch (err) {
      restartError = err?.message ?? String(err);
    }
  }

  return {
    ok: true,
    dryRun: false,
    configFile: targetFile,
    backupFile,
    restarted,
    restartError,
    providerCount: realProviders.length,
    diff,
  };
}
