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
