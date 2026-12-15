import { encodeAbiParameters, keccak256, parseAbi, type Address } from "viem";
import type { Hex } from "./bytes.ts";

/** ABI of SealCoveEscrow v2.1 (see docs/protocol.md section 3). */
export const ESCROW_ABI = parseAbi([
  "struct LockParams { address payer; address payee; uint256 amount; uint64 deadline; bytes32 termsHash; bytes32 salt; uint32 reviewWindow; address arbiter; address verifier; }",
  "function usdg() view returns (address)",
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function revoked(address signer) view returns (bool)",
  "function cap() view returns (uint256)",
  "function arbiter() view returns (address)",
  "function verifier() view returns (address)",
  "function domainSeparator() view returns (bytes32)",
  "function MAX_DURATION() view returns (uint256)",
  "function MIN_REVIEW() view returns (uint256)",
  "function MAX_REVIEW() view returns (uint256)",
  "function ARBITER_TIMEOUT() view returns (uint256)",
  "function TIMEOUT_PAYEE_BPS() view returns (uint256)",
  "function setCap(uint256 newCap)",
  "function setArbiter(address newArbiter)",
  "function setVerifier(address newVerifier)",
  "function transferOwnership(address newOwner)",
  "function acceptOwnership()",
  "function setRevoked(address signer, bool value)",
  "function reassignArbiter(bytes32 id)",
  "function agreementId(LockParams p) view returns (bytes32)",
  "function agreements(bytes32 id) view returns (address payer, address payee, uint128 amount, uint64 deadline, uint8 status, bytes32 termsHash, uint32 reviewWindow, uint64 reviewEnds, uint64 disputedAt, address arbiter, address verifier, bytes32 receiptHash)",
  "function lock(LockParams p, uint256 validAfter, uint256 validBefore, uint8 v, bytes32 r, bytes32 s) returns (bytes32 id)",
  "function deliver(bytes32 id, bytes32 receiptHash)",
  "function deliverWithSig(bytes32 id, bytes32 receiptHash, uint256 validBefore, bytes sig)",
  "function dispute(bytes32 id)",
  "function disputeWithSig(bytes32 id, uint256 validBefore, bytes sig)",
  "function claim(bytes32 id)",
  "function release(bytes32 id)",
  "function releaseWithSig(bytes32 id, uint256 validBefore, bytes sig)",
  "function releaseWithAttestation(bytes32 id, bytes32 receiptHash, uint256 validBefore, bytes sig)",
  "function resolve(bytes32 id, uint256 toPayee)",
  "function resolveWithSig(bytes32 id, uint256 toPayee, uint256 validBefore, bytes sig)",
  "function expireDispute(bytes32 id)",
  "function refund(bytes32 id)",
  "function returnToPayer(bytes32 id)",
  "event Locked(bytes32 indexed id, address indexed payer, address indexed payee, uint256 amount, uint64 deadline, bytes32 termsHash, uint32 reviewWindow, address arbiter, address verifier)",
  "event Delivered(bytes32 indexed id, bytes32 receiptHash, uint64 reviewEnds)",
  "event Disputed(bytes32 indexed id)",
  "event Released(bytes32 indexed id, address indexed payee, uint256 amount, uint8 how)",
  "event Refunded(bytes32 indexed id, address indexed payer, uint256 amount)",
  "event Resolved(bytes32 indexed id, uint256 toPayee, uint256 toPayer)",
  "event DisputeExpired(bytes32 indexed id)",
  "event CapChanged(uint256 cap)",
  "event ArbiterChanged(address arbiter)",
  "event VerifierChanged(address verifier)",
  "event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner)",
  "event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)",
  "event SignerRevoked(address indexed signer, bool revoked)",
  "event ArbiterReassigned(bytes32 indexed id, address indexed previousArbiter, address indexed newArbiter)",
  "error AgreementExists()",
  "error UnknownAgreement()",
  "error BadStatus()",
  "error BadPayee()",
  "error BadAmount()",
  "error BadDeadline()",
  "error BadReviewWindow()",
  "error BadArbiter()",
  "error BadVerifier()",
  "error BadSplit()",
  "error BadSignature()",
  "error NotPayer()",
  "error NotPayee()",
  "error NotArbiter()",
  "error NotOwner()",
  "error NotPendingOwner()",
  "error OwnerIsArbiter()",
  "error SignerIsRevoked()",
  "error SignatureExpired()",
  "error RulingWindowClosed()",
  "error ArbiterNotRevoked()",
  "error NoVerifier()",
  "error ReceiptMismatch()",
  "error ReceiptReused()",
  "error DeadlinePassed()",
  "error DeadlineNotReached()",
  "error ReviewOver()",
  "error ReviewNotOver()",
  "error TimeoutNotReached()",
]);

export const USDG_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function name() view returns (string)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function receiveWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);

/** Mirror of the contract's `Status` enum (uint8 in the ABI, same order). */
export const Status = {
  None: 0,
  Locked: 1,
  Delivered: 2,
  Disputed: 3,
  Released: 4,
  Refunded: 5,
  Split: 6,
} as const;
export type Status = (typeof Status)[keyof typeof Status];

/** `Released.how` codes. */
export const ReleaseHow = { Payer: 0, PayerSig: 1, Claim: 2, Attestation: 3, Arbiter: 4 } as const;
export type ReleaseHow = (typeof ReleaseHow)[keyof typeof ReleaseHow];

export const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

/** Contract constants, mirrored for client-side range checks. */
export const ESCROW_LIMITS = {
  maxDurationSeconds: 90 * 86_400,
  minReviewSeconds: 3_600,
  maxReviewSeconds: 14 * 86_400,
  arbiterTimeoutSeconds: 14 * 86_400,
  /** Share of a disputed amount the payee receives when the arbiter does not rule in time (basis points). */
  timeoutPayeeBps: 5_000,
} as const;

/** The `LockParams` struct as a client builds it. */
export interface LockParamsInput {
  payer: Address;
  payee: Address;
  amount: bigint;
  deadline: bigint | number;
  termsHash: Hex;
  salt: Hex;
  /** Seconds. */
  reviewWindow: number;
  arbiter: Address;
  /** `0x0` when the agreement has no verifier. */
  verifier: Address;
}

/** Decoded `agreements(id)` tuple, as viem returns it. */
export type AgreementTuple = readonly [
  payer: Address,
  payee: Address,
  amount: bigint,
  deadline: bigint,
  status: number,
  termsHash: Hex,
  reviewWindow: number,
  reviewEnds: bigint,
  disputedAt: bigint,
  arbiter: Address,
  verifier: Address,
  receiptHash: Hex,
];

/** Mirrors SealCoveEscrow.agreementId — computed locally so a client never trusts the server's id. */
export function agreementIdOf(escrow: Address, chainId: number, p: LockParamsInput): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "uint256" },
        { type: "address" },
        { type: "address" },
        { type: "address" },
        { type: "uint256" },
        { type: "uint64" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint32" },
        { type: "address" },
        { type: "address" },
      ],
      [
        BigInt(chainId),
        escrow,
        p.payer,
        p.payee,
        p.amount,
        BigInt(p.deadline),
        p.termsHash,
        p.salt,
        p.reviewWindow,
        p.arbiter,
        p.verifier,
      ],
    ),
  );
}

/** EIP-712 domain version of the escrow (the contract's `VERSION_HASH`). */
export const ESCROW_DOMAIN_VERSION = "2.1";

/**
 * How long a relayed signature stays valid, in seconds. Every signed message (deliver, dispute, release, attest,
 * resolve) carries a `validBefore`; the relayer submits it right away, so an hour is ample and bounds replay.
 */
export const SIGNATURE_TTL_SECONDS = 3_600;

/** A `validBefore` for a message signed now. */
export const signatureDeadline = (nowSeconds: number = Math.floor(Date.now() / 1000), ttl: number = SIGNATURE_TTL_SECONDS): bigint =>
  BigInt(nowSeconds + ttl);

const domain = (chainId: number, escrow: Address) =>
  ({ name: "SeaLCove Escrow", version: ESCROW_DOMAIN_VERSION, chainId, verifyingContract: escrow }) as const;

/**
 * `receiptHash` is the receipt currently on chain (zero before the first delivery): a release signed earlier cannot pay
 * for a later delivery.
 */
export function releaseTypedData(chainId: number, escrow: Address, id: Hex, payee: Address, receiptHash: Hex, validBefore: bigint) {
  return {
    domain: domain(chainId, escrow),
    types: {
      Release: [
        { name: "id", type: "bytes32" },
        { name: "payee", type: "address" },
        { name: "receiptHash", type: "bytes32" },
        { name: "validBefore", type: "uint256" },
      ],
    },
    primaryType: "Release" as const,
    message: { id, payee, receiptHash, validBefore },
  };
}

export function deliverTypedData(chainId: number, escrow: Address, id: Hex, receiptHash: Hex, validBefore: bigint) {
  return {
    domain: domain(chainId, escrow),
    types: {
      Deliver: [
        { name: "id", type: "bytes32" },
        { name: "receiptHash", type: "bytes32" },
        { name: "validBefore", type: "uint256" },
      ],
    },
    primaryType: "Deliver" as const,
    message: { id, receiptHash, validBefore },
  };
}

/** `receiptHash` is the delivery being disputed: a dispute signed for an earlier delivery cannot dispute a redelivery. */
export function disputeTypedData(chainId: number, escrow: Address, id: Hex, receiptHash: Hex, validBefore: bigint) {
  return {
    domain: domain(chainId, escrow),
    types: {
      Dispute: [
        { name: "id", type: "bytes32" },
        { name: "receiptHash", type: "bytes32" },
        { name: "validBefore", type: "uint256" },
      ],
    },
    primaryType: "Dispute" as const,
    message: { id, receiptHash, validBefore },
  };
}

export function attestTypedData(chainId: number, escrow: Address, id: Hex, receiptHash: Hex, validBefore: bigint) {
  return {
    domain: domain(chainId, escrow),
    types: {
      Attest: [
        { name: "id", type: "bytes32" },
        { name: "receiptHash", type: "bytes32" },
        { name: "validBefore", type: "uint256" },
      ],
    },
    primaryType: "Attest" as const,
    message: { id, receiptHash, validBefore },
  };
}

export function resolveTypedData(chainId: number, escrow: Address, id: Hex, toPayeeAtomic: bigint, validBefore: bigint) {
  return {
    domain: domain(chainId, escrow),
    types: {
      Resolve: [
        { name: "id", type: "bytes32" },
        { name: "toPayee", type: "uint256" },
        { name: "validBefore", type: "uint256" },
      ],
    },
    primaryType: "Resolve" as const,
    message: { id, toPayee: toPayeeAtomic, validBefore },
  };
}
