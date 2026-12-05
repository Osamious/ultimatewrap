import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/**
 * Atomically write UTF-8 text to `file` via same-directory temp file + fsync + rename.
 * Ensures the parent directory exists and cleans up temp debris on failure.
 */
export function writeAtomic(file, text, { mode } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const nonce = crypto.randomBytes(4).toString("hex");
  const tmp = `${file}.tmp-${process.pid}-${nonce}`;
  try {
    const fd = fs.openSync(tmp, "w", mode);
    try {
      fs.writeFileSync(fd, text, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Write JSON atomically with trailing newline.
 */
export function writeJsonAtomic(file, value, opts) {
  writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`, opts);
}

/**
 * Read UTF-8 JSON file, stripping a leading UTF-8 BOM (PowerShell 5.1 compatibility).
 * Returns `fallback` if missing or invalid JSON.
 */
export function readJsonOr(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

/**
 * Read UTF-8 JSON file strictly (throws on missing file or parse error), stripping BOM.
 */
export function readJsonStrict(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}
