import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { rotateWebhookKey } from "../src/notify.ts";
import { isSealed, loadWebhookKey, openSecret, sealSecret } from "../src/secretbox.ts";

setDefaultTimeout(120_000); // each test starts `bun` once or twice

const SCRIPT = join(import.meta.dir, "../../scripts/ops/rotate-webhook-key.ts");
const ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

/** A database with one webhook sealed under a key file the first start would have created. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "rotate-key-"));
  const dbPath = join(dir, "sealcove.db");
  const key = loadWebhookKey({}, dbPath);
  const db = openDb(dbPath);
  db.query("INSERT INTO webhooks (address, url, secret, active, created_at, failures) VALUES (?1, 'https://hooks.example.com/h', ?2, 1, 1, 0)").run(ADDRESS, sealSecret(key, "whsec_live", ADDRESS));
  db.close();
  return { dir, dbPath, keyFile: join(dir, "webhook.key"), key };
}

function run(dbPath: string, extra: string[] = [], env: Record<string, string> = {}) {
  const clean = { ...process.env } as Record<string, string | undefined>;
  delete clean.WEBHOOK_ENCRYPTION_KEY;
  delete clean.WEBHOOK_KEY_FILE;
  const r = Bun.spawnSync(["bun", SCRIPT, "--db", dbPath, ...extra], { env: { ...clean, ...env } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const secretOf = (dbPath: string) => {
  const db = openDb(dbPath);
  const s = db.query<{ secret: string }, []>("SELECT secret FROM webhooks").get()!.secret;
  db.close();
  return s;
};

describe("rotate-webhook-key.ts", () => {
  test("--dry-run only checks", () => {
    const s = setup();
    const before = secretOf(s.dbPath);
    const r = run(s.dbPath, ["--dry-run"]);
    expect({ code: r.code, out: r.out.trim() }).toEqual({ code: 0, out: "dry run: all 1 webhook(s) open with the current key; nothing changed" });
    expect(secretOf(s.dbPath)).toBe(before);
    expect(existsSync(`${s.keyFile}.new`)).toBe(false);
  });

  test("rotates: the database opens with the new key, the old key is kept as .old, the file stays private", () => {
    const s = setup();
    const r = run(s.dbPath);
    expect(r.code).toBe(0);
    expect(r.out).toContain("rotated 1 webhook(s)");
    const fresh = loadWebhookKey({}, s.dbPath);
    expect(fresh.equals(s.key)).toBe(false);
    expect(openSecret(fresh, secretOf(s.dbPath), ADDRESS)).toBe("whsec_live");
    expect(() => openSecret(s.key, secretOf(s.dbPath), ADDRESS)).toThrow();
    expect(readFileSync(`${s.keyFile}.old`, "utf8").trim()).toBe(s.key.toString("hex"));
    expect(statSync(s.keyFile).mode & 0o777).toBe(0o600);
    expect(existsSync(`${s.keyFile}.new`)).toBe(false);
    // and again, from the new key
    expect(run(s.dbPath).code).toBe(0);
  });

  test("a key file that does not belong to the database changes nothing", () => {
    const s = setup();
    writeFileSync(s.keyFile, `${"cd".repeat(32)}\n`);
    const before = secretOf(s.dbPath);
    const r = run(s.dbPath);
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not open with");
    expect(secretOf(s.dbPath)).toBe(before);
    expect(existsSync(`${s.keyFile}.new`)).toBe(false);
  });

  test("a key from the environment cannot be rotated here", () => {
    const s = setup();
    const r = run(s.dbPath, [], { WEBHOOK_ENCRYPTION_KEY: "ab".repeat(32) });
    expect(r.code).toBe(1);
    expect(r.err).toContain("WEBHOOK_ENCRYPTION_KEY");
  });

  test("an interrupted rotation (database updated, key file not yet swapped) is finished by running it again", () => {
    const s = setup();
    const next = Buffer.alloc(32, 5);
    const db = openDb(s.dbPath);
    rotateWebhookKey(db, s.key, next);
    db.close();
    writeFileSync(`${s.keyFile}.new`, `${next.toString("hex")}\n`, { mode: 0o600 });
    const r = run(s.dbPath);
    expect(r.code).toBe(0);
    expect(r.out).toContain("finished an interrupted rotation");
    expect(loadWebhookKey({}, s.dbPath).equals(next)).toBe(true);
    expect(readFileSync(`${s.keyFile}.old`, "utf8").trim()).toBe(s.key.toString("hex"));
    expect(isSealed(secretOf(s.dbPath))).toBe(true);
  });

  test("a stray .new beside an unrotated database is reported, not used", () => {
    const s = setup();
    writeFileSync(`${s.keyFile}.new`, `${"ef".repeat(32)}\n`, { mode: 0o600 });
    const before = secretOf(s.dbPath);
    const r = run(s.dbPath);
    expect(r.code).toBe(1);
    expect(r.err).toContain("exists from an earlier run");
    expect(secretOf(s.dbPath)).toBe(before);
    expect(loadWebhookKey({}, s.dbPath).equals(s.key)).toBe(true);
  });
});
