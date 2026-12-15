/**
 * Escrow v2.1 checks that talk to the contract directly (no API, no database): two-step ownership, revocation of the
 * verifier and the arbiter, `reassignArbiter`, signature deadlines, release / dispute signatures bound to a receipt, and
 * the ruling window. Used by scripts/dev/e2e.ts; every agreement it creates is settled before it returns, so the
 * escrow's balance is unchanged.
 *
 * Wallets: payer = anvil #4, payee = anvil #5, spare owner / arbiter = anvil #8 (all funded with MockUSDG).
 */
import { createPublicClient, createWalletClient, getAddress, http, keccak256, toHex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  CHAIN_ID,
  ESCROW_ABI,
  SIGNATURE_TTL_SECONDS,
  Status,
  USDG,
  USDG_ABI,
  ZERO_ADDRESS,
  attestTypedData,
  deliverTypedData,
  disputeTypedData,
  newSalt,
  parseUsdg,
  receiveAuthorizationTypedData,
  releaseTypedData,
  resolveTypedData,
  robinhoodChain,
  splitSignature,
  type Hex,
} from "@sealcove/core";
import type { DevChain } from "./dev-chain.ts";

export interface EscrowCheckEnv {
  c: DevChain;
  check: (cond: unknown, what: string) => void;
  eq: <T>(got: T, want: T, what: string) => void;
  rejects: (p: Promise<unknown> | (() => unknown), match: RegExp, what: string) => Promise<unknown>;
  step: (s: string) => void;
  /** Moves chain time forward. */
  advance: (seconds: number) => Promise<void>;
}

const ZERO_HASH: Hex = `0x${"00".repeat(32)}`;
const AMOUNT = parseUsdg("1");

export async function escrowChecks({ c, check, eq, rejects, step, advance }: EscrowCheckEnv): Promise<void> {
  const chain = robinhoodChain(c.rpcUrl);
  const pub = createPublicClient({ chain, transport: http(c.rpcUrl) });
  const E = { address: c.escrow, abi: ESCROW_ABI } as const;
  const wallet = (key: Hex) => createWalletClient({ chain, transport: http(c.rpcUrl), account: privateKeyToAccount(key) });
  const done = async (hash: Hex) => {
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`transaction ${hash} reverted`);
  };
  const chainNow = async () => (await pub.getBlock()).timestamp;
  const usdgBalance = (a: Address) => pub.readContract({ address: c.usdg, abi: USDG_ABI, functionName: "balanceOf", args: [a] });
  const agreement = async (id: Hex) => pub.readContract({ ...E, functionName: "agreements", args: [id] });
  const status = async (id: Hex) => (await agreement(id))[4];

  const ownerKey = c.owner.key;
  const arbiterKey = c.arbiter.key;
  const verifierKey = c.verifier.key;
  const payerKey = c.keys[4]!;
  const payeeKey = c.keys[5]!;
  const spareKey = c.keys[8]!;
  const strangerKey = c.keys[3]!;
  const spare = privateKeyToAccount(spareKey).address;
  const payer = privateKeyToAccount(payerKey);
  const payee = privateKeyToAccount(payeeKey);
  const relayer = wallet(c.keys[9]!);
  const receipt = (n: number): Hex => keccak256(toHex(`e2e-escrow receipt ${n}`));

  /** Locks 1 USDG straight on the escrow (payer's EIP-3009 authorization, submitted by the relayer wallet). */
  async function lock(label: string, verifier: Address = ZERO_ADDRESS): Promise<Hex> {
    const now = await chainNow();
    const params = {
      payer: payer.address,
      payee: payee.address,
      amount: AMOUNT,
      deadline: now + 30n * 86_400n,
      termsHash: keccak256(toHex(`e2e-escrow ${label}`)),
      salt: newSalt(),
      reviewWindow: 24 * 3600,
      arbiter: c.arbiter.address,
      verifier,
    };
    const id = await pub.readContract({ ...E, functionName: "agreementId", args: [params] });
    const validBefore = now + 600n;
    const sig = await payer.signTypedData(
      receiveAuthorizationTypedData({ address: c.usdg, name: USDG.name, version: USDG.version }, CHAIN_ID, {
        from: payer.address,
        to: c.escrow,
        value: AMOUNT.toString(),
        validAfter: "0",
        validBefore: validBefore.toString(),
        nonce: id,
      }),
    );
    const { v, r, s } = splitSignature(sig);
    await done(await relayer.writeContract({ ...E, functionName: "lock", args: [params, 0n, validBefore, v, r, s] }));
    eq(await status(id), Status.Locked, `${label}: locked on chain`);
    return id;
  }
  const deliver = async (id: Hex, hash: Hex) => done(await wallet(payeeKey).writeContract({ ...E, functionName: "deliver", args: [id, hash] }));
  const valid = async () => (await chainNow()) + BigInt(SIGNATURE_TTL_SECONDS);
  const expired = async () => (await chainNow()) - 1n;

  const e0 = await usdgBalance(c.escrow);

  // ---------------------------------------------------------------- ownership
  step("escrow v2.1: two-step ownership; the owner is never the arbiter");
  eq(getAddress(await pub.readContract({ ...E, functionName: "owner" })), c.owner.address, "the dev escrow's owner is the deployer wallet");
  check(c.owner.address !== c.arbiter.address, "owner and arbiter are different wallets");
  eq(await pub.readContract({ ...E, functionName: "pendingOwner" }), ZERO_ADDRESS, "no ownership transfer is pending");
  await rejects(() => wallet(strangerKey).writeContract({ ...E, functionName: "transferOwnership", args: [spare] }), /NotOwner/, "a stranger cannot start an ownership transfer");
  await rejects(() => wallet(ownerKey).writeContract({ ...E, functionName: "transferOwnership", args: [c.arbiter.address] }), /OwnerIsArbiter/, "ownership cannot be handed to the arbiter");
  await done(await wallet(ownerKey).writeContract({ ...E, functionName: "transferOwnership", args: [spare] }));
  eq(getAddress(await pub.readContract({ ...E, functionName: "pendingOwner" })), spare, "the new owner is pending");
  eq(getAddress(await pub.readContract({ ...E, functionName: "owner" })), c.owner.address, "the old owner stays owner until the transfer is accepted");
  await rejects(() => wallet(strangerKey).writeContract({ ...E, functionName: "acceptOwnership" }), /NotPendingOwner/, "only the pending owner can accept");
  await rejects(() => wallet(spareKey).writeContract({ ...E, functionName: "setRevoked", args: [c.verifier.address, true] }), /NotOwner/, "the pending owner has no powers yet");
  await done(await wallet(spareKey).writeContract({ ...E, functionName: "acceptOwnership" }));
  eq(getAddress(await pub.readContract({ ...E, functionName: "owner" })), spare, "ownership moved after acceptance");
  eq(await pub.readContract({ ...E, functionName: "pendingOwner" }), ZERO_ADDRESS, "no transfer pending after acceptance");
  await rejects(() => wallet(ownerKey).writeContract({ ...E, functionName: "setRevoked", args: [c.verifier.address, true] }), /NotOwner/, "the previous owner lost its powers");
  await done(await wallet(spareKey).writeContract({ ...E, functionName: "transferOwnership", args: [c.owner.address] }));
  await done(await wallet(ownerKey).writeContract({ ...E, functionName: "acceptOwnership" }));
  eq(getAddress(await pub.readContract({ ...E, functionName: "owner" })), c.owner.address, "ownership handed back to the dev owner");

  // ---------------------------------------------------------------- verifier revocation, attestation deadlines
  step("escrow v2.1: a revoked verifier cannot attest; attestations expire");
  const A1 = await lock("attest", c.verifier.address);
  const a1r = receipt(1);
  await deliver(A1, a1r);
  const verifier = privateKeyToAccount(verifierKey);
  const attest = async (hash: Hex, validBefore: bigint) => verifier.signTypedData(attestTypedData(CHAIN_ID, c.escrow, A1, hash, validBefore));
  const goodAttestation = await attest(a1r, await valid());
  await done(await wallet(ownerKey).writeContract({ ...E, functionName: "setRevoked", args: [c.verifier.address, true] }));
  eq(await pub.readContract({ ...E, functionName: "revoked", args: [c.verifier.address] }), true, "the owner revoked the verifier");
  await rejects(
    () => relayer.writeContract({ ...E, functionName: "releaseWithAttestation", args: [A1, a1r, 0n, goodAttestation] }),
    /SignerIsRevoked/,
    "a revoked verifier's attestation is refused",
  );
  await done(await wallet(ownerKey).writeContract({ ...E, functionName: "setRevoked", args: [c.verifier.address, false] }));
  const expiredAttestation = await attest(a1r, await expired());
  await rejects(
    () => relayer.writeContract({ ...E, functionName: "releaseWithAttestation", args: [A1, a1r, 0n, expiredAttestation] }),
    /SignatureExpired/,
    "an expired attestation is refused",
  );
  // `validBefore` is part of the signed message: replaying a valid signature with a later deadline fails.
  await rejects(
    async () => relayer.writeContract({ ...E, functionName: "releaseWithAttestation", args: [A1, a1r, (await valid()) + 7200n, goodAttestation] }),
    /BadSignature/,
    "an attestation cannot be replayed with a different validBefore",
  );
  const wrongReceipt = await attest(receipt(99), await valid());
  await rejects(
    () => relayer.writeContract({ ...E, functionName: "releaseWithAttestation", args: [A1, receipt(99), 0n, wrongReceipt] }),
    /ReceiptMismatch/,
    "an attestation for another receipt is refused",
  );
  const attestDeadline = await valid();
  const freshAttestation = await attest(a1r, attestDeadline);
  const q0 = await usdgBalance(payee.address);
  await done(await relayer.writeContract({ ...E, functionName: "releaseWithAttestation", args: [A1, a1r, attestDeadline, freshAttestation] }));
  eq(await status(A1), Status.Released, "after restoring the verifier its attestation releases the milestone");
  eq((await usdgBalance(payee.address)) - q0, AMOUNT, "payee +1 USDG through the attestation");

  // ---------------------------------------------------------------- release signed for an older receipt
  step("escrow v2.1: a release signed earlier cannot pay for a later delivery");
  const A2 = await lock("stale release");
  const releaseSig = async (hash: Hex, validBefore: bigint) =>
    payer.signTypedData(releaseTypedData(CHAIN_ID, c.escrow, A2, payee.address, hash, validBefore));
  const preDelivery = await valid();
  const releaseBeforeDelivery = await releaseSig(ZERO_HASH, preDelivery);
  await deliver(A2, receipt(2));
  await rejects(
    () => relayer.writeContract({ ...E, functionName: "releaseWithSig", args: [A2, preDelivery, releaseBeforeDelivery] }),
    /BadSignature/,
    "a release signed before the delivery (receipt hash 0) fails against the delivery",
  );
  const reviewedFirst = await valid();
  const releaseForFirst = await releaseSig(receipt(2), reviewedFirst);
  await deliver(A2, receipt(3)); // redelivery with a new receipt restarts the review window
  await rejects(
    () => relayer.writeContract({ ...E, functionName: "releaseWithSig", args: [A2, reviewedFirst, releaseForFirst] }),
    /BadSignature/,
    "a release signed for the first delivery cannot pay for the redelivery",
  );
  const expiredBefore = await expired();
  await rejects(
    async () => relayer.writeContract({ ...E, functionName: "releaseWithSig", args: [A2, expiredBefore, await releaseSig(receipt(3), expiredBefore)] }),
    /SignatureExpired/,
    "a release past its validBefore is refused (SignatureExpired)",
  );
  const releaseDeadline = await valid();
  const q1 = await usdgBalance(payee.address);
  await done(
    await relayer.writeContract({ ...E, functionName: "releaseWithSig", args: [A2, releaseDeadline, await releaseSig(receipt(3), releaseDeadline)] }),
  );
  eq(await status(A2), Status.Released, "a release signed for the current receipt pays");
  eq((await usdgBalance(payee.address)) - q1, AMOUNT, "payee +1 USDG through the receipt-bound release");

  // ---------------------------------------------------------------- dispute bound to a receipt
  step("escrow v2.1: a dispute signed for an older delivery cannot dispute a redelivery");
  const A3 = await lock("stale dispute");
  const disputeSig = async (hash: Hex, validBefore: bigint) =>
    payer.signTypedData(disputeTypedData(CHAIN_ID, c.escrow, A3, hash, validBefore));
  await deliver(A3, receipt(4));
  const disputeFirstDeadline = await valid();
  const disputeForFirst = await disputeSig(receipt(4), disputeFirstDeadline);
  await deliver(A3, receipt(5));
  await rejects(
    () => relayer.writeContract({ ...E, functionName: "disputeWithSig", args: [A3, disputeFirstDeadline, disputeForFirst] }),
    /BadSignature/,
    "a dispute signed for the first delivery is refused after a redelivery",
  );
  const disputeDeadline = await valid();
  await done(await relayer.writeContract({ ...E, functionName: "disputeWithSig", args: [A3, disputeDeadline, await disputeSig(receipt(5), disputeDeadline)] }));
  eq(await status(A3), Status.Disputed, "a dispute signed for the current delivery opens the dispute");

  // ---------------------------------------------------------------- arbiter revocation and reassignment
  step("escrow v2.1: a revoked arbiter cannot rule; the owner reassigns the disputed agreement");
  const A4 = await lock("revoked arbiter");
  await deliver(A4, receipt(6));
  await done(await wallet(payerKey).writeContract({ ...E, functionName: "dispute", args: [A4] }));
  eq(await status(A4), Status.Disputed, "A4 is disputed");
  await rejects(() => wallet(ownerKey).writeContract({ ...E, functionName: "reassignArbiter", args: [A4] }), /ArbiterNotRevoked/, "reassignArbiter needs a revoked arbiter");
  await done(await wallet(ownerKey).writeContract({ ...E, functionName: "setRevoked", args: [c.arbiter.address, true] }));
  await rejects(() => wallet(arbiterKey).writeContract({ ...E, functionName: "resolve", args: [A4, AMOUNT / 2n] }), /SignerIsRevoked/, "a revoked arbiter cannot rule");
  await rejects(() => wallet(ownerKey).writeContract({ ...E, functionName: "setArbiter", args: [c.arbiter.address] }), /BadArbiter/, "a revoked wallet cannot be (re)appointed arbiter");
  await rejects(() => wallet(ownerKey).writeContract({ ...E, functionName: "reassignArbiter", args: [A4] }), /BadArbiter/, "the agreement cannot be handed to the revoked global arbiter");
  await done(await wallet(ownerKey).writeContract({ ...E, functionName: "setArbiter", args: [spare] }));
  await rejects(() => wallet(strangerKey).writeContract({ ...E, functionName: "reassignArbiter", args: [A4] }), /NotOwner/, "only the owner can reassign");
  await done(await wallet(ownerKey).writeContract({ ...E, functionName: "reassignArbiter", args: [A4] }));
  eq(getAddress((await agreement(A4))[9]), spare, "the disputed agreement now names the replacement arbiter");
  await rejects(() => wallet(arbiterKey).writeContract({ ...E, functionName: "resolve", args: [A4, AMOUNT / 2n] }), /NotArbiter|SignerIsRevoked/, "the old arbiter no longer rules on it");
  const q2 = await usdgBalance(payee.address);
  const p2 = await usdgBalance(payer.address);
  await done(await wallet(spareKey).writeContract({ ...E, functionName: "resolve", args: [A4, parseUsdg("0.25")] }));
  eq(await status(A4), Status.Split, "the replacement arbiter splits the reassigned dispute");
  eq((await usdgBalance(payee.address)) - q2, parseUsdg("0.25"), "payee +0.25 USDG from the split");
  eq((await usdgBalance(payer.address)) - p2, parseUsdg("0.75"), "payer +0.75 USDG from the split");
  // Restore the dev configuration (the API and the other checks expect the original arbiter).
  await done(await wallet(ownerKey).writeContract({ ...E, functionName: "setRevoked", args: [c.arbiter.address, false] }));
  await done(await wallet(ownerKey).writeContract({ ...E, functionName: "setArbiter", args: [c.arbiter.address] }));
  eq(getAddress(await pub.readContract({ ...E, functionName: "arbiter" })), c.arbiter.address, "the original arbiter is restored for future locks");

  // ---------------------------------------------------------------- ruling window
  step("escrow v2.1: the arbiter's ruling window closes when expireDispute opens");
  const arbiterAccount = privateKeyToAccount(arbiterKey);
  const resolveSig = async (toPayee: bigint, validBefore: bigint) =>
    arbiterAccount.signTypedData(resolveTypedData(CHAIN_ID, c.escrow, A3, toPayee, validBefore));
  const expiredRuling = await expired();
  await rejects(
    async () => relayer.writeContract({ ...E, functionName: "resolveWithSig", args: [A3, AMOUNT / 2n, expiredRuling, await resolveSig(AMOUNT / 2n, expiredRuling)] }),
    /SignatureExpired/,
    "an expired ruling signature is refused",
  );
  await rejects(() => wallet(strangerKey).writeContract({ ...E, functionName: "expireDispute", args: [A3] }), /TimeoutNotReached/, "expireDispute is refused inside the ruling window");
  const disputedAt = (await agreement(A3))[8];
  const windowEnd = disputedAt + (await pub.readContract({ ...E, functionName: "ARBITER_TIMEOUT" }));
  const lateDeadline = windowEnd + 86_400n;
  const lateRulingSig = await resolveSig(AMOUNT / 2n, lateDeadline);
  await advance(Number(windowEnd - (await chainNow())) + 1);
  await rejects(() => wallet(arbiterKey).writeContract({ ...E, functionName: "resolve", args: [A3, AMOUNT / 2n] }), /RulingWindowClosed/, "the arbiter cannot rule at or after disputedAt + 14 days");
  await rejects(
    () => relayer.writeContract({ ...E, functionName: "resolveWithSig", args: [A3, AMOUNT / 2n, lateDeadline, lateRulingSig] }),
    /RulingWindowClosed/,
    "a signed ruling is refused after the window",
  );
  const p3 = await usdgBalance(payer.address);
  await done(await wallet(strangerKey).writeContract({ ...E, functionName: "expireDispute", args: [A3] }));
  eq(await status(A3), Status.Split, "expireDispute splits the amount once the window is over");
  eq((await usdgBalance(payer.address)) - p3, AMOUNT / 2n, "payer +0.5 USDG after the dispute expired");

  eq(await usdgBalance(c.escrow), e0, "every direct agreement is settled: the escrow balance is unchanged");
  // Deliver typed data is exercised end to end through the API and SDK in the main flow; build one here only to pin its shape.
  eq(deliverTypedData(CHAIN_ID, c.escrow, A1, receipt(1), 1n).domain.version, "2.1", "the typed-data domain version is 2.1");
}
