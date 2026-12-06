// Zero-dependency CLI argument parser for UltimateWrap (`uw`).

const VALUE_FLAGS = new Set([
  "adapters",
  "backend",
  "vault-dir",
  "transport",
  "uw-home",
  "from-template",
  "name",
  "base-url",
  "wire",
  "catalog-as",
  "id",
  "provider",
  "tier",
  "label",
  "secret-env",
  "limit",
  "max-spend",
  "adapter",
  "profile-dir",
  "ccr-config",
  "mode",
  "source",
  "free-scope",
  "ctx",
  "harness",
  "preset",
  "enforce",
  "unverified",
  "min-set",
  "width",
  "day",
  "hour",
  "minute",
  "platform",
  "from-uw-home",
  "from-vault-dir",
  "to-uw-home",
  "to-vault-dir",
  "bench-transport",
  "key",
  "log-file",
  "progress-every",
  "progress-ms",
  "ttl",
  "rate-wait-ms",
  "status",
  "model",
]);

const REPEATABLE_FLAGS = new Set(["profile-dir", "key"]);

function setFlag(flags, key, value) {
  if (REPEATABLE_FLAGS.has(key) && Object.hasOwn(flags, key)) {
    const prev = flags[key];
    flags[key] = Array.isArray(prev) ? [...prev, value] : [prev, value];
  } else {
    flags[key] = value;
  }
}

export function toFlagList(val) {
  if (!val) return [];
  const raw = Array.isArray(val) ? val : [val];
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

export function parseArgv(argv = []) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const tok = String(argv[i]);
    if (tok === "--") {
      positionals.push(...argv.slice(i + 1).map(String));
      break;
    }
    if (tok === "-h" || tok === "--help") {
      flags.help = true;
      continue;
    }
    if (tok === "-v" || tok === "--version") {
      flags.version = true;
      continue;
    }
    if (tok.startsWith("--")) {
      const body = tok.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) {
        setFlag(flags, body.slice(0, eq), body.slice(eq + 1));
      } else if (VALUE_FLAGS.has(body) && i + 1 < argv.length && !String(argv[i + 1]).startsWith("--")) {
        setFlag(flags, body, String(argv[++i]));
      } else {
        flags[body] = true;
      }
      continue;
    }
    positionals.push(tok);
  }

  return { positionals, flags };
}
