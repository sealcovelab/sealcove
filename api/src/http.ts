import { getAddress, isAddress, type Address } from "viem";
import { type Hex, isHex, normUsdg, parseUsdg } from "@sealcove/core";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers?: Record<string, string>,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

export const bad = (msg: string): HttpError => new HttpError(400, msg);
export const conflict = (msg: string): HttpError => new HttpError(409, msg);
export const forbidden = (msg: string): HttpError => new HttpError(403, msg);
export const notFound = (msg: string = "not found"): HttpError => new HttpError(404, msg);
export const unprocessable = (msg: string): HttpError => new HttpError(422, msg);

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

/** Cap on a JSON body: one 600 KB box plus small fields (a v2 box adds ~2 KB; PQ public keys ~2.4 KB each). */
export const MAX_BODY_BYTES = 900 * 1024;
/** Dispute and response bodies carry evidence (brief + delivery + reason) sealed to the arbiter, so they may be larger. */
export const MAX_EVIDENCE_BODY_BYTES = 1800 * 1024;

/** What the HTTP server must accept at most; each route then applies its own, smaller cap. */
export const MAX_REQUEST_BYTES = MAX_EVIDENCE_BODY_BYTES;
/** Bodies without a sealed box: sign-in, requests, signatures, keys. A SIWE message is at most 4000 characters. */
export const MAX_SMALL_BODY_BYTES = 16 * 1024;
/** The longest signature accepted: a 65-byte ECDSA signature is 65 bytes; contract wallets (ERC-1271/6492) wrap more. */
export const MAX_SIGNATURE_BYTES = 4096;

/** Reads a request body as text, refusing it (413) as soon as it passes `maxBytes`, whatever `Content-Length` claimed. */
async function readBounded(req: Request, maxBytes: number): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new HttpError(413, "request body too large");
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError(413, "request body too large");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks));
}

export async function readJson(req: Request, maxBytes: number = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const text = await readBounded(req, maxBytes);
  if (!text) return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw bad("body must be JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("body must be a JSON object");
  return body as Record<string, unknown>;
}

// ---- field validators: each returns the typed value or throws 400 ----

export function str(v: unknown, field: string, min: number, max: number): string {
  if (typeof v !== "string") throw bad(`${field} must be a string`);
  if (v.length < min || v.length > max) throw bad(`${field} must be ${min}–${max} characters`);
  // Control characters other than tab/newline have no place in public text.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) throw bad(`${field} contains control characters`);
  return v;
}

export function hex(v: unknown, field: string, bytes: number): Hex {
  if (!isHex(v, bytes)) throw bad(`${field} must be ${bytes}-byte 0x hex`);
  return v.toLowerCase() as Hex;
}

export function address(v: unknown, field: string): Address {
  if (typeof v !== "string" || !isAddress(v, { strict: false })) throw bad(`${field} must be an address`);
  return getAddress(v);
}

export function int(v: unknown, field: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw bad(`${field} must be an integer ${min}–${max}`);
  return v;
}

export function bool(v: unknown, field: string): boolean {
  if (typeof v !== "boolean") throw bad(`${field} must be true or false`);
  return v;
}

/** An EIP-712 signature: 65-byte ECDSA, or longer (up to `MAX_SIGNATURE_BYTES`) for contract wallets (ERC-1271). */
export function signature(v: unknown, field: string = "signature"): Hex {
  if (typeof v !== "string" || v.length > 2 + 2 * MAX_SIGNATURE_BYTES || !/^0x[0-9a-fA-F]{130,}$/.test(v)) {
    throw bad(`${field} must be 0x hex of at most ${MAX_SIGNATURE_BYTES} bytes`);
  }
  return v.toLowerCase() as Hex;
}

export function oneOf<T extends string>(v: unknown, field: string, values: readonly T[]): T {
  if (typeof v !== "string" || !values.includes(v as T)) throw bad(`${field} must be one of ${values.join(", ")}`);
  return v as T;
}

export function usdgAtomic(v: unknown, field: string): bigint {
  if (typeof v !== "string") throw bad(`${field} must be a decimal string`);
  try {
    return parseUsdg(normUsdg(v));
  } catch {
    throw bad(`${field} must be a USDG amount with at most 6 decimals`);
  }
}
