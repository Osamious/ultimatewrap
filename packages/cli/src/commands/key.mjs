// `uw key list|add|remove|choose|check`
// Security invariant: never prints or logs secret values; reads secrets strictly
// from `--secret-env <VAR>` or stdin / ctx.readSecret.
import {
  addKey,
  removeKey,
  setKeyChoice,
  listKeys,
} from "@uw/core";

async function readSecretInput(flags, ctx) {
  if (flags["secret-env"]) {
    const envName = String(flags["secret-env"]).trim();
    const val = ctx.env?.[envName];
    if (!val) throw new Error(`Environment variable "${envName}" is unset or empty`);
    return String(val).trim();
  }
  if (typeof ctx.readSecret === "function") {
    return String(await ctx.readSecret()).trim();
  }
  if (ctx.stdin && !ctx.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of ctx.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  throw new Error("Provide secret via --secret-env <ENV_VAR> or pipe it on stdin (never pass secrets in argv)");
}

export async function cmdKey({ positionals, flags, ctx }) {
  const sub = positionals[0] ?? "list";

  if (sub === "list") {
    const keys = listKeys({ vaultDir: ctx.vaultDir, backend: ctx.getBackend() });
    const text =
      keys.length === 0
        ? "No keys registered. Run `uw key add --provider <name> --id <id> --secret-env <VAR>`."
        : keys
            .map(
              (k) =>
                `${(k.active ? "*" : " ")} ${k.id.padEnd(24)} ${k.provider.padEnd(14)} ${String(k.tier ?? "paid").padEnd(10)} ${k.hasSecret ? "stored" : "MISSING"}`,
            )
            .join("\n");
    return { exitCode: 0, data: { keys }, text };
  }

  if (sub === "add") {
    const provider = String(flags.provider ?? "").trim();
    const id = String(flags.id ?? (provider ? `${provider}.${flags.tier ?? "paid"}` : "")).trim();
    const tier = String(flags.tier ?? "paid").trim();
    const label = flags.label ? String(flags.label).trim() : id;
    if (!provider || !id) {
      return {
        exitCode: 1,
        data: { ok: false, error: "Requires --provider <name> [--id <id>] --secret-env <VAR>" },
        text: "Usage: uw key add --provider <name> [--id <id>] [--tier free|paid|...] --secret-env <VAR>",
      };
    }
    const secret = await readSecretInput(flags, ctx);
    if (!secret) {
      return { exitCode: 1, data: { ok: false, error: "Empty secret" }, text: "Error: empty secret provided." };
    }
    const backend = ctx.getBackend();
    const rec = addKey({
      vaultDir: ctx.vaultDir,
      backend,
      id,
      provider,
      secret,
      tier,
      label,
      now: ctx.now,
    });
    return {
      exitCode: 0,
      data: { ok: true, key: rec, backend: backend.name },
      text: `Stored key "${rec.id}" for provider "${rec.provider}" in ${backend.name} vault (${rec.credentialTarget}).`,
    };
  }

  if (sub === "remove") {
    const id = String(flags.id ?? positionals[1] ?? "").trim();
    if (!id) {
      return { exitCode: 1, data: { ok: false, error: "Missing key id" }, text: "Usage: uw key remove <id>" };
    }
    const res = removeKey({ vaultDir: ctx.vaultDir, backend: ctx.getBackend(), id });
    return {
      exitCode: 0,
      data: { ok: true, ...res },
      text: `Removed key "${id}" (secretDeleted=${res.deletedSecret}, metadataRemoved=${res.removedMeta}).`,
    };
  }

  if (sub === "choose") {
    const provider = String(flags.provider ?? positionals[1] ?? "").trim();
    const id = String(flags.id ?? positionals[2] ?? "").trim();
    if (!provider || !id) {
      return {
        exitCode: 1,
        data: { ok: false, error: "Requires provider and key id" },
        text: "Usage: uw key choose <provider> <id>",
      };
    }
    const choices = setKeyChoice({ vaultDir: ctx.vaultDir, provider, id });
    return {
      exitCode: 0,
      data: { ok: true, provider, id, choices },
      text: `Active key for "${provider}" set to "${id}".`,
    };
  }

  if (sub === "check") {
    const keys = listKeys({ vaultDir: ctx.vaultDir, backend: ctx.getBackend() });
    const missing = keys.filter((k) => !k.hasSecret);
    return {
      exitCode: missing.length === 0 ? 0 : 1,
      data: { ok: missing.length === 0, total: keys.length, missing: missing.map((k) => k.id) },
      text:
        missing.length === 0
          ? `All ${keys.length} registered key(s) present in OS vault.`
          : `Missing ${missing.length} secret(s) in OS vault: ${missing.map((k) => k.id).join(", ")}`,
    };
  }

  return {
    exitCode: 1,
    data: { ok: false, error: `Unknown key subcommand "${sub}"` },
    text: `Unknown subcommand: uw key ${sub}. Expected: list | add | remove | choose | check.`,
  };
}
