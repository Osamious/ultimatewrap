// `uw extra-models [list|add|remove|mine]`
//
//   list                                  show models added beyond each provider's own listing
//   add    --provider <p> --model a,b     add models by hand (verified on the next bench/refresh)
//   remove --provider <p> --model a,b     remove them
//   mine   [--provider a,b] [--dry-run]   read model names providers mention in their own responses (chat whitelists,
//                                         "Input should be 'x', 'y'", "available models: ..."), probe each unlisted one with
//                                         a real chat request, and add the ones that answer. Then re-syncs.
import {
  uwPaths,
  loadInventory,
  loadBenchStore,
  saveBenchStore,
  emptyBenchStore,
  setBenchRecord,
  benchKey,
  createCredentialLookup,
  loadExtraModels,
  saveExtraModels,
  addExtraModels,
  removeExtraModels,
  mineMentionedModels,
} from "@uw/core";
import { loadSyntheticProbeMap, resolveProbeTarget, resolveActiveTransport } from "./bench.mjs";
import { cmdSync } from "./sync.mjs";

const listOf = (v) => (typeof v === "string" && v.trim() ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);

export async function cmdExtraModels({ positionals = [], flags = {}, ctx }) {
  const sub = positionals[0] ?? "list";
  const paths = uwPaths(ctx.uwHome);
  const file = paths.extraModelsFile;
  let doc = loadExtraModels(file);

  if (sub === "list") {
    const lines = [];
    for (const [p, list] of Object.entries(doc.providers)) {
      for (const e of list) lines.push(`${p}/${e.id}  (${e.source}${e.mentionedBy ? `, named by ${e.mentionedBy}` : ""}${e.verifiedAt ? `, verified ${e.verifiedAt.slice(0, 16)}Z` : ""})`);
    }
    return { exitCode: 0, data: { ok: true, file, providers: doc.providers }, text: lines.length ? lines.join("\n") : "No extra models." };
  }

  if (sub === "add" || sub === "remove") {
    const provider = typeof flags.provider === "string" ? flags.provider.trim() : "";
    const ids = listOf(flags.model);
    if (!provider || ids.length === 0) {
      return { exitCode: 1, data: { ok: false, error: "missing --provider or --model" }, text: `Usage: uw extra-models ${sub} --provider <p> --model a,b` };
    }
    const r = sub === "add" ? addExtraModels(doc, provider, ids.map((id) => ({ id, source: "manual" })), { now: ctx.now }) : removeExtraModels(doc, provider, ids);
    saveExtraModels(r.doc, file);
    const changed = sub === "add" ? r.added : r.removed;
    return { exitCode: 0, data: { ok: true, [sub === "add" ? "added" : "removed"]: changed }, text: `${sub === "add" ? "Added" : "Removed"} ${changed.length} model(s) for ${provider}: ${changed.join(", ") || "none"}. Run \`uw sync\` to apply.` };
  }

  if (sub !== "mine") {
    return { exitCode: 1, data: { ok: false, error: `unknown subcommand ${sub}` }, text: "Usage: uw extra-models [list|add|remove|mine]" };
  }

  const inv = loadInventory(paths.inventoryFile);
  if (!inv?.models?.length) return { exitCode: 1, data: { ok: false, error: "no inventory" }, text: "No canonical inventory found. Run `uw sync` first." };
  const store = loadBenchStore(paths.benchFile) ?? emptyBenchStore();
  const { cfg, transport, primaryName } = await resolveActiveTransport(flags, ctx);
  const synthByProvider = await loadSyntheticProbeMap(ctx, cfg);
  const onlyProviders = listOf(flags.provider).length ? new Set(listOf(flags.provider)) : null;
  const rowsFor = inv.models.filter((m) => !onlyProviders || onlyProviders.has(m.provider));
  const lookupCredential = createCredentialLookup(() => ctx.getBackend(), rowsFor.map((r) => r.credentialTarget).filter(Boolean));
  const logs = [];
  const log = (m) => { logs.push(m); if (flags.verbose || flags.progress) process.stderr.write(`${m}\n`); };

  const mined = await mineMentionedModels({
    store,
    inventory: inv,
    extraModels: doc,
    transport,
    resolveTarget: (row) => resolveProbeTarget(row, { synthByProvider, lookupCredential }),
    onlyProviders,
    log,
  });

  const summary = [];
  let addedTotal = 0;
  for (const [provider, r] of Object.entries(mined.providers)) {
    summary.push(`${provider}: ${r.candidates.length} unlisted model(s) named; ${r.verified.length} answered, ${r.rejected.length} did not`);
    for (const v of r.verified) summary.push(`  + ${v.id}  "${v.preview}"`);
    for (const x of r.rejected) summary.push(`  - ${x.id}  ${x.status}: ${x.message}`);
    if (flags["dry-run"] || r.verified.length === 0) continue;
    const at = ctx.now().toISOString();
    const res = addExtraModels(doc, provider, r.verified.map((v) => ({ id: v.id, source: "mentioned", mentionedBy: v.mentionedBy ?? undefined, verifiedAt: at, evidence: v.evidence })), { now: ctx.now });
    doc = res.doc;
    addedTotal += res.added.length;
    // The verifying probe IS a probe: store it so the picker shows the new models as `ok` immediately.
    for (const v of r.verified) {
      setBenchRecord(store, benchKey(provider, v.id), {
        status: "ok", transport: transport.name, at, httpStatus: v.res.httpStatus ?? 200, ttftMs: v.res.ttftMs ?? null,
        durationMs: v.res.durationMs ?? null, inputTokens: v.res.usage?.inputTokens ?? null, outputTokens: v.res.usage?.outputTokens ?? null,
        costUsd: 0, preview: String(v.res.text || v.res.reasoningText).trim(), message: "", thinkingOnly: !v.res.text?.trim(),
        maxTokens: 1024, ...(v.res.finishReason ? { finishReason: v.res.finishReason } : {}),
      }, { setAsPrimary: transport.name === primaryName });
    }
  }

  if (!flags["dry-run"] && addedTotal > 0) {
    saveExtraModels(doc, file);
    saveBenchStore(store, paths.benchFile);
    await cmdSync({ flags: {}, ctx });
  }
  const head = flags["dry-run"] ? "Dry run: nothing written." : addedTotal > 0 ? `Added ${addedTotal} verified model(s) and re-synced.` : "No new working models found.";
  return { exitCode: 0, data: { ok: true, added: addedTotal, providers: mined.providers }, text: [head, ...summary].join("\n") };
}
