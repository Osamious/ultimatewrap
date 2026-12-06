// `uw schedule show|enable|disable|render|keys|add|remove`
// Manages `config.schedule` (including per-key weekly refresh inclusion/exclusion)
// and emits portable platform schedule definitions
// (Windows Task Scheduler, Linux cron, macOS launchd plist).
import {
  loadConfig,
  saveConfig,
  validateConfig,
  loadVaultMetadata,
  filterRegistry,
  chooseKeys,
  normalizeScheduleKeyId,
  isKeyScheduledForRefresh,
} from "@uw/core";
import { toFlagList } from "../argv.mjs";

const CRON_DAYS = Object.freeze({
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
});

const SCHTASKS_DAYS = Object.freeze({
  sunday: "SUN",
  monday: "MON",
  tuesday: "TUE",
  wednesday: "WED",
  thursday: "THU",
  friday: "FRI",
  saturday: "SAT",
});

export function renderPlatformSchedule(schedule, { platform = process.platform } = {}) {
  const hh = String(schedule.hour).padStart(2, "0");
  const mm = String(schedule.minute).padStart(2, "0");
  const day = schedule.dayOfWeek;

  if (platform === "win32") {
    const winDay = SCHTASKS_DAYS[day] ?? "SUN";
    return {
      platform: "win32",
      format: "schtasks",
      content: `schtasks /Create /F /SC WEEKLY /D ${winDay} /ST ${hh}:${mm} /TN "UltimateWrapWeeklyRefresh" /TR "uw refresh"`,
    };
  }

  if (platform === "darwin") {
    const weekday = CRON_DAYS[day] ?? 0;
    return {
      platform: "darwin",
      format: "launchd-plist",
      content: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0"><dict>',
        "  <key>Label</key><string>dev.ultimatewrap.weekly-refresh</string>",
        "  <key>ProgramArguments</key><array><string>uw</string><string>refresh</string></array>",
        "  <key>StartCalendarInterval</key><dict>",
        `    <key>Weekday</key><integer>${weekday}</integer>`,
        `    <key>Hour</key><integer>${schedule.hour}</integer>`,
        `    <key>Minute</key><integer>${schedule.minute}</integer>`,
        "  </dict>",
        "</dict></plist>",
      ].join("\n"),
    };
  }

  const cronDay = CRON_DAYS[day] ?? 0;
  return {
    platform: "linux",
    format: "cron",
    content: `${schedule.minute} ${schedule.hour} * * ${cronDay} uw refresh`,
  };
}

function loadActiveVaultKeys(vaultDir) {
  const meta = loadVaultMetadata(vaultDir);
  const filtered = filterRegistry(meta.keys, meta.providers);
  let activeEntries;
  try {
    activeEntries = Object.values(chooseKeys(filtered, meta.keyChoices));
  } catch {
    activeEntries = filtered;
  }
  return { meta, filtered, activeEntries };
}

function resolveKeyTargets({ positionals, flags, vaultDir, currentExcluded, allowExcludedMatch }) {
  const { meta, activeEntries } = loadActiveVaultKeys(vaultDir);
  const allKnownKeys = activeEntries.length > 0 ? activeEntries : meta.keys;
  const byId = new Map();
  const byProvider = new Map();
  for (const k of meta.keys) {
    if (k?.id) byId.set(k.id, k);
  }
  for (const k of allKnownKeys) {
    if (!k?.provider) continue;
    let list = byProvider.get(k.provider);
    if (!list) byProvider.set(k.provider, (list = []));
    list.push(k);
  }

  const excludedSet = new Set((currentExcluded ?? []).map(normalizeScheduleKeyId));
  const resolved = [];
  const unresolved = [];
  const notes = [];
  const pushUnique = (id) => {
    const norm = normalizeScheduleKeyId(id);
    if (norm && !resolved.includes(norm)) resolved.push(norm);
  };

  if (flags.all) {
    for (const k of allKnownKeys) pushUnique(k.id);
    if (allowExcludedMatch) {
      for (const id of excludedSet) pushUnique(id);
    }
    return { resolved, unresolved, notes };
  }

  if (flags.tier) {
    const tier = String(flags.tier).trim().toLowerCase();
    const matched = allKnownKeys.filter((k) => String(k.tier ?? "paid").toLowerCase() === tier);
    if (matched.length === 0) {
      unresolved.push(`--tier ${tier}`);
    } else {
      for (const k of matched) pushUnique(k.id);
    }
  }

  const rawTargets = [
    ...positionals.slice(1),
    ...toFlagList(flags.key),
    ...(flags.id ? [String(flags.id).trim()] : []),
    ...(flags.provider ? [String(flags.provider).trim()] : []),
  ].filter(Boolean);

  for (const raw of rawTargets) {
    const norm = normalizeScheduleKeyId(raw);
    if (byId.has(norm)) {
      pushUnique(norm);
      continue;
    }
    if (byProvider.has(norm)) {
      const list = byProvider.get(norm);
      for (const k of list) {
        pushUnique(k.id);
        notes.push(`Resolved provider "${norm}" -> key "${k.id}"`);
      }
      continue;
    }
    if (allowExcludedMatch && excludedSet.has(norm)) {
      pushUnique(norm);
      continue;
    }
    unresolved.push(raw);
  }

  return { resolved, unresolved, notes };
}

export async function cmdSchedule({ positionals, flags, ctx }) {
  const sub = positionals[0] ?? "show";
  const cfg = loadConfig(ctx.uwHome);
  const platform = flags.platform ? String(flags.platform).trim() : process.platform;
  const excludedKeys = Array.isArray(cfg.schedule?.excludedKeys) ? cfg.schedule.excludedKeys : [];

  if (sub === "show") {
    const rendered = renderPlatformSchedule(cfg.schedule, { platform });
    const lines = [
      `Schedule: ${cfg.schedule.enabled ? "enabled" : "disabled"} (${cfg.schedule.dayOfWeek} ${String(cfg.schedule.hour).padStart(2, "0")}:${String(cfg.schedule.minute).padStart(2, "0")})`,
      excludedKeys.length === 0
        ? "Weekly refresh keys: all active keys enabled (0 disabled)"
        : `Disabled keys (${excludedKeys.length}): ${excludedKeys.join(", ")}`,
      `Rendered (${rendered.format}):`,
      rendered.content,
    ];
    return {
      exitCode: 0,
      data: { schedule: cfg.schedule, rendered },
      text: lines.join("\n"),
    };
  }

  if (sub === "enable" || sub === "disable") {
    const nextSchedule = {
      ...cfg.schedule,
      enabled: sub === "enable",
      ...(flags.day ? { dayOfWeek: String(flags.day).trim().toLowerCase() } : {}),
      ...(flags.hour !== undefined ? { hour: Number(flags.hour) } : {}),
      ...(flags.minute !== undefined ? { minute: Number(flags.minute) } : {}),
    };
    const nextCfg = validateConfig({ ...cfg, schedule: nextSchedule });
    saveConfig(nextCfg, ctx.uwHome);
    const rendered = renderPlatformSchedule(nextCfg.schedule, { platform });
    return {
      exitCode: 0,
      data: { ok: true, schedule: nextCfg.schedule, rendered },
      text: `Schedule ${sub}d: ${nextCfg.schedule.dayOfWeek} ${String(nextCfg.schedule.hour).padStart(2, "0")}:${String(nextCfg.schedule.minute).padStart(2, "0")}`,
    };
  }

  if (sub === "keys" || sub === "list") {
    const { activeEntries } = loadActiveVaultKeys(ctx.vaultDir);
    const tierFilter = flags.tier ? String(flags.tier).trim().toLowerCase() : null;
    const onlyEnabled = Boolean(flags.enabled);
    const onlyDisabled = Boolean(flags.disabled);

    const rows = activeEntries
      .map((k) => ({
        id: k.id,
        provider: k.provider,
        tier: k.tier ?? "paid",
        weeklyRefresh: isKeyScheduledForRefresh(cfg.schedule, k.id),
      }))
      .filter((r) => !tierFilter || String(r.tier).toLowerCase() === tierFilter)
      .filter((r) => (!onlyEnabled || r.weeklyRefresh) && (!onlyDisabled || !r.weeklyRefresh));

    const enabledCount = rows.filter((r) => r.weeklyRefresh).length;
    const disabledCount = rows.length - enabledCount;
    const idWidth = Math.max(24, ...rows.map((r) => r.id.length));
    const provWidth = Math.max(14, ...rows.map((r) => r.provider.length));
    const lines =
      rows.length === 0
        ? ["No matching keys found."]
        : [
            `${"KEY ID".padEnd(idWidth)}  ${"PROVIDER".padEnd(provWidth)}  ${"TIER".padEnd(8)}  WEEKLY REFRESH`,
            ...rows.map(
              (r) =>
                `${r.id.padEnd(idWidth)}  ${r.provider.padEnd(provWidth)}  ${String(r.tier).padEnd(8)}  ${r.weeklyRefresh ? "Enabled" : "Disabled"}`,
            ),
            "",
            `Total: ${rows.length} key(s) (${enabledCount} Enabled, ${disabledCount} Disabled)`,
          ];
    return {
      exitCode: 0,
      data: { ok: true, enabledCount, disabledCount, excludedKeys, keys: rows },
      text: lines.join("\n"),
    };
  }

  if (sub === "remove" || sub === "exclude") {
    const { resolved, unresolved, notes } = resolveKeyTargets({
      positionals,
      flags,
      vaultDir: ctx.vaultDir,
      currentExcluded: excludedKeys,
      allowExcludedMatch: false,
    });
    if (resolved.length === 0 && unresolved.length === 0) {
      return {
        exitCode: 1,
        data: { ok: false, error: "Specify at least one key id, provider name, --tier <tier>, or --all" },
        text: "Usage: uw schedule remove <key-id|provider>... [--tier <tier>] [--all]",
      };
    }
    if (unresolved.length > 0) {
      return {
        exitCode: 1,
        data: { ok: false, error: `Unknown key(s) or provider(s): ${unresolved.join(", ")}`, unresolved },
        text: `Unknown key(s) or provider(s): ${unresolved.join(", ")}. Run \`uw schedule keys\` to list available keys.`,
      };
    }

    const nextExcluded = [...excludedKeys];
    const newlyDisabled = [];
    const alreadyDisabled = [];
    for (const id of resolved) {
      if (nextExcluded.includes(id)) {
        alreadyDisabled.push(id);
      } else {
        nextExcluded.push(id);
        newlyDisabled.push(id);
      }
    }

    const nextCfg = validateConfig({
      ...cfg,
      schedule: { ...cfg.schedule, excludedKeys: nextExcluded },
    });
    saveConfig(nextCfg, ctx.uwHome);

    const lines = [
      ...notes,
      ...(newlyDisabled.length > 0
        ? [`Disabled weekly refresh for ${newlyDisabled.length} key(s): ${newlyDisabled.join(", ")}`]
        : []),
      ...(alreadyDisabled.length > 0
        ? [`Already disabled (${alreadyDisabled.length}): ${alreadyDisabled.join(", ")}`]
        : []),
      `Weekly refresh exclusions: ${nextCfg.schedule.excludedKeys.length} key(s) disabled.`,
    ];
    return {
      exitCode: 0,
      data: {
        ok: true,
        removed: newlyDisabled,
        alreadyDisabled,
        excludedKeys: nextCfg.schedule.excludedKeys,
        schedule: nextCfg.schedule,
      },
      text: lines.join("\n"),
    };
  }

  if (sub === "add" || sub === "include") {
    const { resolved, unresolved, notes } = resolveKeyTargets({
      positionals,
      flags,
      vaultDir: ctx.vaultDir,
      currentExcluded: excludedKeys,
      allowExcludedMatch: true,
    });
    if (resolved.length === 0 && unresolved.length === 0) {
      return {
        exitCode: 1,
        data: { ok: false, error: "Specify at least one key id, provider name, --tier <tier>, or --all" },
        text: "Usage: uw schedule add <key-id|provider>... [--tier <tier>] [--all]",
      };
    }
    if (unresolved.length > 0) {
      return {
        exitCode: 1,
        data: { ok: false, error: `Unknown key(s) or provider(s): ${unresolved.join(", ")}`, unresolved },
        text: `Unknown key(s) or provider(s): ${unresolved.join(", ")}. Run \`uw schedule keys\` to list available keys.`,
      };
    }

    const toEnable = new Set(resolved);
    const newlyEnabled = [];
    const alreadyEnabled = [];
    for (const id of resolved) {
      if (excludedKeys.includes(id)) newlyEnabled.push(id);
      else alreadyEnabled.push(id);
    }
    const nextExcluded = excludedKeys.filter((id) => !toEnable.has(id));

    const nextCfg = validateConfig({
      ...cfg,
      schedule: { ...cfg.schedule, excludedKeys: nextExcluded },
    });
    saveConfig(nextCfg, ctx.uwHome);

    const lines = [
      ...notes,
      ...(newlyEnabled.length > 0
        ? [`Enabled weekly refresh for ${newlyEnabled.length} key(s): ${newlyEnabled.join(", ")}`]
        : []),
      ...(alreadyEnabled.length > 0
        ? [`Already enabled (${alreadyEnabled.length}): ${alreadyEnabled.join(", ")}`]
        : []),
      `Weekly refresh exclusions: ${nextCfg.schedule.excludedKeys.length} key(s) disabled.`,
    ];
    return {
      exitCode: 0,
      data: {
        ok: true,
        added: newlyEnabled,
        alreadyEnabled,
        excludedKeys: nextCfg.schedule.excludedKeys,
        schedule: nextCfg.schedule,
      },
      text: lines.join("\n"),
    };
  }

  if (sub === "render") {
    const rendered = renderPlatformSchedule(cfg.schedule, { platform });
    return { exitCode: 0, data: rendered, text: rendered.content };
  }

  return {
    exitCode: 1,
    data: { ok: false, error: `Unknown schedule subcommand "${sub}"` },
    text: `Unknown subcommand: uw schedule ${sub}. Expected: show | enable | disable | keys | add | remove | render.`,
  };
}
