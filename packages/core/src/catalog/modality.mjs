// Primary output modality classification over positive evidence only.
// Unknown stays unknown (null): nothing is ever guessed from a model id string.
//
// Evidence precedence:
//   1. listing   provider listing capability token
//   2. mode      catalog entry's declared mode (e.g. embedding, image_generation)
//   3. output    catalog entry's single unambiguous output modality
//   4. kind      outputKind === "nontext" with none of the above -> "other"

export const MODALITY_WORDS = Object.freeze([
  "chat",
  "chat?",
  "image",
  "audio",
  "video",
  "embed",
  "rank",
  "mod",
  "stt",
  "ocr",
  "live",
  "other",
]);

export const MODALITY_SRCS = Object.freeze([
  "listing",
  "mode",
  "output",
  "kind",
  "bench-ok",
  "bench-msg",
  "id",
]);

const own = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined);
const norm = (s) => (typeof s === "string" ? s.trim().toLowerCase().replace(/[\s-]+/g, "_") : "");

const CAP = Object.freeze({
  chat: "chat",
  completion: "chat",
  completions: "chat",
  text: "chat",
  image: "image",
  image_gen: "image",
  vision_gen: "image",
  video: "video",
  video_gen: "video",
  audio: "audio",
  audio_gen: "audio",
  speech: "audio",
  tts: "audio",
  stt: "stt",
  transcription: "stt",
  audio_to_text: "stt",
  embed: "embed",
  embedding: "embed",
  embeddings: "embed",
  rerank: "rank",
  reranker: "rank",
  moderation: "mod",
});

const MODE = Object.freeze({
  chat: "chat",
  completion: "chat",
  responses: "chat",
  embedding: "embed",
  rerank: "rank",
  moderation: "mod",
  image_generation: "image",
  image_edit: "image",
  audio_speech: "audio",
  audio_transcription: "stt",
  video_generation: "video",
  ocr: "ocr",
  realtime: "live",
});

const OUT = Object.freeze({
  text: "chat",
  image: "image",
  audio: "audio",
  video: "video",
  embedding: "embed",
  score: "rank",
});

/**
 * Determine whether a catalog entry declares text output, non-text output, or unknown (`null`).
 *
 * @param {object|null|undefined} entry
 * @returns {"text"|"nontext"|null}
 */
export function outputKindOf(entry) {
  const modeVal = own(MODE, norm(entry?.mode));
  if (modeVal && modeVal !== "chat") return "nontext";
  const out = entry?.modalities?.output ?? entry?.capabilities?.outputModalities;
  if (Array.isArray(out) && out.length > 0) {
    const normalized = out.map(norm).filter(Boolean);
    if (normalized.includes("text")) return "text";
    if (normalized.length > 0) return "nontext";
  }
  if (modeVal === "chat") return "text";
  return null;
}

/**
 * Derive the primary output modality from positive evidence.
 *
 * @param {object|null|undefined} entry catalog entry
 * @param {string|null|undefined} capability provider listing capability token
 * @param {string|null|undefined} outputKind `"text" | "nontext" | null`
 * @returns {{ v: string, src: string }|null}
 */
export function outputModalityOf(entry, capability = null, outputKind = null) {
  const notChat = outputKind === "nontext";
  const take = (v, src) => (v && !(notChat && v === "chat") ? { v, src } : null);

  const hit =
    take(own(CAP, norm(capability)), "listing") ??
    take(own(MODE, norm(entry?.mode)), "mode");
  if (hit) return hit;

  const out = entry?.modalities?.output ?? entry?.capabilities?.outputModalities;
  if (Array.isArray(out) && out.length > 0) {
    const set = new Set(out.map(norm).filter(Boolean));
    if (set.size === 1) {
      const only = take(own(OUT, [...set][0]), "output");
      if (only) return only;
    }
  }

  if (notChat) return { v: "other", src: "kind" };
  return null;
}

// Model-id hints. Each token must sit on an id boundary (start, `/ . _ : -`, end, or a digit), so
// `inkling`, `stepaudio-2.5-chat`, `musica` and `safeguard` never match. Used only when the probe did
// not answer with text and the catalog gives no specific non-text modality.
const B = String.raw`(?:^|[\/._:-])`;
const E = String.raw`(?:$|[\/._:-]|\d)`;
const ID_HINTS = Object.freeze([
  [new RegExp(`${B}rerank(?:er)?${E}`, "i"), "rank"],
  [new RegExp(`${B}(?:text-)?embed(?:ding|dings)?${E}`, "i"), "embed"],
  [new RegExp(`${B}(?:whisper|transcribe|transcription|asr|stt|speech-to-text)${E}`, "i"), "stt"],
  [new RegExp(`${B}(?:tts|text-to-speech|lyria|music|suno|voice)${E}`, "i"), "audio"],
  [new RegExp(`${B}(?:image|images|imagen|dall-e|flux|seedream|recraft|ideogram|midjourney|mj_imagine|sdxl|stable-diffusion|text-to-image)${E}`, "i"), "image"],
  [new RegExp(`${B}(?:video|veo|sora|kling|seedance|pixverse|hailuo|vidu|wan\\d|text-to-video)${E}`, "i"), "video"],
  [new RegExp(`${B}(?:omni-)?moderation${E}`, "i"), "mod"],
  [new RegExp(`${B}ocr${E}`, "i"), "ocr"],
  [new RegExp(`${B}(?:realtime|native-audio)${E}`, "i"), "live"],
  // Decision models (Inception `mercury-decide`, Jev decision models): text in, a decision out, not a chat endpoint.
  [new RegExp(`${B}(?:decide|decision|decisions)${E}`, "i"), "other"],
]);

/** A modality word suggested by the model id alone, or null. */
export function modalityFromId(id) {
  const s = String(id ?? "");
  for (const [re, word] of ID_HINTS) if (re.test(s)) return word;
  return null;
}

// What a provider's own "this is not a chat model" sentence says the model IS.
const MSG_HINTS = Object.freeze([
  [/\brerank/i, "rank"],
  [/\/v1\/embeddings|\bembeddings? (?:model|requests?)\b|\bis an? embeddings? model\b|\bembed-[\w.-]+\b.*not supported/i, "embed"],
  [/\/v1\/audio\/transcriptions|\bspeech-to-text\b|\btranscription model\b|\bis an? (?:asr|transcription|stt) model\b/i, "stt"],
  [/\/v1\/audio\/speech|\btext-to-speech\b|\bis an? (?:tts|speech|audio) model\b|response modalities \(text\) is not supported/i, "audio"],
  [/\/v1\/images|\bimages? endpoint\b|\bimage generation model\b|\bis an? image model\b|\btext-to-image\b/i, "image"],
  [/\/v1\/video|\bvideo generation\b|\bis an? video model\b|\btext-to-video\b/i, "video"],
  [/\bmoderation\b|\btext classification models?\b/i, "mod"],
  [/\brealtime\b|\breal-time\b|\bwebsocket\b|\bbidirectional streaming\b/i, "live"],
  [/\bdecision\b|\/v1\/systemone\b|\/v1\/decisions\b/i, "other"],
]);

/** A modality word named by a provider's non-chat refusal sentence, or null. */
export function modalityFromMessage(text) {
  const s = String(text ?? "");
  if (!s) return null;
  for (const [re, word] of MSG_HINTS) if (re.test(s)) return word;
  return null;
}

/**
 * THE modality resolver for one route, over every piece of evidence we hold, strongest first:
 *   1. bench-msg  the probe was refused as non-text (`nontext`) and the refusal names what the model is
 *   2. bench-ok   the probe answered a chat request with text: the route outputs text (`chat`)
 *   3. listing / mode / output  the catalog entry (only when the entry is a real catalog match, never the
 *                 inventory's `["text"]` default); a mixed list that includes text picks the id's non-text
 *                 hint when there is one (`text-embedding-3` with `[embedding, text]` is `embed`), else `chat`
 *   4. id         a boundary-anchored hint in the model id (`whisper`, `tts`, `gpt-image-2`, `veo-3`, ...)
 *   5. bench-msg  a `nontext` probe whose sentence names no kind: `other`
 * Unknown stays null (`?`).
 */
export function resolveOutputModality({
  id = "",
  entry = null,
  capability = null,
  catalogMatched = true,
  benchStatus = null,
  benchMessage = "",
} = {}) {
  if (benchStatus === "nontext") {
    // The provider refused this route as non-chat: it is never `chat`, whatever the catalog claims.
    const cat = catalogMatched ? outputModalityOf(entry, capability, "nontext") : null;
    const w = modalityFromMessage(benchMessage) ?? modalityFromId(id) ?? (cat && cat.v !== "other" ? cat.v : null);
    return { v: w && w !== "chat" ? w : "other", src: "bench-msg" };
  }
  if (benchStatus === "ok") return { v: "chat", src: "bench-ok" };

  const hint = modalityFromId(id);
  if (catalogMatched) {
    const hit = outputModalityOf(entry, capability, null);
    if (hit && hit.v !== "chat") return hit;
    const out = entry?.modalities?.output ?? entry?.capabilities?.outputModalities;
    const set = new Set((Array.isArray(out) ? out : []).map(norm).filter(Boolean));
    if (set.size > 1 && set.has("text")) {
      if (hint && hint !== "chat") return { v: hint, src: "id" };
      return { v: "chat", src: "output" };
    }
    if (hit) {
      // The catalog says text-only, but the id plainly names a non-text product and nothing answered: trust the id.
      if (hint && hint !== "chat" && hint !== "ocr" && hint !== "mod") return { v: hint, src: "id" };
      return hit;
    }
  }
  if (hint) return { v: hint, src: "id" };
  return null;
}

/**
 * Validate a stored modality word against the closed vocabulary.
 */
export const modalityWord = (v) => (MODALITY_WORDS.includes(v) ? v : null);

/**
 * Terminal color palette per known modality word (xterm-256 and ANSI 16-color codes).
 */
export const MODALITY_COLOURS = Object.freeze({
  chat:    { c256: 40,  c16: 32 },
  "chat?": { c256: 79,  c16: 36 },
  image:   { c256: 201, c16: 35 },
  embed:   { c256: 208, c16: 33 },
  video:   { c256: 196, c16: 91 },
  audio:   { c256: 226, c16: 93 },
  stt:     { c256: 33,  c16: 94 },
  live:    { c256: 51,  c16: 96 },
  rank:    { c256: 141, c16: 95 },
  ocr:     { c256: 213, c16: 31 },
  mod:     { c256: 190, c16: 92 },
  other:   { c256: 250, c16: 97 },
});
