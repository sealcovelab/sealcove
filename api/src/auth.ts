import type { Database } from "bun:sqlite";
import { generateSiweNonce, parseSiweMessage } from "viem/siwe";
import { getAddress, isAddress, type Address } from "viem";
import { type Hex, isHex, randomHex, sha256Hex } from "@sealcove/core";
import type { EscrowChain } from "./chain.ts";
import { HttpError, MAX_SIGNATURE_BYTES, bad, str } from "./http.ts";

export const SIWE_STATEMENT = "Sign in to SeaLCove. This does not send a transaction or cost anything.";
export const SESSION_COOKIE = "sc_session";
export const SESSION_SECONDS = 7 * 24 * 3600;
const NONCE_SECONDS = 600;
const CLOCK_SKEW_SECONDS = 60;

export interface AuthDeps {
  db: Database;
  chain: EscrowChain;
  chainId: number;
  /** Hosts a sign-in message may name as its domain (see `siweHosts`). */
  hosts: string[];
  now: () => number;
}

export function issueNonce(d: AuthDeps): string {
  const now = d.now();
  d.db.query("DELETE FROM nonces WHERE created_at < ?").run(now - NONCE_SECONDS);
  d.db.query("DELETE FROM sessions WHERE expires_at <= ?").run(now);
  const nonce = generateSiweNonce();
  d.db.query("INSERT INTO nonces (nonce, created_at) VALUES (?, ?)").run(nonce, now);
  return nonce;
}

const unauthorized = (msg: string): HttpError => new HttpError(401, msg);

export async function signIn(d: AuthDeps, body: Record<string, unknown>, host: string): Promise<{ address: Address; token: string }> {
  const message = str(body.message, "message", 1, 4000);
  if (!isHex(body.signature) || body.signature.length < 132 || body.signature.length > 2 + 2 * MAX_SIGNATURE_BYTES) {
    throw bad(`signature must be 0x hex of at most ${MAX_SIGNATURE_BYTES} bytes`);
  }
  const signature = body.signature as Hex;

  host = host.toLowerCase();
  if (!d.hosts.includes(host)) throw unauthorized(`signing in is not available on ${host}`);
  const m = parseSiweMessage(message);
  const now = d.now();
  if (!m.address || !isAddress(m.address, { strict: false })) throw unauthorized("sign-in message has no valid address");
  if (m.domain?.toLowerCase() !== host) throw unauthorized(`sign-in message domain must be ${host}`);
  if (m.chainId !== d.chainId) throw unauthorized(`sign-in message chain must be ${d.chainId}`);
  if (m.statement !== SIWE_STATEMENT) throw unauthorized("sign-in message statement is not the SeaLCove statement");
  if (m.version !== "1") throw unauthorized("sign-in message version must be 1");
  let uriHost: string | null = null;
  try {
    uriHost = m.uri ? new URL(m.uri).host : null;
  } catch {
    uriHost = null;
  }
  if (uriHost?.toLowerCase() !== host) throw unauthorized(`sign-in message uri must be on ${host}`);
  if (!m.nonce) throw unauthorized("sign-in message has no nonce");
  const issued = m.issuedAt ? Math.floor(m.issuedAt.getTime() / 1000) : NaN;
  if (!(issued >= now - NONCE_SECONDS && issued <= now + CLOCK_SKEW_SECONDS)) {
    throw unauthorized("sign-in message must be issued within the last 10 minutes");
  }
  if (m.expirationTime && m.expirationTime.getTime() / 1000 <= now) throw unauthorized("sign-in message expired");
  if (m.notBefore && m.notBefore.getTime() / 1000 > now + CLOCK_SKEW_SECONDS) throw unauthorized("sign-in message not yet valid");

  // Single use: burn the nonce before checking the signature, so a failed attempt cannot be retried with it.
  const used = d.db
    .query("UPDATE nonces SET used_at = ? WHERE nonce = ? AND used_at IS NULL AND created_at >= ?")
    .run(now, m.nonce, now - NONCE_SECONDS);
  if (used.changes !== 1) throw unauthorized("sign-in nonce is unknown, expired or already used");

  const address = getAddress(m.address);
  const ok = await d.chain.verifySiwe({ message, signature, address, domain: host, nonce: m.nonce, chainId: d.chainId });
  if (!ok) throw unauthorized("sign-in signature is not valid for this address");

  const token = randomHex(32).slice(2);
  d.db
    .query("INSERT INTO sessions (token_hash, address, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .run(sha256Hex(token), address, now, now + SESSION_SECONDS);
  return { address, token };
}

export function sessionToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim() || null;
  const cookie = req.headers.get("cookie");
  if (!cookie) return null;
  for (const part of cookie.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === SESSION_COOKIE) return v.join("=") || null;
  }
  return null;
}

export function sessionAddress(d: AuthDeps, req: Request): Address | null {
  const token = sessionToken(req);
  if (!token || token.length > 128) return null;
  const row = d.db
    .query<{ address: string }, [string, number]>("SELECT address FROM sessions WHERE token_hash = ? AND expires_at > ?")
    .get(sha256Hex(token), d.now());
  return row ? getAddress(row.address) : null;
}

export function logout(d: AuthDeps, req: Request): void {
  const token = sessionToken(req);
  if (token) d.db.query("DELETE FROM sessions WHERE token_hash = ?").run(sha256Hex(token));
}

export function sessionCookie(token: string, secure: boolean, maxAge = SESSION_SECONDS): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}
