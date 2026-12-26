import { getAddress, parseSignature, isAddressEqual, type Address } from "viem";
import { type Hex, fromBase64, fromUtf8, toBase64, utf8, isHex } from "./bytes.ts";
import { NETWORK } from "./chain.ts";
import { agreementIdOf, ZERO_ADDRESS } from "./escrow.ts";

export const X402_VERSION = 2;
export const PAYMENT_HEADER = "PAYMENT-SIGNATURE";
export const LEGACY_PAYMENT_HEADER = "X-PAYMENT";
export const PAYMENT_REQUIRED_HEADER = "PAYMENT-REQUIRED";
export const PAYMENT_RESPONSE_HEADER = "PAYMENT-RESPONSE";

/**
 * The scheme of an escrow lock. It is SeaLCove's own, not x402's `exact`: the payer signs EIP-3009
 * `ReceiveWithAuthorization` over an agreement, which a generic x402 client cannot produce and must not try to.
 */
export const LOCK_SCHEME = "sealcove-escrow";

export interface OfferAgreement {
  id: Hex;
  payer: Address;
  payee: Address;
  amount: string;
  deadline: number;
  termsHash: Hex;
  salt: Hex;
  /** Seconds. */
  reviewWindow: number;
  arbiter: Address;
  /** `0x0` unless the task has auto-release. */
  verifier: Address;
}

export interface LockExtra {
  name: string;
  version: string;
  primaryType: "ReceiveWithAuthorization";
  agreement: OfferAgreement;
}

/** One entry of `accepts` in an x402 v2 offer. */
export interface PaymentRequirements<Extra = LockExtra> {
  scheme: string;
  network: typeof NETWORK;
  amount: string;
  asset: Address;
  payTo: Address;
  maxTimeoutSeconds: number;
  extra: Extra;
}

export interface ResourceInfo {
  url: string;
  description: string;
  mimeType: "application/json";
}

export interface PaymentRequired<Extra = LockExtra> {
  x402Version: typeof X402_VERSION;
  error?: string;
  resource: ResourceInfo;
  accepts: PaymentRequirements<Extra>[];
}

/** An EIP-3009 authorization: the message of both `TransferWithAuthorization` and `ReceiveWithAuthorization`. */
export interface ReceiveAuthorization {
  from: Address;
  to: Address;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: Hex;
}

export interface PaymentPayload {
  x402Version: typeof X402_VERSION;
  resource?: ResourceInfo;
  /** The `accepts` entry the client chose to pay. */
  accepted: PaymentRequirements<unknown>;
  payload: { signature: Hex; authorization: ReceiveAuthorization };
}

/** A decoded payment header. `scheme` and `network` come from `accepted`, or from the top level of the pre-0.5.0 shape. */
export interface DecodedPayment {
  scheme: string;
  network: string;
  payload: PaymentPayload["payload"];
}

export interface PaymentResponse {
  success: boolean;
  transaction: Hex;
  network: typeof NETWORK;
  payer: Address;
}

const encodeJson = (v: unknown): string => toBase64(utf8(JSON.stringify(v)));
function decodeJson<T>(header: string, what: string): T {
  try {
    return JSON.parse(fromUtf8(fromBase64(header.trim()))) as T;
  } catch {
    throw new Error(`malformed ${what} header`);
  }
}

export const encodePaymentHeader = (p: PaymentPayload): string => encodeJson(p);
export const encodePaymentRequired = (p: PaymentRequired<unknown>): string => encodeJson(p);
export const encodePaymentResponse = (p: PaymentResponse): string => encodeJson(p);
export const decodePaymentRequired = (h: string): PaymentRequired => decodeJson(h, PAYMENT_REQUIRED_HEADER);
export const decodePaymentResponse = (h: string): PaymentResponse => decodeJson(h, PAYMENT_RESPONSE_HEADER);

/** Decodes and shape-checks a client payment header. Field values are still untrusted: diff them against your record. */
export function decodePaymentHeader(header: string): DecodedPayment {
  const p = decodeJson<PaymentPayload & { scheme?: unknown; network?: unknown }>(header, PAYMENT_HEADER);
  const a = p?.payload?.authorization;
  // SDK and MCP 0.4.0 put `scheme` and `network` at the top level instead of under `accepted`.
  const scheme = p?.accepted?.scheme ?? p?.scheme;
  const network = p?.accepted?.network ?? p?.network;
  if (
    p?.x402Version !== X402_VERSION ||
    typeof scheme !== "string" ||
    network !== NETWORK ||
    !isHex(p.payload?.signature) ||
    !a ||
    !isHex(a.from, 20) ||
    !isHex(a.to, 20) ||
    !isHex(a.nonce, 32) ||
    ![a.value, a.validAfter, a.validBefore].every((n) => typeof n === "string" && /^\d+$/.test(n))
  ) {
    throw new Error("payment payload has the wrong shape");
  }
  return { scheme, network, payload: p.payload };
}

/** The typed data of a plain x402 `exact` payment on EVM: what any x402 client signs. */
export function transferAuthorizationTypedData(
  token: { address: Address; name: string; version: string },
  chainId: number,
  auth: ReceiveAuthorization,
) {
  const receive = receiveAuthorizationTypedData(token, chainId, auth);
  return {
    domain: receive.domain,
    types: { TransferWithAuthorization: receive.types.ReceiveWithAuthorization },
    primaryType: "TransferWithAuthorization" as const,
    message: receive.message,
  };
}

export function receiveAuthorizationTypedData(
  token: { address: Address; name: string; version: string },
  chainId: number,
  auth: ReceiveAuthorization,
) {
  return {
    domain: { name: token.name, version: token.version, chainId, verifyingContract: token.address },
    types: {
      ReceiveWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "ReceiveWithAuthorization" as const,
    message: {
      from: auth.from,
      to: auth.to,
      value: BigInt(auth.value),
      validAfter: BigInt(auth.validAfter),
      validBefore: BigInt(auth.validBefore),
      nonce: auth.nonce,
    },
  };
}

export function splitSignature(signature: Hex): { v: number; r: Hex; s: Hex } {
  const sig = parseSignature(signature);
  const v = sig.v !== undefined ? Number(sig.v) : 27 + (sig.yParity ?? 0);
  return { v: v < 27 ? v + 27 : v, r: sig.r, s: sig.s };
}

export interface LockExpectation {
  chainId: number;
  escrow: Address;
  usdg: { address: Address; name: string; version: string };
  payer: Address;
  payee: Address;
  amountAtomic: bigint;
  termsHash: Hex;
  capAtomic: bigint;
  /** Latest acceptable agreement deadline (unix seconds). */
  maxDeadline: number;
  /** Earliest acceptable agreement deadline (unix seconds). */
  minDeadline: number;
  /** The review window the task commits to, in hours. The offer must carry exactly `reviewWindowHours * 3600` seconds. */
  reviewWindowHours: number;
  /** Whether the task commits to verifier auto-release. */
  autoRelease: boolean;
  /** The arbiter the pilot publishes (`AppConfig.arbiter`). The offer must name exactly this address. */
  arbiter: Address;
  /** The verifier the pilot publishes (`AppConfig.verifier`); only consulted when `autoRelease` is set. */
  verifier: Address | null;
}

/**
 * The client-side guard: refuses to sign a lock unless the server's offer is exactly what this wallet agreed to.
 * Returns the offer's agreement once every field checks out.
 */
export function checkLockOffer(offer: PaymentRequirements, e: LockExpectation): OfferAgreement {
  const fail = (field: string, got: unknown, want: unknown): never => {
    throw new Error(`lock offer rejected: ${field} is ${String(got)}, expected ${String(want)}`);
  };
  if (offer.scheme !== LOCK_SCHEME) fail("scheme", offer.scheme, LOCK_SCHEME);
  if (offer.network !== NETWORK) fail("network", offer.network, NETWORK);
  if (!isAddressEqual(offer.asset, e.usdg.address)) fail("asset", offer.asset, e.usdg.address);
  if (!isAddressEqual(offer.payTo, e.escrow)) fail("payTo", offer.payTo, e.escrow);
  if (offer.extra?.primaryType !== "ReceiveWithAuthorization") fail("primaryType", offer.extra?.primaryType, "ReceiveWithAuthorization");
  if (offer.extra.name !== e.usdg.name) fail("token name", offer.extra.name, e.usdg.name);
  if (offer.extra.version !== e.usdg.version) fail("token version", offer.extra.version, e.usdg.version);
  const a = offer.extra.agreement;
  if (BigInt(offer.amount) !== e.amountAtomic) fail("amount", offer.amount, e.amountAtomic);
  if (BigInt(a.amount) !== e.amountAtomic) fail("agreement amount", a.amount, e.amountAtomic);
  if (e.amountAtomic <= 0n || e.amountAtomic > e.capAtomic) fail("amount", e.amountAtomic, `0 < amount <= ${e.capAtomic}`);
  if (!isAddressEqual(a.payer, e.payer)) fail("payer", a.payer, e.payer);
  if (!isAddressEqual(a.payee, e.payee)) fail("payee", a.payee, e.payee);
  if (a.termsHash.toLowerCase() !== e.termsHash.toLowerCase()) fail("termsHash", a.termsHash, e.termsHash);
  if (!(a.deadline >= e.minDeadline && a.deadline <= e.maxDeadline)) fail("deadline", a.deadline, `${e.minDeadline}..${e.maxDeadline}`);
  if (!isHex(a.salt, 32)) fail("salt", a.salt, "32 bytes");
  const wantWindow = e.reviewWindowHours * 3600;
  if (!Number.isInteger(e.reviewWindowHours) || e.reviewWindowHours < 1 || e.reviewWindowHours > 336) {
    fail("expected review window", e.reviewWindowHours, "1..336 hours");
  }
  if (a.reviewWindow !== wantWindow) fail("reviewWindow", a.reviewWindow, wantWindow);
  if (!isHex(a.arbiter, 20) || !isAddressEqual(a.arbiter, e.arbiter)) fail("arbiter", a.arbiter, e.arbiter);
  // The escrow refuses these at lock time; failing here gives the wallet a clear reason instead of a reverted lock.
  if (isAddressEqual(a.arbiter, a.payer) || isAddressEqual(a.arbiter, a.payee)) fail("arbiter", a.arbiter, "a wallet that is neither payer nor payee");
  if (e.autoRelease) {
    const want = e.verifier;
    if (!want || isAddressEqual(want, ZERO_ADDRESS)) return fail("verifier", a.verifier, "a configured verifier (auto-release is not available)");
    if (!isHex(a.verifier, 20) || !isAddressEqual(a.verifier, want)) fail("verifier", a.verifier, want);
    if (isAddressEqual(a.verifier, a.payee)) fail("verifier", a.verifier, "a wallet that is not the payee");
  } else if (!isHex(a.verifier, 20) || !isAddressEqual(a.verifier, ZERO_ADDRESS)) {
    fail("verifier", a.verifier, ZERO_ADDRESS);
  }
  const id = agreementIdOf(getAddress(e.escrow), e.chainId, {
    payer: getAddress(a.payer),
    payee: getAddress(a.payee),
    amount: e.amountAtomic,
    deadline: a.deadline,
    termsHash: a.termsHash,
    salt: a.salt,
    reviewWindow: a.reviewWindow,
    arbiter: getAddress(a.arbiter),
    verifier: getAddress(a.verifier),
  });
  if (id.toLowerCase() !== a.id.toLowerCase()) fail("agreement id", a.id, id);
  return { ...a, id };
}
