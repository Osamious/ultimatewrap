// Claude Code + CCR adapter diagnostics (`uw doctor` / `uwdoctor`).
// Re-derives environment facts rather than asserting static assumptions,
// naming concrete evidence and remediation on every warning or failure.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { resolveUwHome, uwPaths, readJsonOr, writeJsonAtomic } from "@uw/core";
import {
  CCR_CONTRACT,
  resolveCcrPaths,
  resolveCcrInstallDir,
  resolveCcrBundlePaths,
  readCcrInstalledVersion,
  readCcrGatewayLibVersion,
  readCcrService,
  checkCcrHealth,
  probeCcrRpcSurface,
} from "./client.mjs";
import {
  CC_CONTRACT,
  resolveClaudeSettingsPath,
  transformStatusline,
} from "./cc-contract.mjs";
import {
  PATCHES,
  MARKERS,
  GATEWAY_ANCHOR,
  GATEWAY_TIMEOUT_MIN_MS,
  classify,
  describe,
  applicability,
} from "./ccr-patches.mjs";
import { defaultWatchStateFile, loadWatcherState } from "./health-watch.mjs";

export const MAX_HANDOFF_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const GATEWAY_DISCOVERY_CACHE_WARN_BYTES = 200_000;

const VERDICT_RANK = Object.freeze({ green: 0, amber: 1, red: 2 });

export function verdictToSeverity(verdict) {
  if (verdict === "red") return "error";
  if (verdict === "amber") return "warn";
  return "info";
}

export function worstVerdict(checks) {
  return (checks ?? []).reduce((worst, c) => {
    const v = c.verdict ?? (c.ok ? "green" : c.severity === "error" ? "red" : "amber");
    return VERDICT_RANK[v] > VERDICT_RANK[worst] ? v : worst;
  }, "green");
}

function makeCheck(id, verdict, summary, remediation = null, okOverride = null) {
  const ok = okOverride !== null ? okOverride : verdict === "green";
  return {
    id,
    ok,
    severity: verdictToSeverity(verdict),
    verdict,
    summary,
    remediation,
  };
}

const normPath = (p) => String(p ?? "").replace(/\\/g, "/").toLowerCase();

export function defaultCapabilitiesFile(uwHome = resolveUwHome()) {
  return path.join(uwPaths(uwHome).stateDir, "capabilities.json");
}

export function defaultHandoffFile(uwHome = resolveUwHome()) {
  return path.join(uwPaths(uwHome).stateDir, "handoff.json");
}

export function defaultHudInstallFile(uwHome = resolveUwHome()) {
  return path.join(uwPaths(uwHome).stateDir, "hud-install.json");
}

export function defaultDispatcherFile(uwHome = resolveUwHome()) {
  return path.join(uwPaths(uwHome).root, "menu", "uwpick.cmd");
}

/**
 * Verify `EDITOR` / `UW_REAL_EDITOR` wiring for the Claude Code `ctrl+g` picker.
 */
export function checkEditorWiring({ env = {}, dispatcherPath, fsExists = fs.existsSync } = {}) {
  const editor = env?.EDITOR ?? "";
  const real = env?.UW_REAL_EDITOR ?? "";
  if (normPath(editor) !== normPath(dispatcherPath)) {
    return makeCheck(
      "ccr.editor-wiring",
      "red",
      `EDITOR is "${editor || "(unset)"}" but must be "${dispatcherPath}" for ctrl+g to reach the picker`,
      `Point EDITOR at "${dispatcherPath}" and preserve your previous editor in UW_REAL_EDITOR.`,
    );
  }
  if (!real || !fsExists(real)) {
    return makeCheck(
      "ccr.editor-wiring",
      "red",
      `UW_REAL_EDITOR is "${real || "(unset)"}" — without a valid path, editor passthrough falls back to the OS default`,
      "Set UW_REAL_EDITOR to an existing editor executable.",
    );
  }
  return makeCheck(
    "ccr.editor-wiring",
    "green",
    `EDITOR -> ${dispatcherPath}, UW_REAL_EDITOR -> ${real}`,
  );
}

/**
 * Verify `handoff.json` evidence for Claude Code's `ctrl+g` temp-file handoff protocol.
 */
export function checkHandoffContract(
  lines = [],
  { now = Date.now(), claudeRunSince = null } = {},
) {
  const rows = (Array.isArray(lines) ? lines : [])
    .map((l) => {
      if (l && typeof l === "object") return l;
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  if (!rows.length) {
    return makeCheck(
      "ccr.handoff-contract",
      "amber",
      "Picker has never recorded a ctrl+g handoff invocation",
      "Type `m` in Claude Code chat input, press ctrl+g once, then re-run `uw doctor`.",
    );
  }

  const last = rows[rows.length - 1];
  const lastMs = Date.parse(last.at);
  const ageMs = Number.isFinite(lastMs) ? Math.max(0, now - lastMs) : Infinity;

  if (ageMs > MAX_HANDOFF_AGE_MS) {
    const days = Number.isFinite(ageMs) ? Math.round(ageMs / (24 * 60 * 60 * 1000)) : "?";
    const usedSince = Number.isFinite(claudeRunSince) && Number.isFinite(lastMs) && claudeRunSince > lastMs;
    return makeCheck(
      "ccr.handoff-contract",
      usedSince ? "red" : "amber",
      usedSince
        ? `Last recorded handoff is ${days} days old and Claude Code has been used since then — ctrl+g may no longer reach the picker`
        : `Last recorded handoff is ${days} days old — too old to serve as live contract evidence`,
      "Type `m` in Claude Code chat input, press ctrl+g once, then re-run `uw doctor`.",
    );
  }

  if (!last.argv2 || !last.existed) {
    return makeCheck(
      "ccr.handoff-contract",
      "red",
      `Last invocation at ${last.at}: argv[2] was ${JSON.stringify(last.argv2)} (existed=${Boolean(last.existed)}) — Claude Code did not pass a readable buffer file`,
      "Inspect Claude Code's external-editor handoff contract and update cc-contract.mjs.",
    );
  }

  if (!last.wrote) {
    return makeCheck(
      "ccr.handoff-contract",
      "amber",
      `Last invocation at ${last.at} exited without writing a selection (esc/ctrl+c) — file handoff contract held`,
      null,
      true,
    );
  }

  return makeCheck(
    "ccr.handoff-contract",
    "green",
    `Last invocation at ${last.at} wrote a selection into ${last.argv2}`,
  );
}

/**
 * Probe the installed Claude Code version/commit via `claude doctor`.
 */
export function readClaudeFingerprint({ execImpl = null, timeoutMs = 30_000 } = {}) {
  let out;
  try {
    out = execImpl
      ? execImpl("claude", ["doctor"])
      : execFileSync("claude", ["doctor"], { encoding: "utf8", timeout: timeoutMs });
  } catch {
    return { ran: false };
  }
  const text = String(out ?? "");
  const ccVersion = (text.match(/Running:\s*\S+\s*\(([^)]+)\)/) ?? [])[1] ?? null;
  const ccCommit = (text.match(/Commit:\s*(\S+)/) ?? [])[1] ?? null;
  return {
    ran: true,
    ccVersion,
    ccCommit,
    parseFailed: !ccVersion,
    raw: text.slice(0, 400),
    invalidSettings: /Invalid settings/i.test(text),
  };
}

/**
 * Compare current Claude Code version/commit against pinned `capabilities.json` fingerprint.
 */
export function checkClaudeFingerprint(current = {}, pinned = {}) {
  if (current.parseFailed) {
    return makeCheck(
      "ccr.cc-fingerprint",
      "red",
      "`claude doctor` ran but its output no longer matches the expected `Running: ... (version)` / `Commit: ...` shape",
      "Re-derive the version/commit parser in `readClaudeFingerprint` from current `claude doctor` output.",
    );
  }
  if (!current.ccVersion) {
    return makeCheck(
      "ccr.cc-fingerprint",
      "red",
      "`claude doctor` produced no version line — Claude Code is missing, not on PATH, or its output changed",
      "Verify `claude` is on PATH and run `claude doctor` directly.",
    );
  }
  if (!pinned?.ccVersion) {
    return makeCheck(
      "ccr.cc-fingerprint",
      "amber",
      `No pinned Claude Code fingerprint yet (observed ${current.ccVersion}${current.ccCommit ? ` / ${current.ccCommit}` : ""})`,
      "Confirm the picker/CCR handoff works, then run `uw doctor --accept-fingerprint` to pin it.",
      true,
    );
  }
  if (current.ccVersion !== pinned.ccVersion || current.ccCommit !== pinned.ccCommit) {
    return makeCheck(
      "ccr.cc-fingerprint",
      "amber",
      `Claude Code moved from ${pinned.ccVersion} (${pinned.ccCommit ?? "no commit"}) to ${current.ccVersion} (${current.ccCommit ?? "no commit"})`,
      "Confirm ctrl+g / CCR routing still works, then run `uw doctor --accept-fingerprint` to pin the new version.",
    );
  }
  return makeCheck(
    "ccr.cc-fingerprint",
    "green",
    `Claude Code ${current.ccVersion} (${current.ccCommit ?? "no commit"}) matches pinned fingerprint`,
  );
}

/**
 * Explicitly pin the observed Claude Code fingerprint into `$UW_HOME/state/capabilities.json`.
 */
export function pinClaudeFingerprint({
  uwHome = resolveUwHome(),
  current,
  now = () => new Date(),
  capabilitiesFile = null,
} = {}) {
  if (!current?.ccVersion) {
    return {
      ok: false,
      error: "Nothing to pin: Claude Code version could not be read from `claude doctor`.",
    };
  }
  const file = capabilitiesFile ?? defaultCapabilitiesFile(uwHome);
  const existing = readJsonOr(file, {});
  const payload = {
    ...(existing && typeof existing === "object" ? existing : {}),
    fingerprint: {
      ran: true,
      ccVersion: current.ccVersion,
      ccCommit: current.ccCommit ?? null,
    },
    at: now().toISOString(),
    acceptedBy: "uw doctor --accept-fingerprint",
  };
  writeJsonAtomic(file, payload);
  return {
    ok: true,
    file,
    ccVersion: current.ccVersion,
    ccCommit: current.ccCommit ?? null,
  };
}

/**
 * Compare observed Claude Code version and CCR `service.json` reachability against pinned contracts.
 */
export function checkContracts({ ccObserved, ccPinned = CC_CONTRACT.fingerprint, service }) {
  const bits = [];
  let verdict = "green";
  if (!ccObserved) {
    verdict = "amber";
    bits.push(`could not read running Claude Code version (cc-contract pins ${ccPinned})`);
  } else if (ccObserved !== ccPinned) {
    verdict = "amber";
    bits.push(`cc-contract pins ${ccPinned}, Claude Code reports ${ccObserved}`);
  } else {
    bits.push(`cc-contract ${ccPinned} matches`);
  }
  if (!service) {
    verdict = verdict === "green" ? "amber" : verdict;
    bits.push("CCR service.json not readable");
  } else {
    bits.push("CCR service.json reachable");
  }
  return makeCheck(
    "ccr.contracts",
    verdict,
    bits.join("; "),
    verdict === "green"
      ? null
      : "Re-verify Claude Code handoff/statusline shapes and CCR service.json, then update contract pins if needed.",
  );
}

const HUD_SAMPLE = JSON.stringify({
  version: CC_CONTRACT.fingerprint,
  model: { id: "uw/probe", display_name: "probe" },
  context_window: {
    context_window_size: 1,
    current_usage: { input_tokens: 1 },
    used_percentage: 50,
    remaining_percentage: 50,
  },
});

export function runHudRoundTrip() {
  try {
    const out = transformStatusline(HUD_SAMPLE, new Map([["uw/probe", 1000]]));
    if (!out) return { ok: false, why: "transformStatusline declined a payload it should have corrected" };
    const p = JSON.parse(out);
    if (p.context_window.context_window_size !== 1000) {
      return { ok: false, why: "context_window_size was not updated" };
    }
    if (p.model.display_name !== "probe") {
      return { ok: false, why: "unrelated fields were lost during transform" };
    }
    return { ok: true, why: "" };
  } catch (err) {
    return { ok: false, why: String(err?.message ?? err).slice(0, 80) };
  }
}

/**
 * Verify optional HUD statusline shim installation and sample payload round-trip.
 */
export function checkHudShim({ install = null, wrappedExists = false, roundTrip = null } = {}) {
  if (!install) {
    return makeCheck("ccr.hud-shim", "green", "HUD statusline shim not installed (optional)");
  }
  if (!wrappedExists) {
    return makeCheck(
      "ccr.hud-shim",
      "red",
      `Wrapped statusline command is missing: ${install.previousCommand}`,
      "Uninstall or re-target the HUD shim so Claude Code's statusLine command resolves.",
    );
  }
  const rt = roundTrip ?? runHudRoundTrip();
  if (!rt.ok) {
    return makeCheck(
      "ccr.hud-shim",
      "amber",
      `Sample statusline payload did not round-trip: ${rt.why}`,
      "Re-verify Claude Code's statusline stdin JSON schema against cc-contract.mjs.",
    );
  }
  return makeCheck(
    "ccr.hud-shim",
    "green",
    `HUD statusline shim installed, wrapping ${install.previousCommand}`,
  );
}

const discoveryOn = (v) =>
  v !== undefined && ["1", "true", "yes", "on"].includes(String(v).toLowerCase().trim());

/**
 * Guard against the `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` slow-launch regression
 * and oversized leftover `gateway-models.json` caches.
 */
export function checkGatewayDiscovery({ envValue, cacheBytes = null } = {}) {
  if (discoveryOn(envValue)) {
    return makeCheck(
      "ccr.startup-discovery",
      "red",
      `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY is ${JSON.stringify(envValue)} in Claude Code settings, which causes slow startups at high model counts`,
      'Set CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY to "0" or remove it from Claude Code settings.json.',
    );
  }
  const how =
    envValue === undefined
      ? "unset"
      : `set to ${JSON.stringify(envValue)} (off)`;
  if (cacheBytes != null && cacheBytes > GATEWAY_DISCOVERY_CACHE_WARN_BYTES) {
    return makeCheck(
      "ccr.startup-discovery",
      "amber",
      `Gateway discovery is ${how}, but a ${Math.round(cacheBytes / 1024)} KB gateway-models.json cache remains`,
      "Remove or archive Claude Code's cache/gateway-models.json file.",
    );
  }
  return makeCheck(
    "ccr.startup-discovery",
    "green",
    `Gateway model discovery is off (${how}); no oversized gateway-models cache`,
  );
}

/**
 * Evaluate CCR RPC method surface probe results, distinguishing auth errors,
 * stopped gateway, slow responses, renamed methods, and restart-pending upgrades.
 */
export function checkRpcSurface({
  methods = {},
  states = {},
  installedVersion = null,
  runningVersion = null,
} = {}) {
  const names = Object.keys(methods ?? {});
  const missing = Object.entries(methods ?? {})
    .filter(([, ok]) => !ok)
    .map(([m]) => m);

  const kinds = Object.entries(states ?? {});
  const withState = (s) => kinds.filter(([, v]) => v === s).map(([m]) => m);
  const authFailed = withState("auth");
  const timedOut = withState("timeout");
  const refused = [...withState("refused"), ...withState("no-service")];

  if (authFailed.length) {
    return makeCheck(
      "ccr.rpc",
      "red",
      `CCR rejected auth on ${authFailed.join(", ")} (HTTP 401/403) — verify ${CCR_CONTRACT.authHeader} carries ${CCR_CONTRACT.tokenParam} from service.json`,
      "Check service.json token extraction in @uw/adapter-ccr.",
    );
  }
  if (names.length && refused.length === names.length) {
    return makeCheck(
      "ccr.rpc",
      "amber",
      "Nothing is listening on CCR's RPC port (gateway stopped or service.json is stale)",
      "Start Claude Code Router (`ccr start`) and re-run `uw doctor`.",
    );
  }
  if (timedOut.length) {
    return makeCheck(
      "ccr.rpc",
      "amber",
      `CCR did not answer ${timedOut.join(", ")} within the probe budget (gateway is slow or saturated)`,
      "Retry `uw doctor` once the gateway is idle or check CCR logs.",
    );
  }
  if (missing.length) {
    return makeCheck(
      "ccr.rpc",
      "red",
      `CCR RPC method(s) failed to resolve: ${missing.join(", ")} — wire method names may have changed in an upgrade`,
      "Re-derive CCR RPC methods from the installed build and update CCR_CONTRACT.rpcMethods.",
    );
  }
  if (installedVersion && runningVersion && installedVersion !== runningVersion) {
    return makeCheck(
      "ccr.rpc",
      "amber",
      `CCR ${installedVersion} is installed on disk, but the running gateway reports ${runningVersion} (updated without restart)`,
      "Restart Claude Code Router so the running process matches the installed package.",
    );
  }
  return makeCheck(
    "ccr.rpc",
    "green",
    `${names.length} CCR RPC method(s) answered (${runningVersion ?? installedVersion ?? "version unknown"})`,
  );
}

const patchById = (id) => PATCHES.find((p) => p.id === id);

const PATCH_CHECK_ID = Object.freeze({
  A: "ccr.gateway-patch",
  B: "ccr.savecfg-patch",
  C: "ccr.pd-cache-patch",
  D: "ccr.findprovider-patch",
  E: "ccr.error-detail-patch",
  G: "ccr.literal-model-patch",
  H: "ccr.entry-error-detail-patch",
  I: "ccr.literal-model-patch-315",
  J: "ccr.entry-error-detail-patch-315",
});

const unverifiedNote = (version, verified) =>
  !verified
    ? "the verified CCR version is not recorded"
    : !version
      ? `CCR version is unknown (cannot confirm recipes verified for ${verified})`
      : `CCR ${version} differs from verified version ${verified}`;

/**
 * Inspect CCR Patch A (gateway handshake timeout) in `dist/main/cli.js`.
 */
export function checkCcrPatch({ file = "cli.js", read = null, version, verified } = {}) {
  let raw;
  try {
    raw = read ? read(file) : fs.readFileSync(file, "utf8");
  } catch {
    return makeCheck(
      PATCH_CHECK_ID.A,
      "amber",
      `Cannot read ${file} — gateway handshake patch cannot be verified`,
      "Ensure CCR is installed and readable (or set UW_CCR_INSTALL_DIR).",
    );
  }
  const norm = raw.replace(/\r\n/g, "\n");
  const at = norm.indexOf(GATEWAY_ANCHOR);
  if (at < 0) {
    const pA = patchById("A");
    if (applicability(pA, { cli: version }) === "no") {
      const list = pA.appliesTo.cli.yes;
      return makeCheck(
        PATCH_CHECK_ID.A,
        "green",
        `n/a: CCR ${version} does not ship this anchor (patch A applies to CCR ${list.join(" or ")})`,
      );
    }
    return makeCheck(
      PATCH_CHECK_ID.A,
      "amber",
      `Anchor ${GATEWAY_ANCHOR} is absent from ${file} — CCR was rebuilt and this check may be stale`,
      "Re-derive the gateway handshake timeout anchor against the installed CCR bundle.",
    );
  }
  const m = /^var PN="gateway",[A-Za-z_$][\w$]*=(\d+(?:e\d+)?)/.exec(norm.slice(at));
  const ms = m ? Number(m[1].replace(/e(\d+)/, (_, e) => "0".repeat(Number(e)))) : NaN;
  if (!Number.isFinite(ms)) {
    return makeCheck(
      PATCH_CHECK_ID.A,
      "amber",
      `Found anchor in ${file} but could not parse handshake timeout value`,
      "Inspect the gateway handshake timeout assignment in cli.js.",
    );
  }
  if (
    ms < GATEWAY_TIMEOUT_MIN_MS &&
    (version !== undefined || verified !== undefined) &&
    (!verified || version !== verified)
  ) {
    return makeCheck(
      PATCH_CHECK_ID.A,
      "amber",
      `Gateway handshake timeout is ${ms} ms (< ${GATEWAY_TIMEOUT_MIN_MS} ms), but ${unverifiedNote(version, verified)}`,
      "Verify whether patch A still applies to this CCR version before modifying cli.js.",
    );
  }
  if (ms < GATEWAY_TIMEOUT_MIN_MS) {
    return makeCheck(
      PATCH_CHECK_ID.A,
      "red",
      `Gateway handshake timeout is ${ms} ms (below patched ${GATEWAY_TIMEOUT_MIN_MS} ms) — an upgrade likely reverted patch A`,
      "Re-apply patch A to CCR's cli.js and restart the CCR gateway.",
    );
  }
  return makeCheck(
    PATCH_CHECK_ID.A,
    "green",
    `Gateway handshake timeout is ${ms} ms (patched; stock is 5000 ms)`,
  );
}

function judgePatch(p, text, ctx) {
  const id = PATCH_CHECK_ID[p.id];
  const appl = applicability(p, {
    cli: ctx.version,
    gatewayEntry: ctx.version,
    gatewayLib: ctx.libVersion,
  });
  if (appl === "no") {
    const list = p.appliesTo[p.file].yes;
    const what = p.file === "gatewayLib" ? "ai-gateway" : "CCR";
    const have = p.file === "gatewayLib" ? ctx.libVersion : ctx.version;
    return makeCheck(
      id,
      "green",
      `n/a: ${p.title} does not apply to ${what} ${have} (applies to ${what} ${list.join(" or ")})`,
    );
  }

  const staleSummary = `Anchor for patch ${p.id} (${p.title}) is gone from ${ctx.file} — CCR was rebuilt and this check may be stale`;
  const modifiedCheck = (c) =>
    makeCheck(
      id,
      "amber",
      `Patch ${p.id} (${p.title}) is modified/unexpected (${describe(c)})`,
      "Do not re-apply blindly; inspect the bundle before patching.",
    );

  let state;
  let detail = "";
  if (p.detect) {
    const d = p.detect(text);
    if (d.state === "anchor-gone") {
      return makeCheck(id, "amber", staleSummary, "Re-derive patch recipe against the installed bundle.");
    }
    state = d.state === "applied" ? "applied" : "stock";
    detail = `${d.value} ms`;
    if (state === "stock") {
      const c = classify(text, p);
      if (c.state !== "stock") return modifiedCheck(c);
    }
  } else {
    const c = classify(text, p);
    state = c.state;
    if (state === "unexpected") {
      const gone = c.steps.every((s) => s.find === 0 && s.replace === 0);
      const hasMarker = (MARKERS[p.id] ?? []).some((m) => text.includes(m));
      if (gone && !hasMarker) {
        return makeCheck(id, "amber", staleSummary, "Re-derive patch recipe against the installed bundle.");
      }
      return modifiedCheck(c);
    }
    detail = (MARKERS[p.id] ?? [""])[0];
  }

  if (state === "applied") {
    return makeCheck(id, "green", `${p.title}: patched (${detail})`);
  }

  const demote = !ctx.verified || ctx.version !== ctx.verified;
  const libYes = p.appliesTo?.gatewayLib?.yes;
  const libOff = p.id === "E" && ctx.libVersion && libYes?.length && !libYes.includes(ctx.libVersion);
  const verdict = p.severity === "red" && !demote && !libOff ? "red" : "amber";
  const why = demote
    ? unverifiedNote(ctx.version, ctx.verified)
    : libOff
      ? `ai-gateway ${ctx.libVersion} differs from verified ${libYes.join(" or ")}`
      : `patch ${p.id} is not applied`;

  return makeCheck(
    id,
    verdict,
    `${p.title} is NOT applied${detail ? ` (${detail})` : ""}: ${why}`,
    "Apply the CCR patch recipe and restart the CCR gateway.",
  );
}

/**
 * Inspect CCR Patches B–E across `cli.js` and the bundled `ai-gateway` library.
 */
export function checkCcrPatches({
  cliText = null,
  libText = null,
  cliFile = "cli.js",
  libFile = "ai-gateway/dist/index.js",
  version = null,
  verified = null,
  libVersion = null,
} = {}) {
  const out = [];
  for (const id of ["B", "C", "D", "E"]) {
    const p = patchById(id);
    const [text, file] = p.file === "cli" ? [cliText, cliFile] : [libText, libFile];
    if (text == null) {
      out.push(
        makeCheck(
          PATCH_CHECK_ID[id],
          "amber",
          `Cannot read ${file} — patch ${id} (${p.title}) cannot be verified`,
          "Verify CCR installation paths or set UW_CCR_INSTALL_DIR.",
        ),
      );
      continue;
    }
    out.push(judgePatch(p, text, { file, version, verified, libVersion }));
  }
  return out;
}

/**
 * Inspect CCR gateway entry patches G–J in `dist/main/next-ai-gateway.js`.
 */
export function checkCcrEntryPatches({
  entryText = null,
  entryFile = "next-ai-gateway.js",
  version = null,
  verified = null,
} = {}) {
  return ["G", "H", "I", "J"].map((id) => {
    const p = patchById(id);
    if (entryText == null) {
      return makeCheck(
        PATCH_CHECK_ID[id],
        "amber",
        `Cannot read ${entryFile} — patch ${id} (${p.title}) cannot be verified`,
        "Verify CCR installation paths or set UW_CCR_INSTALL_DIR.",
      );
    }
    return judgePatch(p, entryText, { file: entryFile, version, verified });
  });
}

/**
 * Pure aggregator for deep Claude Code + CCR contract diagnostics.
 */
export function diagnoseCcrContracts({
  editor = null,
  handoff = null,
  handoffOpts = {},
  current = null,
  pinned = null,
  contracts = null,
  ccrPatch = null,
  ccrPatches = null,
  ccrEntryPatches = null,
  gatewayDiscovery = null,
  rpcSurface = null,
  hud = null,
} = {}) {
  const checks = [];
  if (editor) checks.push(checkEditorWiring(editor));
  if (handoff !== null) checks.push(checkHandoffContract(handoff, handoffOpts));
  if (current) checks.push(checkClaudeFingerprint(current, pinned ?? {}));
  if (contracts) checks.push(checkContracts(contracts));
  if (ccrPatch) checks.push(checkCcrPatch(ccrPatch));
  if (ccrPatches) checks.push(...checkCcrPatches(ccrPatches));
  if (ccrEntryPatches) checks.push(...checkCcrEntryPatches(ccrEntryPatches));
  if (gatewayDiscovery) checks.push(checkGatewayDiscovery(gatewayDiscovery));
  if (rpcSurface) checks.push(checkRpcSurface(rpcSurface));
  if (hud !== null) checks.push(checkHudShim(hud));

  const verdict = worstVerdict(checks);
  return {
    verdict,
    ok: checks.every((c) => c.ok || c.severity === "info"),
    hasHardFailure: checks.some((c) => !c.ok && c.severity === "error"),
    checks,
  };
}

function readLinesOrEmpty(file) {
  try {
    return fs.readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function readTextOrNull(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readGatewayDiscoveryInputs(settingsFile) {
  let envValue;
  const s = readJsonOr(settingsFile, null);
  if (s && typeof s === "object") {
    envValue = s?.env?.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY;
  }
  let cacheBytes = null;
  try {
    cacheBytes = fs.statSync(path.join(path.dirname(settingsFile), "cache", "gateway-models.json")).size;
  } catch {
    cacheBytes = null;
  }
  return { envValue, cacheBytes };
}

/**
 * Run structured diagnostics for the optional Claude Code + CCR adapter.
 */
export async function runCcrDoctor({
  uwHome = resolveUwHome(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  acceptFingerprint = false,
  installDir = null,
  claudeConfigDir = null,
  readClaudeFingerprintImpl = null,
  now = () => new Date(),
} = {}) {
  const checks = [];
  const paths = resolveCcrPaths({ env });
  const resolvedInstall = resolveCcrInstallDir({ env, installDir });
  const bundlePaths = resolveCcrBundlePaths(resolvedInstall);
  const installedVersion = readCcrInstalledVersion(resolvedInstall);
  const gatewayLibVersion = bundlePaths ? readCcrGatewayLibVersion(bundlePaths.gatewayLibDir) : null;

  // 1. CCR config directory & config.json
  const hasConfig = fs.existsSync(paths.configFile);
  checks.push(
    makeCheck(
      "ccr.config",
      hasConfig ? "green" : "amber",
      hasConfig
        ? `CCR config.json present at ${paths.configFile}`
        : `CCR config.json not found at ${paths.configFile}`,
      hasConfig ? null : "Run `uw sync --adapter ccr` to generate CCR config.json.",
    ),
  );

  // 2. CCR service.json & loopback validation
  let service = null;
  let serviceErr = null;
  try {
    service = readCcrService({ env });
  } catch (err) {
    serviceErr = err.message;
  }
  checks.push(
    makeCheck(
      "ccr.service-file",
      service && !serviceErr ? "green" : "amber",
      serviceErr
        ? serviceErr
        : service
          ? `CCR service.json valid (${service.origin})`
          : `CCR service.json not found at ${paths.serviceFile}`,
      service ? null : "Start Claude Code Router (`ccr start`) or verify CCR_INTERNAL_APP_DATA_DIR.",
    ),
  );

  // 3. Live loopback health & RPC surface probes (when service.json exists)
  if (service) {
    const health = await checkCcrHealth({ service, fetchImpl });
    checks.push(
      makeCheck(
        "ccr.health",
        health.ok ? "green" : "red",
        health.ok
          ? `CCR gateway healthy at ${health.origin}`
          : `CCR gateway unreachable at ${service.origin}: ${health.reason}`,
        health.ok ? null : "Restart Claude Code Router and check its logs.",
      ),
    );

    const rpcSurface = await probeCcrRpcSurface({
      service,
      fetchImpl,
      installDir: resolvedInstall,
      env,
    });
    if (rpcSurface) {
      checks.push(checkRpcSurface(rpcSurface));
    }
  }

  // 4. Health watcher watermark state
  const watchState = loadWatcherState(defaultWatchStateFile(uwHome));
  checks.push(
    makeCheck(
      "ccr.health-watch",
      "green",
      watchState.watermark
        ? `CCR health watcher watermark at event id ${watchState.watermark.id}`
        : "CCR health watcher has not polled yet",
    ),
  );

  // 5. Claude Code settings, startup-discovery regression, and fingerprint contract checks
  const settingsFile = claudeConfigDir
    ? path.join(path.resolve(claudeConfigDir), "settings.json")
    : resolveClaudeSettingsPath({ env });
  const hasClaudeSettings = Boolean(settingsFile && fs.existsSync(settingsFile));

  let claudeRunSince = null;
  if (hasClaudeSettings) {
    try {
      claudeRunSince = fs.statSync(settingsFile).mtimeMs;
    } catch {
      claudeRunSince = null;
    }
    checks.push(checkGatewayDiscovery(readGatewayDiscoveryInputs(settingsFile)));
  }

  let fingerprintPinned = null;
  let needsFingerprintAccept = false;
  const shouldProbeClaude = Boolean(readClaudeFingerprintImpl || hasClaudeSettings || acceptFingerprint);
  if (shouldProbeClaude) {
    const current = readClaudeFingerprintImpl
      ? await readClaudeFingerprintImpl()
      : readClaudeFingerprint();
    const capsFile = defaultCapabilitiesFile(uwHome);
    const pinned = readJsonOr(capsFile, {})?.fingerprint ?? {};
    let fpCheck = checkClaudeFingerprint(current, pinned);

    if (acceptFingerprint) {
      const pinRes = pinClaudeFingerprint({ uwHome, current, now, capabilitiesFile: capsFile });
      fingerprintPinned = pinRes;
      if (pinRes.ok) {
        fpCheck = checkClaudeFingerprint(current, {
          ccVersion: pinRes.ccVersion,
          ccCommit: pinRes.ccCommit,
        });
      } else {
        fpCheck = makeCheck("ccr.cc-fingerprint", "red", pinRes.error, "Ensure `claude doctor` runs cleanly before pinning.");
      }
    } else if (fpCheck.verdict === "amber") {
      needsFingerprintAccept = true;
    }

    checks.push(fpCheck);
    checks.push(
      checkContracts({
        ccObserved: current?.ccVersion ?? null,
        ccPinned: CC_CONTRACT.fingerprint,
        service,
      }),
    );
  }

  // 6. Optional ctrl+g picker editor wiring & handoff contract checks (active when dispatcher or handoff log exists)
  const dispatcherPath = defaultDispatcherFile(uwHome);
  const handoffFile = defaultHandoffFile(uwHome);
  if (fs.existsSync(dispatcherPath) || fs.existsSync(handoffFile)) {
    checks.push(checkEditorWiring({ env, dispatcherPath }));
    checks.push(
      checkHandoffContract(readLinesOrEmpty(handoffFile), {
        now: now().getTime(),
        claudeRunSince,
      }),
    );
  }

  // 7. Optional HUD statusline shim check
  const hudInstallRaw = readJsonOr(defaultHudInstallFile(uwHome), null);
  const hudInstall = hudInstallRaw?.previousCommand ? hudInstallRaw : null;
  if (hudInstall) {
    const cmdBin =
      String(hudInstall.previousCommand)
        .match(/"([^"]+)"|(\S+)/)
        ?.slice(1)
        .find(Boolean) ?? "";
    checks.push(
      checkHudShim({
        install: hudInstall,
        wrappedExists: Boolean(cmdBin && fs.existsSync(cmdBin)),
        roundTrip: runHudRoundTrip(),
      }),
    );
  } else {
    checks.push(checkHudShim({ install: null }));
  }

  // 8. CCR bundle patch checks (A, B-E, G-J) when CCR install directory is present
  if (bundlePaths) {
    const cliText = readTextOrNull(bundlePaths.gatewayBundle);
    const libText = readTextOrNull(bundlePaths.gatewayLibBundle);
    const entryText = readTextOrNull(bundlePaths.gatewayEntryBundle);
    const verified = CCR_CONTRACT.verifiedVersion;

    checks.push(
      checkCcrPatch({
        file: bundlePaths.gatewayBundle,
        read: () => {
          if (cliText == null) throw new Error("unreadable");
          return cliText;
        },
        version: installedVersion,
        verified,
      }),
    );
    checks.push(
      ...checkCcrPatches({
        cliText,
        libText,
        cliFile: bundlePaths.gatewayBundle,
        libFile: bundlePaths.gatewayLibBundle,
        version: installedVersion,
        verified,
        libVersion: gatewayLibVersion,
      }),
    );
    checks.push(
      ...checkCcrEntryPatches({
        entryText,
        entryFile: bundlePaths.gatewayEntryBundle,
        version: installedVersion,
        verified,
      }),
    );
  }

  const verdict = worstVerdict(checks);
  const hasHardFailure = checks.some((c) => !c.ok && c.severity === "error");
  return {
    adapter: "ccr",
    ok: checks.every((c) => c.ok || c.severity === "info"),
    hasHardFailure,
    verdict,
    checks,
    fingerprintPinned,
    needsFingerprintAccept,
  };
}
