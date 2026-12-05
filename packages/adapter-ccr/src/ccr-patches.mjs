// Pure data recipes and detectors for local Claude Code Router (CCR) bundle patches.
// Zero fs, zero path literals, zero external imports.
//
//   A  K7 gateway handshake timeout        5e3  -> 2e4      (cli)
//   B  yx saveConfig timeout               3e4  -> 12e4     (cli)
//   C  Pd provider-metadata cache          CCR#1775/#1776   (cli)
//   D  QQe findProvider Set cache          CCR#1777         (cli)
//   E  surface the upstream failure reason                  (gatewayLib)
//   F  dc Claude App sync gate                              (cli)
//   G  target provider listed model id used as-is (3.1.3)   (gatewayEntry)
//   H  E's error detail in next-ai-gateway.js (3.1.3)       (gatewayEntry)
//   I  G for CCR 3.1.5                                      (gatewayEntry)
//   J  H for CCR 3.1.5                                      (gatewayEntry)

export const GATEWAY_ANCHOR = 'var PN="gateway",';
export const GATEWAY_TIMEOUT_MIN_MS = 20000;

const MIN = { A: GATEWAY_TIMEOUT_MIN_MS, B: 120000 };
const num = (s) => Number(s.replace(/e(\d+)/, (_, e) => "0".repeat(Number(e))));

const CLI_GONE_IN = ["3.1.3", "3.1.5"];

const detectA = (text) => {
  const norm = text.replace(/\r\n/g, "\n");
  const at = norm.indexOf(GATEWAY_ANCHOR);
  if (at < 0) return { state: "anchor-gone", value: null };
  const m = /^var PN="gateway",[A-Za-z_$][\w$]*=(\d+(?:e\d+)?)/.exec(norm.slice(at));
  if (!m) return { state: "anchor-gone", value: null };
  const ms = num(m[1]);
  return { state: ms >= MIN.A ? "applied" : "missing", value: ms };
};

const detectB = (text) => {
  const norm = text.replace(/\r\n/g, "\n");
  const at = norm.indexOf('"CCR_SERVICE_INSTANCE_TOKEN",');
  if (at < 0) return { state: "anchor-gone", value: null };
  const m = /^"CCR_SERVICE_INSTANCE_TOKEN",[A-Za-z_$][\w$]*=\d+(?:e\d+)?,[A-Za-z_$][\w$]*=(\d+(?:e\d+)?)/.exec(
    norm.slice(at),
  );
  if (!m) return { state: "anchor-gone", value: null };
  const ms = num(m[1]);
  return { state: ms >= MIN.B ? "applied" : "missing", value: ms };
};

const deepFreeze = (o) => {
  for (const v of Object.values(o)) if (v && typeof v === "object") deepFreeze(v);
  return Object.freeze(o);
};

export const PATCHES = deepFreeze([
  {
    id: "A",
    title: "gateway handshake timeout (K7 5e3 -> 2e4)",
    file: "cli",
    severity: "red",
    steps: [{ find: 'var PN="gateway",K7=5e3,', replace: 'var PN="gateway",K7=2e4,', count: 1 }],
    guards: [],
    markers: [],
    detect: detectA,
    appliesTo: { cli: { yes: ["3.0.22"], gone: CLI_GONE_IN } },
  },
  {
    id: "B",
    title: "saveConfig timeout (yx 3e4 -> 12e4)",
    file: "cli",
    severity: "amber",
    steps: [
      {
        find: '"CCR_SERVICE_INSTANCE_TOKEN",pdt=2e3,yx=3e4,',
        replace: '"CCR_SERVICE_INSTANCE_TOKEN",pdt=2e3,yx=12e4,',
        count: 1,
      },
    ],
    guards: [],
    markers: [],
    detect: detectB,
    appliesTo: { cli: { yes: ["3.0.22"], gone: CLI_GONE_IN } },
  },
  {
    id: "C",
    title: "Pd provider-metadata cache",
    file: "cli",
    severity: "red",
    appliesTo: { cli: { yes: ["3.0.22"], gone: CLI_GONE_IN } },
    steps: [
      {
        find: "Ag;function Pd(e){",
        replace:
          'Ag;var UW_PD_CRYPTO=require("node:crypto"),UW_PD_MAX=512;function UW_pdc(){return UW_pdc.m||(UW_pdc.m=new Map())}function Pd(e){',
        count: 1,
      },
      {
        find: "let n=AQe(t.providers,e);return n?{loadedFrom:t.loadedFrom,matchedBy:n.matchedBy,modelDisplayNames:hM(n.entry.modelDisplayNames),modelMetadata:hM(n.entry.modelMetadata),models:n.entry.models,provider:n.entry.provider,providerName:n.entry.providerName}:{loadedFrom:t.loadedFrom,models:[]}}",
        replace:
          'let UW_k;try{UW_k=UW_PD_CRYPTO.createHash("sha256").update(JSON.stringify([e?.providerPresetId??"",e?.baseUrl??"",e?.name??"",e?.providerIds??[]])).digest("base64")}catch{UW_k=void 0}let UW_c=UW_pdc();if(UW_k!==void 0&&UW_c.has(UW_k))return UW_c.get(UW_k);let n=AQe(t.providers,e);let UW_v=n?{loadedFrom:t.loadedFrom,matchedBy:n.matchedBy,modelDisplayNames:hM(n.entry.modelDisplayNames),modelMetadata:hM(n.entry.modelMetadata),models:n.entry.models,provider:n.entry.provider,providerName:n.entry.providerName}:{loadedFrom:t.loadedFrom,models:[]};if(UW_k!==void 0){UW_c.size>=UW_PD_MAX&&UW_c.clear(),UW_c.set(UW_k,UW_v)}return UW_v}',
        count: 1,
      },
    ],
    guards: [],
    markers: ["UW_PD_MAX=512", "UW_PD_CRYPTO", "UW_pdc"],
  },
  {
    id: "D",
    title: "QQe findProvider Set cache",
    file: "cli",
    severity: "amber",
    steps: [
      {
        find: "function QQe(e){return new Set([e.name,e.id,e.provider,Cr(e)].map(t=>t?.trim().toLowerCase()).filter(t=>!!t))}",
        replace:
          "var UW_QQE_CACHE=new WeakMap();function QQe(e){let UW_QQE_C=UW_QQE_CACHE.get(e);if(UW_QQE_C)return UW_QQE_C;let UW_QQE_V=new Set([e.name,e.id,e.provider,Cr(e)].map(t=>t?.trim().toLowerCase()).filter(t=>!!t));return Object(e)===e&&UW_QQE_CACHE.set(e,UW_QQE_V),UW_QQE_V}",
        count: 1,
      },
    ],
    guards: [{ token: "QQe", count: 2 }],
    markers: ["UW_QQE_CACHE=new WeakMap", "UW_QQE_V"],
    appliesTo: { cli: { yes: ["3.0.22"], gone: CLI_GONE_IN } },
  },
  {
    id: "E",
    title: "surface the upstream failure reason",
    file: "gatewayLib",
    severity: "amber",
    steps: [
      {
        find: 'message:"All target providers failed.",',
        replace:
          'message:(()=>{try{const _d=t&&(t.details?.error?.message||t.details?.message||t.message);' +
          'if(!_d)return "All target providers failed.";' +
          'const _n=String(t.providerName||"").match(/^provider-(.+?)-[0-9a-f]{6,}/);' +
          'return (_n?_n[1]+": ":"")+String(_d).slice(0,400);}' +
          'catch{return "All target providers failed.";}})(),',
        count: 2,
      },
    ],
    guards: [],
    markers: ["const _d=t&&(t.details?.error?.message"],
    appliesTo: { gatewayLib: { yes: ["1.0.18", "1.0.21"] } },
  },
  {
    id: "F",
    title: "skip Claude App config sync when every claude-code profile is surface cli",
    file: "cli",
    severity: "amber",
    steps: [
      {
        find: "async function dc(e){if(!ic(e))return{config:e,configChanged:!1,result:lNe(e)};",
        replace:
          "function UW_3pSync(e){try{let p=e&&e.profile&&e.profile.profiles;" +
          "let a=Array.isArray(p)?p:p?Object.values(p):null;if(!a)return!0;" +
          'return a.some(t=>t&&t.enabled&&t.agent==="claude-code"&&t.surface!=="cli")}catch{return!0}}' +
          "async function dc(e){if(!UW_3pSync(e))return{config:e,configChanged:!1,result:lNe(e)};" +
          "if(!ic(e))return{config:e,configChanged:!1,result:lNe(e)};",
        count: 1,
      },
    ],
    guards: [],
    markers: ["UW_3pSync"],
    appliesTo: { cli: { yes: ["3.0.22"], gone: CLI_GONE_IN } },
  },
  {
    id: "G",
    title: "target provider listed model id used as-is (3.1.3)",
    file: "gatewayEntry",
    severity: "amber",
    steps: [
      {
        find: "}:lP(i.model,t,n)}let s=gf(r,n.providers,",
        replace:
          '}:lP(i.model,t,n)}if(/*uw-G*/typeof r=="string"&&Tf(n,t)?.models.includes(r.trim()))return lP(r.trim(),t,n);let s=gf(r,n.providers,',
        count: 1,
      },
      {
        find: ":zl(o.model,t,n);let i=fu(r,n.providers,",
        replace:
          ':zl(o.model,t,n);if(/*uw-G*/typeof r=="string"&&Df(n,t)?.models.includes(r.trim()))return zl(r.trim(),t,n);let i=fu(r,n.providers,',
        count: 1,
      },
    ],
    guards: [],
    markers: ["/*uw-G*/"],
    appliesTo: { gatewayEntry: { yes: ["3.1.3"], gone: ["3.1.5"] } },
  },
  {
    id: "H",
    title: "surface upstream failure reason in next-ai-gateway.js (3.1.3)",
    file: "gatewayEntry",
    severity: "amber",
    steps: [
      {
        find: 'message:"All target providers failed.",',
        replace:
          'message:/*uw-H*/(()=>{try{const _d=r&&(r.details?.error?.message||r.details?.message||r.message);' +
          'if(!_d)return "All target providers failed.";' +
          'const _n=String(r.providerName||"").match(/^provider-(.+?)-[0-9a-f]{6,}/);' +
          'return (_n?_n[1]+": ":"")+String(_d).slice(0,400);}' +
          'catch{return "All target providers failed.";}})(),',
        count: 2,
      },
    ],
    guards: [],
    markers: ["/*uw-H*/"],
    appliesTo: { gatewayEntry: { yes: ["3.1.3"], gone: ["3.1.5"] } },
  },
  {
    id: "I",
    title: "target provider listed model id used as-is (3.1.5)",
    file: "gatewayEntry",
    severity: "amber",
    steps: [
      {
        find: "}:fP(i.model,t,n)}let s=yf(r,n.providers,",
        replace:
          '}:fP(i.model,t,n)}if(/*uw-G*/typeof r=="string"&&xf(n,t)?.models.includes(r.trim()))return fP(r.trim(),t,n);let s=yf(r,n.providers,',
        count: 1,
      },
      {
        find: ":zl(o.model,t,n);let i=hu(r,n.providers,",
        replace:
          ':zl(o.model,t,n);if(/*uw-G*/typeof r=="string"&&Mf(n,t)?.models.includes(r.trim()))return zl(r.trim(),t,n);let i=hu(r,n.providers,',
        count: 1,
      },
    ],
    guards: [],
    markers: ["/*uw-G*/"],
    appliesTo: { gatewayEntry: { yes: ["3.1.5"], gone: ["3.1.3"] } },
  },
  {
    id: "J",
    title: "surface upstream failure reason in next-ai-gateway.js (3.1.5)",
    file: "gatewayEntry",
    severity: "amber",
    steps: [
      {
        find: 'message:"All target providers failed.",',
        replace:
          'message:/*uw-H*/(()=>{try{const _d=r&&(r.details?.error?.message||r.details?.message||r.message);' +
          'if(!_d)return "All target providers failed.";' +
          'const _n=String(r.providerName||"").match(/^provider-(.+?)-[0-9a-f]{6,}/);' +
          'return (_n?_n[1]+": ":"")+String(_d).slice(0,400);}' +
          'catch{return "All target providers failed.";}})(),',
        count: 2,
      },
    ],
    guards: [],
    markers: ["/*uw-H*/"],
    appliesTo: { gatewayEntry: { yes: ["3.1.5"], gone: ["3.1.3"] } },
  },
]);

export const MARKERS = deepFreeze(Object.fromEntries(PATCHES.map((p) => [p.id, [...p.markers]])));

export function count(text, s) {
  let n = 0;
  let i = 0;
  while ((i = text.indexOf(s, i)) >= 0) {
    n += 1;
    i += s.length;
  }
  return n;
}

export function classify(text, patch) {
  const steps = patch.steps.map((s, i) => ({
    step: i + 1,
    find: count(text, s.find),
    replace: count(text, s.replace),
    expected: s.count,
  }));
  const guards = (patch.guards ?? []).map((g) => ({
    token: g.token,
    count: count(text, g.token),
    expected: g.count,
  }));
  let state = "unexpected";
  if (guards.every((g) => g.count === g.expected)) {
    if (steps.every((s) => s.replace === s.expected && s.find === 0)) state = "applied";
    else if (steps.every((s) => s.find === s.expected && s.replace === 0)) state = "stock";
  }
  return { id: patch.id, state, steps, guards };
}

export function describe(c) {
  const s = c.steps.map((x) => `step ${x.step}: find x${x.find}, replace x${x.replace} (expected x${x.expected})`);
  const g = c.guards.map((x) => `guard ${x.token}: x${x.count} (expected x${x.expected})`);
  return `${c.id} is ${c.state}; ${[...s, ...g].join("; ")}`;
}

export function applicability(patch, versions) {
  const decl = patch.appliesTo?.[patch.file];
  const have = versions?.[patch.file];
  if (!decl || have == null) return "unknown";
  if (decl.yes?.includes(have)) return "yes";
  if (decl.gone?.includes(have)) return "no";
  return "unknown";
}

export function classifyVersioned(text, patch, versions) {
  if (applicability(patch, versions) === "no") {
    return { id: patch.id, state: "n/a", steps: [], guards: [] };
  }
  return classify(text, patch);
}

const rewrite = (text, patch, from, to, wantState) => {
  const c = classify(text, patch);
  if (c.state !== wantState) throw new Error(`patch ${describe(c)}`);
  let out = text;
  for (const s of patch.steps) out = out.split(s[from]).join(s[to]);
  return out;
};

export function applyPatch(text, patch) {
  return rewrite(text, patch, "find", "replace", "stock");
}

export function revertPatch(text, patch) {
  return rewrite(text, patch, "replace", "find", "applied");
}

export function validateRecipes(patches = PATCHES) {
  const problems = [];
  const ids = new Set();
  for (const p of patches) {
    if (ids.has(p.id)) problems.push(`${p.id}: duplicate id`);
    ids.add(p.id);
    if (!["cli", "gatewayLib", "gatewayEntry"].includes(p.file)) {
      problems.push(`${p.id}: unknown file ${p.file}`);
    }
    if (!["red", "amber"].includes(p.severity)) {
      problems.push(`${p.id}: unknown severity ${p.severity}`);
    }
    if (!p.steps?.length) problems.push(`${p.id}: no steps`);
    for (const [i, s] of (p.steps ?? []).entries()) {
      const at = `${p.id} step ${i + 1}`;
      if (/[\r\n]/.test(s.find) || /[\r\n]/.test(s.replace)) {
        problems.push(`${at}: newline inside find/replace`);
      }
      if (!s.find || s.replace.includes(s.find)) {
        problems.push(`${at}: replace contains its own find (re-apply would double it)`);
      }
      if (s.find === s.replace) problems.push(`${at}: replace equals find`);
      if (!Number.isInteger(s.count) || s.count < 1) problems.push(`${at}: bad count`);
    }
    for (const m of p.markers ?? []) {
      if (!p.steps.some((s) => s.replace.includes(m))) {
        problems.push(`${p.id}: marker ${m} is in no replace`);
      }
    }
    if (p.appliesTo && !p.appliesTo[p.file]?.yes?.length) {
      problems.push(`${p.id}: appliesTo.${p.file}.yes is empty`);
    }
  }
  const flat = patches.flatMap((p) =>
    (p.steps ?? []).map((s, i) => ({ at: `${p.id} step ${i + 1}`, file: p.file, ...s })),
  );
  for (const a of flat) {
    for (const b of flat) {
      if (a !== b && a.file === b.file && b.replace.includes(a.find)) {
        problems.push(`${a.at}: its find occurs inside ${b.at}'s replace`);
      }
    }
  }
  return { ok: problems.length === 0, problems };
}
