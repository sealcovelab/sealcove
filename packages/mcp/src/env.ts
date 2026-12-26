/** The environment variables the server and the `test` subcommand read in the same way. */
import { readFileSync } from "node:fs";
import type { Hex } from "@sealcove/core";

export function parseKey(raw: string): Hex {
  const hex = raw.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("the SeaLCove private key must be 32 bytes of hex");
  return `0x${hex.toLowerCase()}`;
}

export function loadKey(): Hex {
  const file = process.env.SEALCOVE_KEY_FILE;
  const raw = file ? readFileSync(file, "utf8") : process.env.SEALCOVE_PRIVATE_KEY;
  if (!raw) throw new Error("set SEALCOVE_KEY_FILE (path to a file holding the private key) or SEALCOVE_PRIVATE_KEY");
  return parseKey(raw);
}

/** The optional second secret of the sealing keys, from a file like the wallet key. */
export function loadRecoveryCode(): string | undefined {
  const file = process.env.SEALCOVE_RECOVERY_CODE_FILE?.trim();
  return file ? readFileSync(file, "utf8").trim() : undefined;
}

export const serverUrl = (): string => process.env.SEALCOVE_URL?.trim() || "http://localhost:8787";
