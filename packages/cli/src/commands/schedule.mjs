// `uw schedule show|enable|disable|render`
// Manages `config.schedule` and emits portable platform schedule definitions
// (Windows Task Scheduler, Linux cron, macOS launchd plist).
import { loadConfig, saveConfig, validateConfig } from "@uw/core";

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

export async function cmdSchedule({ positionals, flags, ctx }) {
  const sub = positionals[0] ?? "show";
  const cfg = loadConfig(ctx.uwHome);
  const platform = flags.platform ? String(flags.platform).trim() : process.platform;

  if (sub === "show") {
    const rendered = renderPlatformSchedule(cfg.schedule, { platform });
    return {
      exitCode: 0,
      data: { schedule: cfg.schedule, rendered },
      text: [
        `Schedule: ${cfg.schedule.enabled ? "enabled" : "disabled"} (${cfg.schedule.dayOfWeek} ${String(cfg.schedule.hour).padStart(2, "0")}:${String(cfg.schedule.minute).padStart(2, "0")})`,
        `Rendered (${rendered.format}):`,
        rendered.content,
      ].join("\n"),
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

  if (sub === "render") {
    const rendered = renderPlatformSchedule(cfg.schedule, { platform });
    return { exitCode: 0, data: rendered, text: rendered.content };
  }

  return {
    exitCode: 1,
    data: { ok: false, error: `Unknown schedule subcommand "${sub}"` },
    text: `Unknown subcommand: uw schedule ${sub}. Expected: show | enable | disable | render.`,
  };
}
