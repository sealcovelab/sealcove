import { bytesToHex, hexToBytes, utf8ToBytes, randomBytes, concatBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";

export type Hex = `0x${string}`;

export const toHex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;
export const fromHex = (h: string): Uint8Array => hexToBytes(h.startsWith("0x") ? h.slice(2) : h);
export const utf8 = (s: string): Uint8Array => utf8ToBytes(s);
export const fromUtf8 = (b: Uint8Array): string => new TextDecoder().decode(b);
export const random = (n: number): Uint8Array => randomBytes(n);
export const randomHex = (n: number): Hex => toHex(randomBytes(n));
export const concat = concatBytes;
export const sha256Hex = (data: Uint8Array | string): Hex =>
  toHex(sha256(typeof data === "string" ? utf8ToBytes(data) : data));

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function toBase64(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += B64[n >> 18]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + B64[n & 63]!;
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i]! << 16;
    out += B64[n >> 18]! + B64[(n >> 12) & 63]! + "==";
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += B64[n >> 18]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + "=";
  }
  return out;
}

export function fromBase64(s: string): Uint8Array {
  const clean = s.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (/[^A-Za-z0-9+/]/.test(clean)) throw new Error("invalid base64");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let o = 0;
  let buf = 0;
  let bits = 0;
  for (const ch of clean) {
    buf = (buf << 6) | B64.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (buf >> bits) & 0xff;
    }
  }
  return out.subarray(0, o);
}

export const toBase64Url = (b: Uint8Array): string =>
  toBase64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const isHex = (v: unknown, bytes?: number): v is Hex =>
  typeof v === "string" &&
  /^0x[0-9a-fA-F]*$/.test(v) &&
  v.length % 2 === 0 &&
  (bytes === undefined || v.length === 2 + bytes * 2);
