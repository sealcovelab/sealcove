/**
 * Replaces the key that seals webhook signing secrets in the database: every secret is opened with the current key and
 * sealed again under a new one, then the key file is swapped.
 *
 *   systemctl stop sealcove-api
 *   bun scripts/ops/rotate-webhook-key.ts [--db PATH] [--dry-run]
 *   systemctl start sealcove-api
 *
 * --db        the database (default DB_PATH, else data/sealcove.db). The key file is WEBHOOK_KEY_FILE, else webhook.key
 *             beside the database. A key that comes from WEBHOOK_ENCRYPTION_KEY cannot be rotated here (there is no file to
 *             replace): unset it, put the key in the file and rotate that.
 * --dry-run   only checks that every secret opens with the current key; changes nothing.
 *
 * Safe to interrupt: the new key is written to <file>.new first, the database is updated in one transaction, and only then
 * is the old key moved to <file>.old and the new one put in place. Running it again finishes a half-done rotation. Delete
 * <file>.old once the API runs well on the new key (it is the only way back).
 */
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { rotateWebhookKey } from "../../api/src/notify.ts";
import { isSealed, loadWebhookKey, openSecret } from "../../api/src/secretbox.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const dbFlag = args.indexOf("--db");
const dbPath: string = (dbFlag >= 0 ? args[dbFlag + 1] : process.env.DB_PATH) || "data/sealcove.db";
const die = (msg: string): never => {
  console.error(`rotate-webhook-key: ${msg}`);
  process.exit(1);
};
if (!existsSync(dbPath)) die(`database not found: ${dbPath}`);
if (process.env.WEBHOOK_ENCRYPTION_KEY?.trim()) die("the key comes from WEBHOOK_ENCRYPTION_KEY: unset it, move the key into the key file and rotate that");

const keyFile = process.env.WEBHOOK_KEY_FILE || join(dirname(dbPath), "webhook.key");
if (!existsSync(keyFile)) die(`no key file at ${keyFile}: nothing to rotate`);
const oldKey = loadWebhookKey({ WEBHOOK_KEY_FILE: keyFile }, dbPath);
const db = new Database(dbPath, { strict: true });
db.exec("PRAGMA busy_timeout = 5000");

const opensWith = (key: Uint8Array): boolean => {
  const rows = db.query<{ address: string; secret: string; prev_secret: string | null }, []>("SELECT address, secret, prev_secret FROM webhooks").all();
  try {
    for (const r of rows) for (const s of [r.secret, r.prev_secret]) if (s !== null && isSealed(s)) openSecret(key, s, r.address);
    return true;
  } catch {
    return false;
  }
};
const count = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM webhooks").get()!.n;

const pending = `${keyFile}.new`;
if (existsSync(pending)) {
  // an earlier run stopped between the database update and the file swap
  const newKey = loadWebhookKey({ WEBHOOK_KEY_FILE: pending }, dbPath);
  if (opensWith(newKey) && !opensWith(oldKey)) {
    if (dryRun) die("a half-done rotation is waiting: run without --dry-run to finish it");
    renameSync(keyFile, `${keyFile}.old`);
    renameSync(pending, keyFile);
    console.log(`finished an interrupted rotation: ${keyFile} is the new key, the previous one is ${keyFile}.old`);
    process.exit(0);
  }
  die(`${pending} exists from an earlier run but the database does not match it; check by hand (the database still opens with ${keyFile}: ${opensWith(oldKey)})`);
}

if (!opensWith(oldKey)) die(`some secret does not open with ${keyFile}: the wrong key file or database (nothing was changed)`);
if (dryRun) {
  console.log(`dry run: all ${count} webhook(s) open with the current key; nothing changed`);
  process.exit(0);
}

const newKey = randomBytes(32);
writeFileSync(pending, `${newKey.toString("hex")}\n`, { flag: "wx", mode: 0o600 });
try {
  const n = rotateWebhookKey(db, oldKey, newKey);
  renameSync(keyFile, `${keyFile}.old`);
  renameSync(pending, keyFile);
  chmodSync(keyFile, 0o600);
  console.log(`rotated ${n} webhook(s). New key: ${keyFile}. Previous key: ${keyFile}.old (delete it once the API runs well). Start the API now.`);
} catch (err) {
  if (existsSync(pending) && opensWith(oldKey)) unlinkSync(pending); // the database is unchanged: drop the unused key
  die(`failed, database unchanged: ${err instanceof Error ? err.message : String(err)}`);
}
