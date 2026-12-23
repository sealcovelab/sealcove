import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "@sealcove/core";
import { fileKeyPins } from "../src/pins.ts";

const OWNER = "0x00000000000000000000000000000000000000A1" as const;
const PIN = { key: `0x${"aa".repeat(32)}` as Hex, keyPq: `0x${"bb".repeat(1216)}` as Hex };

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sealcove-pins-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("file key pins", () => {
  test("pins survive a restart, are private to the owner, and can be removed", () => {
    const path = join(tmp(), "nested", "key-pins.json");
    const first = fileKeyPins(path);
    expect(first.get(OWNER)).toBeNull();
    first.set(OWNER, PIN);
    expect(statSync(path).mode & 0o777).toBe(0o600);

    const second = fileKeyPins(path); // a new process
    expect(second.get(OWNER)).toEqual(PIN);
    expect(second.get(OWNER.toLowerCase() as typeof OWNER)).toEqual(PIN); // addresses are case-insensitive

    second.delete(OWNER);
    expect(fileKeyPins(path).get(OWNER)).toBeNull();
  });

  test("a pin without a post-quantum key is stored as such", () => {
    const path = join(tmp(), "key-pins.json");
    fileKeyPins(path).set(OWNER, { key: PIN.key, keyPq: null });
    expect(fileKeyPins(path).get(OWNER)).toEqual({ key: PIN.key, keyPq: null });
  });

  test("a damaged pin file stops the server instead of silently dropping the pins", () => {
    const path = join(tmp(), "key-pins.json");
    writeFileSync(path, "{ not json");
    expect(() => fileKeyPins(path)).toThrow();
    writeFileSync(path, JSON.stringify({ [OWNER]: { key: "0x12", keyPq: null } }));
    expect(() => fileKeyPins(path)).toThrow(/malformed/);
    writeFileSync(path, "[]");
    expect(() => fileKeyPins(path)).toThrow(/not a key pin file/);
  });

  test("a file that cannot be written does not stop the server: the pin lasts for the process", () => {
    const notADirectory = join(tmp(), "file");
    writeFileSync(notADirectory, "x"); // a parent that is a file cannot be created into, even by root
    const path = join(notADirectory, "key-pins.json");
    const pins = fileKeyPins(path);
    pins.set(OWNER, PIN);
    expect(pins.get(OWNER)).toEqual(PIN);
    expect(existsSync(path)).toBe(false);
  });
});
