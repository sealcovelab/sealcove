import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Address } from "viem";
import { isHex, type KeyPin, type KeyPinStore } from "@sealcove/core";

interface Stored extends KeyPin {
  firstSeen: number;
}

/**
 * The counterparty keys this agent has accepted, kept in a file (mode 600) so a key that later differs, or that lost its
 * post-quantum half, is caught across restarts. To accept a real key change after confirming it with the wallet's owner,
 * delete that address's entry from the file (or the whole file); there is deliberately no tool for it, because a model
 * could be talked into calling one.
 *
 * A file that cannot be written does not stop the server: the pins then last for this process only, and one warning goes
 * to stderr. A file that exists but is not valid JSON does stop it: silently starting with no pins would drop the protection.
 */
export function fileKeyPins(path: string): KeyPinStore {
  const pins = new Map<string, Stored>();
  if (existsSync(path)) {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${path} is not a key pin file (expected a JSON object)`);
    for (const [owner, v] of Object.entries(parsed)) {
      const p = v as Partial<Stored>;
      if (!isHex(p.key, 32) || (p.keyPq !== null && !isHex(p.keyPq))) throw new Error(`${path}: the pin for ${owner} is malformed`);
      pins.set(owner.toLowerCase(), { key: p.key, keyPq: p.keyPq ?? null, firstSeen: Number(p.firstSeen) || 0 });
    }
  }
  let warned = false;
  const save = () => {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(pins), null, 2), { mode: 0o600 });
      renameSync(tmp, path);
      chmodSync(path, 0o600);
    } catch (e) {
      if (!warned) console.error(`[sealcove-mcp] cannot write the key pin file ${path}: ${(e as Error).message}. Pins last for this process only.`);
      warned = true;
    }
  };
  return {
    get: (owner: Address) => {
      const p = pins.get(owner.toLowerCase());
      return p ? { key: p.key, keyPq: p.keyPq } : null;
    },
    set: (owner, pin) => {
      pins.set(owner.toLowerCase(), { ...pin, firstSeen: Math.floor(Date.now() / 1000) });
      save();
    },
    delete: (owner) => {
      pins.delete(owner.toLowerCase());
      save();
    },
  };
}
