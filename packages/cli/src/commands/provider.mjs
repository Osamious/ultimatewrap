// `uw provider templates|list|add|remove`
import {
  loadProviderTemplates,
  loadVaultMetadata,
  saveProviders,
  validateProviderProfile,
} from "@uw/core";

export async function cmdProvider({ positionals, flags, ctx }) {
  const sub = positionals[0] ?? "list";

  if (sub === "templates") {
    const tplDoc = loadProviderTemplates();
    const lines = tplDoc.providers.map(
      (p) => `${p.provider.padEnd(14)} ${p.wire.padEnd(22)} ${p.baseUrl}`,
    );
    return {
      exitCode: 0,
      data: { providers: tplDoc.providers },
      text: lines.join("\n"),
    };
  }

  if (sub === "list") {
    const meta = loadVaultMetadata(ctx.vaultDir);
    const entries = Object.entries(meta.providers);
    const text =
      entries.length === 0
        ? "No providers configured. Run `uw provider templates` or `uw provider add --from-template <name>`."
        : entries
            .map(([name, p]) => `${name.padEnd(16)} ${(p.wire ?? "openai-completions").padEnd(22)} ${p.baseUrl}`)
            .join("\n");
    return { exitCode: 0, data: { providers: meta.providers }, text };
  }

  if (sub === "add") {
    const meta = loadVaultMetadata(ctx.vaultDir);
    let profile;
    let name;

    if (flags["from-template"]) {
      const tplName = String(flags["from-template"]).trim().toLowerCase();
      const tplDoc = loadProviderTemplates();
      const tpl = tplDoc.providers.find((p) => p.provider === tplName);
      if (!tpl) {
        return {
          exitCode: 1,
          data: { ok: false, error: `Unknown provider template "${tplName}"` },
          text: `Error: unknown provider template "${tplName}". Run \`uw provider templates\` to list available templates.`,
        };
      }
      name = flags.name ? String(flags.name).trim() : tpl.provider;
      profile = {
        baseUrl: flags["base-url"] ? String(flags["base-url"]).trim() : tpl.baseUrl,
        wire: flags.wire ? String(flags.wire).trim() : tpl.wire,
        ...(tpl.modelsEndpoint !== undefined ? { modelsEndpoint: tpl.modelsEndpoint } : {}),
        ...(flags["catalog-as"] ? { catalogAs: String(flags["catalog-as"]).trim() } : {}),
      };
    } else {
      name = String(flags.name ?? positionals[1] ?? "").trim();
      const baseUrl = String(flags["base-url"] ?? "").trim();
      const wire = String(flags.wire ?? "openai-completions").trim();
      if (!name || !baseUrl) {
        return {
          exitCode: 1,
          data: { ok: false, error: "Requires --name and --base-url (or --from-template <id>)" },
          text: "Usage: uw provider add --from-template <id> | --name <id> --base-url <url> [--wire <wire>]",
        };
      }
      profile = {
        baseUrl,
        wire,
        ...(flags["catalog-as"] ? { catalogAs: String(flags["catalog-as"]).trim() } : {}),
      };
    }

    validateProviderProfile({ provider: name, ...profile });
    const next = { ...meta.providers, [name]: profile };
    saveProviders(next, ctx.vaultDir);
    return {
      exitCode: 0,
      data: { ok: true, provider: name, profile },
      text: `Saved provider "${name}" (${profile.wire}) -> ${profile.baseUrl}`,
    };
  }

  if (sub === "remove") {
    const name = String(flags.name ?? positionals[1] ?? "").trim();
    if (!name) {
      return { exitCode: 1, data: { ok: false, error: "Missing provider name" }, text: "Usage: uw provider remove <name>" };
    }
    const meta = loadVaultMetadata(ctx.vaultDir);
    if (!Object.hasOwn(meta.providers, name)) {
      return { exitCode: 1, data: { ok: false, error: `Provider "${name}" not found` }, text: `Provider "${name}" not found.` };
    }
    const next = { ...meta.providers };
    delete next[name];
    saveProviders(next, ctx.vaultDir);
    return { exitCode: 0, data: { ok: true, removed: name }, text: `Removed provider "${name}".` };
  }

  return {
    exitCode: 1,
    data: { ok: false, error: `Unknown provider subcommand "${sub}"` },
    text: `Unknown subcommand: uw provider ${sub}. Expected: templates | list | add | remove.`,
  };
}
