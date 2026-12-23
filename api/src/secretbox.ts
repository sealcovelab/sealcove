import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Encryption of the few secrets the server must keep in a recoverable form (the webhook signing secrets: an HMAC needs the
 * secret itself, so it cannot be hashed). AES-256-GCM with a random 96-bit nonce per value; the owner's address is
 * authenticated data, so a ciphertext copied onto another row does not open. Stored as `enc1:` + base64(nonce | ciphertext | tag).
 *
 * The key lives apart from the database: `WEBHOOK_ENCRYPTION_KEY` (64 hex characters), else the file `webhook.key` next to the
 * database (created on first start, mode 600). A database backup alone therefore does not reveal a secret.
 */

const PREFIX = "enc1:";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_HEX = /^[0-9a-f]{64}$/i;

export const isSealed = (stored: string): boolean => stored.startsWith(PREFIX);

export function sealSecret(key: Uint8Array, plain: string, aad: string): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([nonce, body, cipher.getAuthTag()]).toString("base64");
}

/** Throws when the value was tampered with, belongs to another row, or the key is not the one it was sealed with. */
export function openSecret(key: Uint8Array, stored: string, aad: string): string {
  if (!isSealed(stored)) throw new Error("secret is not sealed");
  const raw = Buffer.from(stored.slice(PREFIX.length), "base64");
  if (raw.length < NONCE_BYTES + TAG_BYTES) throw new Error("sealed secret is too short");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, NONCE_BYTES));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
  return Buffer.concat([decipher.update(raw.subarray(NONCE_BYTES, raw.length - TAG_BYTES)), decipher.final()]).toString("utf8");
}

function parseKey(hex: string, where: string): Buffer {
  const v = hex.trim();
  if (!KEY_HEX.test(v)) throw new Error(`${where} must be 64 hex characters (a 32-byte key)`);
  return Buffer.from(v, "hex");
}

const errorCode = (err: unknown): unknown => (err instanceof Error && "code" in err ? err.code : undefined);

/** The webhook key from the environment, or from (and on first start into) a file beside the database. */
export function loadWebhookKey(env: Record<string, string | undefined>, dbPath: string): Buffer {
  const fromEnv = env.WEBHOOK_ENCRYPTION_KEY?.trim();
  if (fromEnv) return parseKey(fromEnv, "WEBHOOK_ENCRYPTION_KEY");
  const file = env.WEBHOOK_KEY_FILE || join(dirname(dbPath), "webhook.key");
  const read = () => parseKey(readFileSync(file, "utf8"), file);
  try {
    return read();
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
  }
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(file, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (errorCode(err) !== "EEXIST") throw err; // another process created it first
  }
  return read();
}
