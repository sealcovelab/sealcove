import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { ERC8004 } from "@sealcove/core";
import { assertEscrowSettings } from "../src/chain.ts";
import { settingsFromEnv } from "../src/config.ts";
import { openDb } from "../src/db.ts";

const RELAYER = "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6";
const VERIFIER = "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356";
const ARBITER = privateKeyToAccount("0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e").address;
const ESCROW = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const base = { RELAYER_PRIVATE_KEY: RELAYER, ESCROW_ADDRESS: ESCROW, ARBITER_ADDRESS: ARBITER };

describe("environment", () => {
  test("arbiter is required; the arbiter, verifier and relayer are three different wallets", () => {
    expect(() => settingsFromEnv({ RELAYER_PRIVATE_KEY: RELAYER, ESCROW_ADDRESS: ESCROW })).toThrow(/ARBITER_ADDRESS is required/);
    expect(() => settingsFromEnv({ ...base, ARBITER_ADDRESS: "nope" })).toThrow(/ARBITER_ADDRESS must be an address/);
    expect(() => settingsFromEnv({ ...base, ARBITER_ADDRESS: privateKeyToAccount(RELAYER).address })).toThrow(/arbiter.*relayer/i);
    expect(() => settingsFromEnv({ ...base, VERIFIER_PRIVATE_KEY: RELAYER })).toThrow(/verifier.*relayer/i);
    expect(() => settingsFromEnv({ ...base, VERIFIER_PRIVATE_KEY: "0x1234" })).toThrow(/32-byte/);
    const verifierAsArbiter = privateKeyToAccount(VERIFIER).address;
    expect(() => settingsFromEnv({ ...base, ARBITER_ADDRESS: verifierAsArbiter, VERIFIER_PRIVATE_KEY: VERIFIER })).toThrow(/verifier.*arbiter/i);
  });

  test("the verifier key sets the verifier address; without it auto-release is off", () => {
    const none = settingsFromEnv(base);
    expect(none.config.verifier).toBeNull();
    expect(none.verifierPrivateKey).toBeNull();
    const withKey = settingsFromEnv({ ...base, VERIFIER_PRIVATE_KEY: VERIFIER });
    expect(withKey.config.verifier).toBe(privateKeyToAccount(VERIFIER).address);
    expect(withKey.verifierPrivateKey).toBe(VERIFIER);
    expect(withKey.config.arbiter).toBe(ARBITER);
  });

  test("reputation defaults to on with the mainnet registries; the switch and the public URL parse", () => {
    const s = settingsFromEnv(base);
    expect(s.config.reputation).toEqual({ enabled: true, identityRegistry: ERC8004.identityRegistry, reputationRegistry: ERC8004.reputationRegistry });
    expect(settingsFromEnv({ ...base, REPUTATION_ENABLED: "0" }).config.reputation.enabled).toBe(false);
    expect(settingsFromEnv({ ...base, REPUTATION_ENABLED: "on" }).config.reputation.enabled).toBe(true);
    expect(() => settingsFromEnv({ ...base, REPUTATION_ENABLED: "maybe" })).toThrow(/REPUTATION_ENABLED/);
    expect(settingsFromEnv({ ...base, IDENTITY_REGISTRY_ADDRESS: ESCROW }).config.reputation.identityRegistry).toBe(ESCROW);
    expect(s.config.publicUrl).toBe("http://127.0.0.1:8787");
    expect(settingsFromEnv({ ...base, PORT: "9000", PUBLIC_URL: "https://sealcove.example//" }).config.publicUrl).toBe("https://sealcove.example");
    expect(s.syncIntervalSeconds).toBe(60);
    expect(s.notifyIntervalSeconds).toBe(5);
    expect(settingsFromEnv({ ...base, NOTIFY_INTERVAL_SECONDS: "0" }).notifyIntervalSeconds).toBe(0);
    expect(() => settingsFromEnv({ ...base, NOTIFY_INTERVAL_SECONDS: "1.5" })).toThrow(/NOTIFY_INTERVAL_SECONDS/);
    expect(() => settingsFromEnv({ ...base, SYNC_INTERVAL_SECONDS: "-1" })).toThrow(/SYNC_INTERVAL_SECONDS/);
  });

  test("the holder-utility token is off without TOKEN_ADDRESS and otherwise needs a symbol; the knobs have defaults", () => {
    const TOKEN = "0x1111111111111111111111111111111111111111";
    // Everything else is ignored while no address is set.
    expect(settingsFromEnv({ ...base, TOKEN_SYMBOL: "SEAL", TOKEN_HOLDER_MIN: "nonsense" }).config.token).toBeNull();
    expect(() => settingsFromEnv({ ...base, TOKEN_ADDRESS: TOKEN })).toThrow(/TOKEN_SYMBOL is required/);
    expect(() => settingsFromEnv({ ...base, TOKEN_ADDRESS: TOKEN, TOKEN_SYMBOL: "seal" })).toThrow(/TOKEN_SYMBOL must be/);
    expect(() => settingsFromEnv({ ...base, TOKEN_ADDRESS: TOKEN, TOKEN_SYMBOL: "S" })).toThrow(/TOKEN_SYMBOL must be/);
    expect(() => settingsFromEnv({ ...base, TOKEN_ADDRESS: TOKEN, TOKEN_SYMBOL: "A".repeat(13) })).toThrow(/TOKEN_SYMBOL must be/);
    expect(() => settingsFromEnv({ ...base, TOKEN_ADDRESS: "nope", TOKEN_SYMBOL: "SEAL" })).toThrow(/TOKEN_ADDRESS must be an address/);
    expect(settingsFromEnv({ ...base, TOKEN_ADDRESS: TOKEN, TOKEN_SYMBOL: "SEAL" }).config.token).toEqual({
      address: TOKEN,
      symbol: "SEAL",
      holderMin: 1_000_000,
      firstLookMinutes: 30,
      limitMultiplier: 3,
      balanceCacheSeconds: 300,
    });
    const tuned = settingsFromEnv({
      ...base,
      TOKEN_ADDRESS: TOKEN,
      TOKEN_SYMBOL: "SEAL2",
      TOKEN_HOLDER_MIN: "250000",
      FIRST_LOOK_MINUTES: "0",
      HOLDER_LIMIT_MULTIPLIER: "5",
      TOKEN_BALANCE_CACHE_SECONDS: "60",
    }).config.token;
    expect(tuned).toMatchObject({ holderMin: 250_000, firstLookMinutes: 0, limitMultiplier: 5, balanceCacheSeconds: 60 });
    for (const bad of ["TOKEN_HOLDER_MIN", "HOLDER_LIMIT_MULTIPLIER"]) {
      expect(() => settingsFromEnv({ ...base, TOKEN_ADDRESS: TOKEN, TOKEN_SYMBOL: "SEAL", [bad]: "0" })).toThrow(new RegExp(bad));
    }
    for (const bad of ["FIRST_LOOK_MINUTES", "TOKEN_BALANCE_CACHE_SECONDS", "TOKEN_HOLDER_MIN"]) {
      expect(() => settingsFromEnv({ ...base, TOKEN_ADDRESS: TOKEN, TOKEN_SYMBOL: "SEAL", [bad]: "1.5" })).toThrow(new RegExp(bad));
    }
  });

  test("a configured arbiter or verifier that the escrow does not name fails at boot", () => {
    const onChain = { arbiter: ARBITER, verifier: privateKeyToAccount(VERIFIER).address };
    expect(() => assertEscrowSettings(onChain, { arbiter: ARBITER, verifier: onChain.verifier })).not.toThrow();
    expect(() => assertEscrowSettings(onChain, { arbiter: ARBITER, verifier: null })).not.toThrow();
    expect(() => assertEscrowSettings(onChain, { arbiter: onChain.verifier, verifier: null })).toThrow(/not the escrow's arbiter/);
    expect(() => assertEscrowSettings(onChain, { arbiter: ARBITER, verifier: ESCROW })).toThrow(/not the escrow's verifier/);
  });
});

describe("database file", () => {
  test("a v1 database is refused; a v2 one reopens cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "sealcove-db-"));
    try {
      const v1 = join(dir, "v1.db");
      const old = new Database(v1, { create: true });
      old.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY); PRAGMA user_version = 1");
      old.close();
      expect(() => openDb(v1)).toThrow(/fresh DB_PATH/);

      const v2 = join(dir, "v2.db");
      openDb(v2).close();
      const again = openDb(v2);
      expect(again.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM tasks").get()!.n).toBe(0);
      expect(again.query<{ application_id: number }, []>("PRAGMA application_id").get()!.application_id).toBe(0x53433032);
      again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("TEAM_TEST_WALLETS: empty is off; addresses are validated, checksummed and de-duplicated case-insensitively", () => {
    expect(settingsFromEnv(base).config.teamTestWallets).toEqual([]);
    expect(settingsFromEnv({ ...base, TEAM_TEST_WALLETS: " , " }).config.teamTestWallets).toEqual([]);
    const lower = ESCROW.toLowerCase();
    expect(settingsFromEnv({ ...base, TEAM_TEST_WALLETS: `${lower}, ${ESCROW},${ARBITER}` }).config.teamTestWallets).toEqual([ESCROW, ARBITER]);
    expect(() => settingsFromEnv({ ...base, TEAM_TEST_WALLETS: `${ESCROW},0x123` })).toThrow(/TEAM_TEST_WALLETS/);
  });
});
