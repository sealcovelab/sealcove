import type { KeyPin, KeyPinStore } from "@sealcove/core";

/**
 * The sealing keys this browser has accepted for each counterparty (the first time it sealed to or checked them). A key
 * that later differs, or that lost its post-quantum half, is refused until the pins are reset: see `checkKeyBinding`.
 */
const KEY = "sealcove:keypins:v1";

type Stored = Record<string, KeyPin>;

function read(): Stored {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Stored) : {};
  } catch {
    return {};
  }
}

const write = (pins: Stored): void => localStorage.setItem(KEY, JSON.stringify(pins));

export const browserKeyPins: KeyPinStore = {
  get: (owner) => read()[owner.toLowerCase()] ?? null,
  set: (owner, pin) => write({ ...read(), [owner.toLowerCase()]: pin }),
  delete: (owner) => {
    const { [owner.toLowerCase()]: _gone, ...rest } = read();
    write(rest);
  },
};

export const countKeyPins = (): number => Object.keys(read()).length;

export const clearKeyPins = (): void => localStorage.removeItem(KEY);
