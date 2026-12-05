// `uw policy show|set|preset|reset|compile|pane`
import {
  VALID_POLICY_HARNESSES,
  POLICY_PRESETS,
  loadConfig,
  loadOwnerPolicy,
  saveOwnerPolicy,
  loadHarnessPolicy,
  saveHarnessPolicy,
  resetHarnessPolicy,
  loadAllHarnessPolicies,
  applyPolicyPreset,
  detectPolicyPreset,
  getPolicyPreset,
  compilePolicy,
  writeCompiledPolicy,
  readCompiledPolicy,
  loadInventory,
  uwPaths,
  initPolicyPane,
  policyPaneKey,
  policyPaneSaved,
  renderPolicyPane,
  harnessMeta,
} from "@uw/core";
import { cmdSync } from "./sync.mjs";

const ANSI_TONE = Object.freeze({
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  grn: (s) => `\x1b[32m${s}\x1b[0m`,
  yel: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  cya: (s) => `\x1b[36m${s}\x1b[0m`,
});

function formatPolicyLine(label, pol, { explicit = null, compiled = null } = {}) {
  const presetId = detectPolicyPreset(pol);
  const preset = getPolicyPreset(presetId);
  const tag = preset ? preset.label : "Custom";
  const srcNote = explicit === false ? " [default]" : "";
  const eligible =
    compiled !== null
      ? ` -> ${compiled.counts?.eligible ?? Object.keys(compiled.models ?? {}).length} eligible`
      : "";
  return `${label}: ${tag}${srcNote} (mode=${pol.mode}, source=${pol.source}, freeScope=${pol.freeScope}, ctx=${pol.ctx}, enforce=${pol.enforce})${eligible}`;
}

function applyFlagOverrides(base, flags) {
  let next = { ...base };
  if (flags.preset) {
    next = applyPolicyPreset(next, String(flags.preset).trim());
  }
  if (flags.mode) next.mode = String(flags.mode).trim();
  if (flags.source) next.source = String(flags.source).trim();
  if (flags["free-scope"]) next.freeScope = String(flags["free-scope"]).trim();
  if (flags.ctx) next.ctx = String(flags.ctx).trim();
  if (flags.enforce) next.enforce = String(flags.enforce).trim();
  if (flags.unverified) next.unverified = String(flags.unverified).trim();
  if (flags["min-set"] !== undefined) {
    const parsed = Number.parseInt(String(flags["min-set"]), 10);
    if (Number.isFinite(parsed)) next.minSet = parsed;
  }
  return next;
}

async function runInteractivePane({ state: initialState, ctx, inventory, ascii, width }) {
  const stdin = ctx.stdin ?? process.stdin;
  const stdout = ctx.stdout ?? process.stdout;
  let state = initialState;
  const savedHarnesses = [];

  const draw = () => {
    const cols = width || (stdout.columns ? Math.min(96, stdout.columns) : 88);
    const lines = renderPolicyPane(state, { width: cols, ascii, tone: ANSI_TONE });
    stdout.write("\x1b[2J\x1b[H" + lines.join("\n") + "\n");
  };

  return await new Promise((resolve) => {
    const wasRaw = Boolean(stdin.isRaw);
    if (typeof stdin.setRawMode === "function") stdin.setRawMode(true);
    if (typeof stdin.resume === "function") stdin.resume();

    const finish = () => {
      stdin.off("data", onData);
      if (typeof stdin.setRawMode === "function") stdin.setRawMode(wasRaw);
      if (typeof stdin.pause === "function") stdin.pause();
      stdout.write("\x1b[2J\x1b[H");
      resolve({
        exitCode: 0,
        data: {
          ok: true,
          activeHarness: state.activeHarness,
          savedHarnesses,
          policies: state.baseByHarness,
        },
        text: savedHarnesses.length
          ? `Saved policy for: ${savedHarnesses.join(", ")}. Run \`uw sync\` to apply to harness profiles.`
          : "Closed policy pane without changes.",
      });
    };

    const onData = (buf) => {
      const key = typeof buf === "string" ? buf : buf.toString("utf8");
      const res = policyPaneKey(state, key);
      state = res.state;
      if (res.action?.type === "close") {
        finish();
        return;
      }
      if (res.action?.type === "save") {
        draw();
        try {
          const saved = saveHarnessPolicy(res.action.harness, res.action.policy, ctx.uwHome);
          let compiledMsg = "";
          if (inventory) {
            const compiled = compilePolicy({
              owner: saved,
              inventory: inventory.models ?? [],
              now: ctx.now,
              allowEmpty: true,
            });
            writeCompiledPolicy(compiled, ctx.uwHome, { harness: res.action.harness });
            compiledMsg = ` (${compiled.counts?.eligible ?? 0} eligible)`;
          }
          if (!savedHarnesses.includes(res.action.harness)) {
            savedHarnesses.push(res.action.harness);
          }
          state = policyPaneSaved(state, {
            ok: true,
            harness: res.action.harness,
            policy: saved,
            message: `Saved ${harnessMeta(res.action.harness).label} policy${compiledMsg}. Run \`uw sync\` to apply.`,
          });
        } catch (err) {
          state = policyPaneSaved(state, {
            ok: false,
            harness: res.action.harness,
            message: err?.message ?? String(err),
          });
        }
      }
      draw();
    };

    stdin.on("data", onData);
    draw();
  });
}

export async function cmdPolicy({ positionals, flags, ctx }) {
  const sub = positionals[0] ?? "show";
  const paths = uwPaths(ctx.uwHome);
  const harnessFlag = flags.harness ? String(flags.harness).trim().toLowerCase() : null;

  let cfg = null;
  try {
    cfg = loadConfig(ctx.uwHome);
  } catch {
    cfg = null;
  }

  if (sub === "show") {
    const owner = loadOwnerPolicy(ctx.uwHome);
    const compiled = readCompiledPolicy(ctx.uwHome);
    const all = loadAllHarnessPolicies(ctx.uwHome, { config: cfg });
    const compiledByHarness = {};
    for (const h of VALID_POLICY_HARNESSES) {
      compiledByHarness[h] = readCompiledPolicy(ctx.uwHome, { harness: h });
    }

    if (harnessFlag && harnessFlag !== "all" && harnessFlag !== "default") {
      const pol = loadHarnessPolicy(harnessFlag, ctx.uwHome, { config: cfg });
      const comp = readCompiledPolicy(ctx.uwHome, { harness: harnessFlag });
      const explicit = all.explicit[harnessFlag] ?? true;
      return {
        exitCode: 0,
        data: {
          harness: harnessFlag,
          policy: pol,
          preset: detectPolicyPreset(pol),
          explicit,
          compiled: comp,
        },
        text: formatPolicyLine(`${harnessMeta(harnessFlag).label} (${harnessFlag})`, pol, {
          explicit,
          compiled: comp,
        }),
      };
    }

    const lines = [
      formatPolicyLine("Owner policy (default)", all.default, { compiled }),
      ...VALID_POLICY_HARNESSES.map((h) =>
        formatPolicyLine(`  ${harnessMeta(h).label} (${h})`, all.harnesses[h], {
          explicit: all.explicit[h],
          compiled: compiledByHarness[h],
        }),
      ),
      compiled
        ? `Compiled policy: ${compiled.counts?.eligible ?? Object.keys(compiled.models ?? {}).length} eligible model(s), hash=${compiled.contentHash.slice(0, 12)}`
        : "Compiled policy: not yet compiled (run `uw policy compile` or `uw sync`).",
    ];

    return {
      exitCode: 0,
      data: {
        owner,
        compiled,
        harnesses: all.harnesses,
        explicit: all.explicit,
        compiledByHarness,
      },
      text: lines.join("\n"),
    };
  }

  const maybeSync = async (targetHarness) => {
    if (!flags.sync) return null;
    const syncFlags = { ...flags };
    if (targetHarness && targetHarness !== "default" && targetHarness !== "all") {
      syncFlags.adapter = targetHarness;
    }
    return await cmdSync({ flags: syncFlags, ctx });
  };

  if (sub === "preset") {
    const presetName = positionals[1] ?? (flags.preset ? String(flags.preset).trim() : null);
    if (!presetName) {
      const lines = [
        "Available subagent policy presets:",
        ...POLICY_PRESETS.map((p) => `  ${p.id.padEnd(14)} ${p.label.padEnd(16)} ${p.description}`),
        "",
        "Apply with: uw policy preset <name> [--harness dsh|ccr] [--sync]",
      ];
      return {
        exitCode: 0,
        data: { presets: POLICY_PRESETS },
        text: lines.join("\n"),
      };
    }

    const preset = getPolicyPreset(presetName);
    if (!preset) {
      return {
        exitCode: 1,
        data: { ok: false, error: `Unknown preset "${presetName}"` },
        text: `Unknown preset "${presetName}". Valid presets: ${POLICY_PRESETS.map((p) => p.id).join(", ")}.`,
      };
    }

    if (harnessFlag && harnessFlag !== "default") {
      const current = loadHarnessPolicy(harnessFlag, ctx.uwHome, { config: cfg });
      const next = applyPolicyPreset(current, preset.id);
      const saved = saveHarnessPolicy(harnessFlag, next, ctx.uwHome);
      const syncRes = await maybeSync(harnessFlag);
      return {
        exitCode: syncRes ? syncRes.exitCode : 0,
        data: { ok: !syncRes || syncRes.exitCode === 0, harness: harnessFlag, preset: preset.id, policy: saved, ...(syncRes ? { sync: syncRes.data } : {}) },
        text: [
          `Applied preset "${preset.label}" to ${harnessMeta(harnessFlag).label} (${harnessFlag}): mode=${saved.mode}, source=${saved.source}, freeScope=${saved.freeScope}, ctx=${saved.ctx}`,
          ...(syncRes ? [syncRes.text] : []),
        ].join("\n"),
      };
    }

    const current = loadOwnerPolicy(ctx.uwHome);
    const next = applyPolicyPreset(current, preset.id);
    const saved = saveOwnerPolicy(next, ctx.uwHome);
    const syncRes = await maybeSync(null);
    return {
      exitCode: syncRes ? syncRes.exitCode : 0,
      data: { ok: !syncRes || syncRes.exitCode === 0, preset: preset.id, owner: saved, ...(syncRes ? { sync: syncRes.data } : {}) },
      text: [
        `Applied preset "${preset.label}" to owner policy: mode=${saved.mode}, source=${saved.source}, freeScope=${saved.freeScope}, ctx=${saved.ctx}`,
        ...(syncRes ? [syncRes.text] : []),
      ].join("\n"),
    };
  }

  if (sub === "set") {
    if (harnessFlag && harnessFlag !== "default") {
      const current = loadHarnessPolicy(harnessFlag, ctx.uwHome, { config: cfg });
      const next = applyFlagOverrides(current, flags);
      const saved = saveHarnessPolicy(harnessFlag, next, ctx.uwHome);
      const syncRes = await maybeSync(harnessFlag);
      return {
        exitCode: syncRes ? syncRes.exitCode : 0,
        data: {
          ok: !syncRes || syncRes.exitCode === 0,
          harness: harnessFlag,
          preset: detectPolicyPreset(saved),
          policy: saved,
          ...(syncRes ? { sync: syncRes.data } : {}),
        },
        text: [
          `Updated ${harnessMeta(harnessFlag).label} (${harnessFlag}) policy: mode=${saved.mode}, source=${saved.source}, freeScope=${saved.freeScope}, ctx=${saved.ctx}, enforce=${saved.enforce}`,
          ...(syncRes ? [syncRes.text] : []),
        ].join("\n"),
      };
    }

    const current = loadOwnerPolicy(ctx.uwHome);
    const next = applyFlagOverrides(current, flags);
    const saved = saveOwnerPolicy(next, ctx.uwHome);
    const syncRes = await maybeSync(null);
    return {
      exitCode: syncRes ? syncRes.exitCode : 0,
      data: { ok: !syncRes || syncRes.exitCode === 0, preset: detectPolicyPreset(saved), owner: saved, ...(syncRes ? { sync: syncRes.data } : {}) },
      text: [
        `Updated owner policy: mode=${saved.mode}, source=${saved.source}, freeScope=${saved.freeScope}, ctx=${saved.ctx}`,
        ...(syncRes ? [syncRes.text] : []),
      ].join("\n"),
    };
  }

  if (sub === "reset") {
    const target = harnessFlag && harnessFlag !== "default" ? harnessFlag : "dsh";
    const restored = resetHarnessPolicy(target, ctx.uwHome);
    const syncRes = await maybeSync(target);
    return {
      exitCode: syncRes ? syncRes.exitCode : 0,
      data: { ok: !syncRes || syncRes.exitCode === 0, harness: target, policy: restored, ...(syncRes ? { sync: syncRes.data } : {}) },
      text: [
        `Reset ${harnessMeta(target).label} (${target}) policy to defaults: mode=${restored.mode}, source=${restored.source}, freeScope=${restored.freeScope}, ctx=${restored.ctx}`,
        ...(syncRes ? [syncRes.text] : []),
      ].join("\n"),
    };
  }

  if (sub === "compile") {
    const inv = loadInventory(paths.inventoryFile);
    if (harnessFlag && harnessFlag !== "all" && harnessFlag !== "default") {
      const owner = loadHarnessPolicy(harnessFlag, ctx.uwHome, { config: cfg });
      const compiled = compilePolicy({
        owner,
        inventory: inv?.models ?? [],
        now: ctx.now,
      });
      const file = writeCompiledPolicy(compiled, ctx.uwHome, { harness: harnessFlag });
      const eligibleCount = compiled.counts?.eligible ?? Object.keys(compiled.models ?? {}).length;
      return {
        exitCode: 0,
        data: { ok: true, harness: harnessFlag, file, compiled },
        text: `Compiled ${harnessFlag} policy (${eligibleCount} eligible model(s), hash=${compiled.contentHash.slice(0, 12)}) -> ${file}`,
      };
    }

    const owner = loadOwnerPolicy(ctx.uwHome);
    const compiled = compilePolicy({
      owner,
      inventory: inv?.models ?? [],
      now: ctx.now,
    });
    const file = writeCompiledPolicy(compiled, ctx.uwHome);
    const eligibleCount = compiled.counts?.eligible ?? Object.keys(compiled.models ?? {}).length;

    const compiledHarnesses = {};
    if (harnessFlag === "all") {
      for (const h of VALID_POLICY_HARNESSES) {
        const hPol = loadHarnessPolicy(h, ctx.uwHome, { config: cfg });
        const hComp = compilePolicy({
          owner: hPol,
          inventory: inv?.models ?? [],
          now: ctx.now,
          allowEmpty: true,
        });
        const hFile = writeCompiledPolicy(hComp, ctx.uwHome, { harness: h });
        compiledHarnesses[h] = { file: hFile, eligible: hComp.counts?.eligible ?? 0 };
      }
    }

    return {
      exitCode: 0,
      data: { ok: true, file, compiled, ...(harnessFlag === "all" ? { harnesses: compiledHarnesses } : {}) },
      text: `Compiled policy (${eligibleCount} eligible model(s), hash=${compiled.contentHash.slice(0, 12)}) -> ${file}`,
    };
  }

  if (sub === "pane" || sub === "ui" || sub === "edit") {
    const all = loadAllHarnessPolicies(ctx.uwHome, { config: cfg });
    const inv = loadInventory(paths.inventoryFile);
    const activeHarness =
      harnessFlag && VALID_POLICY_HARNESSES.includes(harnessFlag)
        ? harnessFlag
        : Array.isArray(cfg?.adapters) && cfg.adapters.length > 0 && VALID_POLICY_HARNESSES.includes(cfg.adapters[0])
          ? cfg.adapters[0]
          : "dsh";

    const paneState = initPolicyPane({
      policies: all.harnesses,
      explicit: all.explicit,
      activeHarness,
      harnesses: VALID_POLICY_HARNESSES,
      inventory: inv,
    });

    const width = flags.width ? Number.parseInt(String(flags.width), 10) : 88;
    const ascii = Boolean(flags.ascii);
    const stdin = ctx.stdin ?? process.stdin;
    const stdout = ctx.stdout ?? process.stdout;
    const isInteractive = !flags.preview && Boolean(stdin?.isTTY) && Boolean(stdout?.isTTY);

    if (!isInteractive) {
      const lines = renderPolicyPane(paneState, { width, ascii });
      return {
        exitCode: 0,
        data: {
          activeHarness: paneState.activeHarness,
          harnesses: paneState.harnesses,
          policies: paneState.draftByHarness,
          impact: paneState.impactByHarness,
          lines,
        },
        text: lines.join("\n"),
      };
    }

    return await runInteractivePane({ state: paneState, ctx, inventory: inv, ascii, width });
  }

  return {
    exitCode: 1,
    data: { ok: false, error: `Unknown policy subcommand "${sub}"` },
    text: `Unknown subcommand: uw policy ${sub}. Expected: show | set | preset | reset | compile | pane.`,
  };
}
