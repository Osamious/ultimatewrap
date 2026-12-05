// Encrypted local vault backend for headless Linux, containers, and CI.
// Uses scrypt key derivation + AES-256-GCM authenticated encryption with fresh
// random salt and IV on every atomic write.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { writeJsonAtomic, readJsonStrict } from "../../util/atomic.mjs";

const ENC_SCHEMA = 1;
const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1, keyLen: 32 });

export class FileVaultError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FileVaultError";
    this.code = code;
  }
}

function deriveKey(passphrase, salt, params = SCRYPT_PARAMS) {
  return crypto.scryptSync(passphrase, salt, params.keyLen, {
    N: params.N,
    r: params.r,
    p: params.p,
  });
}

function readDecryptedMap(filePath, passphrase) {
  if (!fs.existsSync(filePath)) return {};
  let doc;
  try {
    doc = readJsonStrict(filePath);
  } catch (err) {
    throw new FileVaultError("E_VAULT_CORRUPT", `Encrypted vault file is corrupt: ${err.message}`);
  }
  if (!doc || doc.schemaVersion !== ENC_SCHEMA || doc.cipher !== "aes-256-gcm") {
    throw new FileVaultError("E_VAULT_CORRUPT", "Unsupported encrypted vault envelope");
  }
  try {
    const salt = Buffer.from(doc.salt, "base64");
    const iv = Buffer.from(doc.iv, "base64");
    const tag = Buffer.from(doc.tag, "base64");
    const ciphertext = Buffer.from(doc.ciphertext, "base64");
    const params = doc.kdf ?? SCRYPT_PARAMS;
    const key = deriveKey(passphrase, salt, params);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(plaintext);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new FileVaultError("E_VAULT_DECRYPT", "Failed to decrypt vault (wrong passphrase or tampered file)");
  }
}

function writeEncryptedMap(filePath, map, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(passphrase, salt, SCRYPT_PARAMS);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(map), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  writeJsonAtomic(filePath, {
    schemaVersion: ENC_SCHEMA,
    cipher: "aes-256-gcm",
    kdf: SCRYPT_PARAMS,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  });

  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best-effort POSIX permissions; Windows ignores chmod bits.
  }
}

export function createFileEncBackend({
  filePath,
  vaultDir,
  passphrase = null,
  env = process.env,
} = {}) {
  const resolvedFile = filePath
    ? path.resolve(filePath)
    : path.join(path.resolve(vaultDir ?? "."), "secrets.enc.json");

  function requirePassphrase() {
    const p = passphrase ?? env?.UW_VAULT_PASSPHRASE ?? "";
    if (!p) {
      throw new FileVaultError(
        "E_VAULT_PASSPHRASE",
        "file-enc vault backend requires a passphrase (pass `passphrase` or set UW_VAULT_PASSPHRASE)",
      );
    }
    return String(p);
  }

  return {
    name: "file-enc",
    filePath: resolvedFile,
    get(target) {
      const map = readDecryptedMap(resolvedFile, requirePassphrase());
      const k = String(target);
      return Object.hasOwn(map, k) ? String(map[k]) : null;
    },
    set(target, secret) {
      const pass = requirePassphrase();
      const map = readDecryptedMap(resolvedFile, pass);
      map[String(target)] = String(secret);
      writeEncryptedMap(resolvedFile, map, pass);
    },
    delete(target) {
      const pass = requirePassphrase();
      const map = readDecryptedMap(resolvedFile, pass);
      const k = String(target);
      if (!Object.hasOwn(map, k)) return false;
      delete map[k];
      writeEncryptedMap(resolvedFile, map, pass);
      return true;
    },
    has(target) {
      return this.get(target) !== null;
    },
    batchGet(targets) {
      const map = readDecryptedMap(resolvedFile, requirePassphrase());
      const out = {};
      for (const t of targets ?? []) {
        const k = String(t);
        if (Object.hasOwn(map, k)) out[k] = String(map[k]);
      }
      return out;
    },
  };
}
