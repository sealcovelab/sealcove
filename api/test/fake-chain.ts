import { getAddress, isAddressEqual, verifyMessage, verifyTypedData, type Address } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  ESCROW_LIMITS,
  Status,
  ZERO_ADDRESS,
  agreementIdOf,
  attestTypedData,
  deliverTypedData,
  disputeTypedData,
  randomHex,
  receiveAuthorizationTypedData,
  releaseTypedData,
  resolveTypedData,
  transferAuthorizationTypedData,
  type GiveFeedbackArgs,
  type Hex,
} from "@sealcove/core";
import { ChainCheckError, ChainError, type Agreement, type EscrowChain, type EscrowLog, type EscrowLogRef, type FeedbackLog, type LockParams, type TransferParams } from "../src/chain.ts";
import type { ServerConfig } from "../src/config.ts";

const CAP = 50_000_000n;

interface Stored extends Agreement {
  delivered: Set<string>;
  logs: EscrowLog[];
}

/**
 * In-memory SealCoveEscrow v2.1 + USDG EIP-3009 + ERC-8004 registries for in-process API tests. Signatures are verified
 * with real crypto (viem, EOA only) and every state check mirrors the contract (docs/protocol.md section 3): relayed
 * signatures expire at their `validBefore`, release and dispute are bound to the receipt on chain, rulings stop at
 * `disputedAt + ARBITER_TIMEOUT`, revoked keys cannot attest or rule. Block time comes from the test clock.
 */
export class FakeChain implements EscrowChain {
  readonly relayer: Address;
  readonly verifier: Address | null;
  readonly agreements = new Map<string, Stored>();
  /** Escrow functions called, in order: `<function>:<agreementId>`. */
  readonly sent: string[] = [];
  /** ERC-8004 identity registry: agent id → owner. */
  readonly agentOwners = new Map<string, Address>();
  /** Feedback the relayer wrote. */
  readonly feedback: { args: GiveFeedbackArgs; tx: Hex; at: number }[] = [];
  /** Make the next N `feedbackLogs` calls fail like an unreachable RPC. */
  failFeedbackLogs = 0;
  /** Number of `feedbackLogs` calls (cache tests). */
  feedbackLogCalls = 0;
  /** Make the next N `giveFeedback` calls fail (registry down). */
  failFeedback = 0;
  /** The escrow's current arbiter (the owner may replace it; future locks must name it). */
  arbiter: Address;
  /** Keys the escrow owner revoked (`setRevoked`), lower-case. */
  readonly revoked = new Set<string>();
  /** Make `events()` fail like an RPC range limit. */
  eventsFail = false;
  /** Number of `readAgreement` calls (proof/cache tests). */
  reads = 0;
  /** Make the next N `agentControllers` calls fail like an unreachable RPC (not like an unknown agent id). */
  failAgentReads = 0;
  /** ERC-20 tokens by lower-case address: decimals and balances by lower-case wallet (the holder-utility token). */
  readonly tokens = new Map<string, { decimals: number; balances: Map<string, bigint> }>();
  /** Make the next N token reads (`decimals`, `balanceOf`) fail like an unreachable RPC. */
  failTokenReads = 0;
  /** Number of token reads, `decimals` and `balanceOf` (cache tests). */
  tokenReads = 0;
  /** Plain USDG transfers sent, and the `from:nonce` pairs they used up. */
  readonly transfers: TransferParams[] = [];
  private readonly usedNonces = new Set<string>();
  /** Wallets (lower-case) with no USDG: their transfers are refused. */
  readonly broke = new Set<string>();

  async checkTransfer(p: TransferParams): Promise<void> {
    const signed = await verifyTypedData({ address: p.from, signature: p.signature, ...transferAuthorizationTypedData(this.config.usdg, this.config.chainId, p) });
    const now = BigInt(this.clock());
    const open = now > BigInt(p.validAfter) && now < BigInt(p.validBefore);
    if (!signed || !open || this.usedNonces.has(`${p.from}:${p.nonce}`) || this.broke.has(p.from.toLowerCase())) {
      throw new ChainCheckError("USDG refuses this authorization");
    }
  }

  async transfer(p: TransferParams): Promise<Hex> {
    await this.checkTransfer(p);
    this.usedNonces.add(`${p.from}:${p.nonce}`);
    this.transfers.push(p);
    return randomHex(32);
  }

  /** Number of the latest block. Every transaction that emits an escrow event mines one block; `mineBlocks` mines empty ones. */
  head = 1_000n;
  /** Make the next N `blockNumber` calls fail like an unreachable RPC. */
  failBlockNumber = 0;
  /** Make the next N `escrowLogs` calls fail like an unreachable RPC. */
  failEscrowLogs = 0;
  /** The RPC's `eth_getLogs` block-range cap: wider requests fail. `null` = unlimited. */
  maxLogSpan: bigint | null = null;
  /** Every `escrowLogs(from, to)` request, in order (range tests). */
  readonly escrowLogRequests: [bigint, bigint][] = [];
  /** Escrow events that name an agreement, in chain order. */
  private readonly feed: EscrowLogRef[] = [];
  /** Awaited at the start of `events()` / `lock()`: tests hold a call in flight here to interleave other requests. */
  gates: { events?: () => Promise<void>; lock?: () => Promise<void> } = {};
  private readonly verifierAccount: PrivateKeyAccount | null;

  constructor(
    private readonly config: ServerConfig,
    private readonly clock: () => number,
    relayerKey: Hex,
    verifierKey: Hex | null = null,
  ) {
    this.relayer = privateKeyToAccount(relayerKey).address;
    this.arbiter = config.arbiter;
    this.verifierAccount = verifierKey ? privateKeyToAccount(verifierKey) : null;
    this.verifier = this.verifierAccount?.address ?? null;
  }

  verifySiwe(p: { message: string; signature: Hex; address: Address }): Promise<boolean> {
    return verifyMessage({ address: p.address, message: p.message, signature: p.signature });
  }

  verifyTypedData: EscrowChain["verifyTypedData"] = (address, signature, typedData) =>
    verifyTypedData({ address, signature, ...typedData });

  async escrowSettings() {
    return { arbiter: this.arbiter, verifier: this.verifier ?? ZERO_ADDRESS };
  }

  async readAgreement(id: Hex): Promise<Agreement> {
    this.reads++;
    const a = this.agreements.get(id.toLowerCase());
    if (a) {
      const { delivered: _d, logs: _l, ...plain } = a;
      return plain;
    }
    return {
      payer: ZERO_ADDRESS,
      payee: ZERO_ADDRESS,
      amount: 0n,
      deadline: 0n,
      status: Status.None,
      termsHash: `0x${"00".repeat(32)}`,
      reviewWindow: 0,
      reviewEnds: 0n,
      disputedAt: 0n,
      arbiter: ZERO_ADDRESS,
      verifier: ZERO_ADDRESS,
      receiptHash: `0x${"00".repeat(32)}`,
    };
  }

  async blockTime(): Promise<number> {
    return this.clock();
  }

  async blockNumber(): Promise<bigint> {
    if (this.failBlockNumber > 0) {
      this.failBlockNumber--;
      throw new ChainError("reading the latest block number failed: network down");
    }
    return this.head;
  }

  async escrowLogs(from: bigint, to: bigint): Promise<EscrowLogRef[]> {
    this.escrowLogRequests.push([from, to]);
    if (this.failEscrowLogs > 0) {
      this.failEscrowLogs--;
      throw new ChainError("reading the escrow logs failed: network down");
    }
    if (this.maxLogSpan !== null && to - from + 1n > this.maxLogSpan) throw new ChainError("reading the escrow logs failed: block range too large");
    return this.feed.filter((l) => l.blockNumber >= from && l.blockNumber <= to);
  }

  /** Mines `n` blocks without escrow events. */
  mineBlocks(n: bigint): void {
    this.head += n;
  }

  /** Replaces the latest block with a sibling that holds the same events: same number, new hash (a one-block reorg). */
  reorgHead(): void {
    const hash = randomHex(32);
    this.feed.forEach((l, i) => {
      if (l.blockNumber === this.head) this.feed[i] = { ...l, blockHash: hash };
    });
  }

  /** One block holding one event of agreement `id`. */
  private emit(id: Hex): void {
    this.head++;
    this.feed.push({ agreementId: id.toLowerCase() as Hex, blockNumber: this.head, blockHash: `0x${this.head.toString(16).padStart(64, "0")}` });
  }

  async events(id: Hex): Promise<EscrowLog[] | null> {
    await this.gates.events?.();
    if (this.eventsFail) return null;
    return [...(this.agreements.get(id.toLowerCase())?.logs ?? [])];
  }

  private get(id: Hex, what: string): Stored {
    const a = this.agreements.get(id.toLowerCase());
    if (!a) throw new ChainCheckError(`escrow rejected ${what}: UnknownAgreement`);
    return a;
  }

  private revert(what: string, error: string): never {
    throw new ChainCheckError(`escrow rejected ${what}: ${error}`);
  }

  private isRevoked(who: Address): boolean {
    return this.revoked.has(who.toLowerCase());
  }

  private notExpired(what: string, validBefore: bigint): void {
    if (BigInt(this.clock()) > validBefore) this.revert(what, "SignatureExpired");
  }

  private mine(id: Hex, fn: string, ...logs: EscrowLog[]): Hex {
    // Callers build their logs with a placeholder tx; they are all stamped with this transaction's hash.
    const tx = randomHex(32);
    const a = this.agreements.get(id.toLowerCase());
    if (a) for (const l of logs) a.logs.push({ ...l, tx });
    // One transaction, one block: its events share the block.
    this.emit(id);
    this.sent.push(`${fn}:${id}`);
    return tx;
  }

  private live(id: Hex, what: string): Stored {
    const a = this.get(id, what);
    if (a.status < Status.Locked || a.status > Status.Disputed) this.revert(what, "BadStatus");
    return a;
  }

  private exact(id: Hex, what: string, status: number): Stored {
    const a = this.get(id, what);
    if (a.status !== status) this.revert(what, "BadStatus");
    return a;
  }

  private settle(a: Stored, to: "payee" | "payer", how?: number): EscrowLog {
    if (to === "payee") {
      a.status = Status.Released;
      return { event: "Released", tx: "0x", amount: a.amount, how: how! };
    }
    a.status = Status.Refunded;
    return { event: "Refunded", tx: "0x", amount: a.amount };
  }

  async lock(p: LockParams): Promise<Hex> {
    await this.gates.lock?.();
    const id = agreementIdOf(this.config.escrow, this.config.chainId, p);
    if (id.toLowerCase() !== p.id.toLowerCase()) throw new ChainCheckError("id mismatch");
    if (this.agreements.has(id.toLowerCase())) this.revert("lock", "AgreementExists");
    const now = BigInt(this.clock());
    if (isAddressEqual(p.payee, ZERO_ADDRESS) || isAddressEqual(p.payee, p.payer)) this.revert("lock", "BadPayee");
    if (p.amount === 0n || p.amount > CAP) this.revert("lock", "BadAmount");
    if (p.deadline <= now || p.deadline > now + BigInt(ESCROW_LIMITS.maxDurationSeconds)) this.revert("lock", "BadDeadline");
    if (p.reviewWindow < ESCROW_LIMITS.minReviewSeconds || p.reviewWindow > ESCROW_LIMITS.maxReviewSeconds) this.revert("lock", "BadReviewWindow");
    if (!isAddressEqual(p.arbiter, this.arbiter) || isAddressEqual(p.arbiter, p.payer) || isAddressEqual(p.arbiter, p.payee)) {
      this.revert("lock", "BadArbiter");
    }
    if (!isAddressEqual(p.verifier, ZERO_ADDRESS) && (!this.verifier || !isAddressEqual(p.verifier, this.verifier) || isAddressEqual(p.verifier, p.payee))) {
      this.revert("lock", "BadVerifier");
    }
    if (this.isRevoked(p.arbiter)) this.revert("lock", "BadArbiter");
    if (!isAddressEqual(p.verifier, ZERO_ADDRESS) && this.isRevoked(p.verifier)) this.revert("lock", "BadVerifier");
    if (!(now < p.validBefore && now > p.validAfter)) throw new ChainCheckError("authorization not valid now");
    const ok = await verifyTypedData({
      address: p.payer,
      signature: p.signature,
      ...receiveAuthorizationTypedData(this.config.usdg, this.config.chainId, {
        from: p.payer,
        to: this.config.escrow,
        value: p.amount.toString(),
        validAfter: p.validAfter.toString(),
        validBefore: p.validBefore.toString(),
        nonce: id,
      }),
    });
    if (!ok) throw new ChainCheckError("escrow rejected lock: invalid authorization signature");
    this.agreements.set(id.toLowerCase(), {
      payer: getAddress(p.payer),
      payee: getAddress(p.payee),
      amount: p.amount,
      deadline: p.deadline,
      status: Status.Locked,
      termsHash: p.termsHash,
      reviewWindow: p.reviewWindow,
      reviewEnds: 0n,
      disputedAt: 0n,
      arbiter: getAddress(p.arbiter),
      verifier: getAddress(p.verifier),
      receiptHash: `0x${"00".repeat(32)}`,
      delivered: new Set(),
      logs: [],
    });
    return this.mine(id, "lock", { event: "Locked", tx: "0x" });
  }

  private deliverNow(id: Hex, a: Stored, receiptHash: Hex): Hex {
    if (a.delivered.has(receiptHash.toLowerCase())) this.revert("deliver", "ReceiptReused");
    a.delivered.add(receiptHash.toLowerCase());
    a.status = Status.Delivered;
    a.receiptHash = receiptHash;
    a.reviewEnds = BigInt(this.clock() + a.reviewWindow);
    return this.mine(id, "deliver", { event: "Delivered", tx: "0x", receiptHash, reviewEnds: Number(a.reviewEnds) });
  }

  private deliverable(id: Hex): Stored {
    const a = this.get(id, "deliver");
    if (a.status !== Status.Locked && a.status !== Status.Delivered) this.revert("deliver", "BadStatus");
    if (BigInt(this.clock()) >= a.deadline) this.revert("deliver", "DeadlinePassed");
    return a;
  }

  async deliverWithSig(id: Hex, receiptHash: Hex, validBefore: bigint, signature: Hex): Promise<Hex> {
    const a = this.deliverable(id);
    this.notExpired("deliver", validBefore);
    const ok = await verifyTypedData({
      address: a.payee,
      signature,
      ...deliverTypedData(this.config.chainId, this.config.escrow, id, receiptHash, validBefore),
    });
    if (!ok) this.revert("deliver", "BadSignature");
    return this.deliverNow(id, a, receiptHash);
  }

  private inReview(id: Hex, what: string): Stored {
    const a = this.exact(id, what, Status.Delivered);
    if (BigInt(this.clock()) >= a.reviewEnds) this.revert(what, "ReviewOver");
    return a;
  }

  private disputeNow(id: Hex, a: Stored): Hex {
    a.status = Status.Disputed;
    a.disputedAt = BigInt(this.clock());
    return this.mine(id, "dispute", { event: "Disputed", tx: "0x" });
  }

  async disputeWithSig(id: Hex, validBefore: bigint, signature: Hex): Promise<Hex> {
    const a = this.inReview(id, "dispute");
    this.notExpired("dispute", validBefore);
    const ok = await verifyTypedData({
      address: a.payer,
      signature,
      ...disputeTypedData(this.config.chainId, this.config.escrow, id, a.receiptHash, validBefore),
    });
    if (!ok) this.revert("dispute", "BadSignature");
    return this.disputeNow(id, a);
  }

  async claim(id: Hex): Promise<Hex> {
    const a = this.exact(id, "claim", Status.Delivered);
    if (BigInt(this.clock()) < a.reviewEnds) this.revert("claim", "ReviewNotOver");
    return this.mine(id, "claim", this.settle(a, "payee", 2));
  }

  async releaseWithSig(id: Hex, validBefore: bigint, signature: Hex): Promise<Hex> {
    const a = this.live(id, "release");
    this.notExpired("release", validBefore);
    const ok = await verifyTypedData({
      address: a.payer,
      signature,
      ...releaseTypedData(this.config.chainId, this.config.escrow, id, a.payee, a.receiptHash, validBefore),
    });
    if (!ok) this.revert("release", "BadSignature");
    return this.mine(id, "releaseWithSig", this.settle(a, "payee", 1));
  }

  async releaseWithAttestation(id: Hex, receiptHash: Hex, validBefore: bigint, signature: Hex): Promise<Hex> {
    const a = this.exact(id, "attestation release", Status.Delivered);
    if (isAddressEqual(a.verifier, ZERO_ADDRESS)) this.revert("attestation release", "NoVerifier");
    if (this.isRevoked(a.verifier)) this.revert("attestation release", "SignerIsRevoked");
    if (receiptHash.toLowerCase() !== a.receiptHash.toLowerCase()) this.revert("attestation release", "ReceiptMismatch");
    this.notExpired("attestation release", validBefore);
    const ok = await verifyTypedData({
      address: a.verifier,
      signature,
      ...attestTypedData(this.config.chainId, this.config.escrow, id, receiptHash, validBefore),
    });
    if (!ok) this.revert("attestation release", "BadSignature");
    return this.mine(id, "releaseWithAttestation", this.settle(a, "payee", 3));
  }

  /** Disputed, strictly inside the ruling window, and the agreement's arbiter has not been revoked. */
  private rulable(id: Hex): Stored {
    const a = this.exact(id, "resolve", Status.Disputed);
    if (BigInt(this.clock()) >= a.disputedAt + BigInt(ESCROW_LIMITS.arbiterTimeoutSeconds)) this.revert("resolve", "RulingWindowClosed");
    if (this.isRevoked(a.arbiter)) this.revert("resolve", "SignerIsRevoked");
    return a;
  }

  /** The contract's shared `_resolve`: all to the worker, all to the payer, or a split, then `Resolved`. */
  private resolveLogs(a: Stored, toPayee: bigint): EscrowLog[] {
    const toPayer = a.amount - toPayee;
    const logs: EscrowLog[] = [];
    if (toPayee === a.amount) logs.push(this.settle(a, "payee", 4));
    else if (toPayee === 0n) logs.push(this.settle(a, "payer"));
    else a.status = Status.Split;
    logs.push({ event: "Resolved", tx: "0x", toPayee, toPayer });
    return logs;
  }

  private resolveNow(id: Hex, a: Stored, toPayee: bigint): Hex {
    if (toPayee > a.amount) this.revert("resolve", "BadSplit");
    return this.mine(id, "resolve", ...this.resolveLogs(a, toPayee));
  }

  async resolveWithSig(id: Hex, toPayee: bigint, validBefore: bigint, signature: Hex): Promise<Hex> {
    const a = this.rulable(id);
    this.notExpired("resolve", validBefore);
    const ok = await verifyTypedData({
      address: a.arbiter,
      signature,
      ...resolveTypedData(this.config.chainId, this.config.escrow, id, toPayee, validBefore),
    });
    if (!ok) this.revert("resolve", "BadSignature");
    return this.resolveNow(id, a, toPayee);
  }

  async expireDispute(id: Hex): Promise<Hex> {
    const a = this.exact(id, "expireDispute", Status.Disputed);
    if (BigInt(this.clock()) < a.disputedAt + BigInt(ESCROW_LIMITS.arbiterTimeoutSeconds)) this.revert("expireDispute", "TimeoutNotReached");
    const toPayee = (a.amount * BigInt(ESCROW_LIMITS.timeoutPayeeBps)) / 10_000n;
    return this.mine(id, "expireDispute", { event: "DisputeExpired", tx: "0x" }, ...this.resolveLogs(a, toPayee));
  }

  async refund(id: Hex): Promise<Hex> {
    const a = this.exact(id, "refund", Status.Locked);
    if (BigInt(this.clock()) < a.deadline) this.revert("refund", "DeadlineNotReached");
    return this.mine(id, "refund", this.settle(a, "payer"));
  }

  // ---- direct contract calls made by a wallet (not through the API), for sync tests

  directReturnToPayer(id: Hex, caller: Address): void {
    const a = this.live(id, "returnToPayer");
    if (!isAddressEqual(a.payee, caller)) this.revert("returnToPayer", "NotPayee");
    this.mine(id, "returnToPayer", this.settle(a, "payer"));
  }

  directDeliver(id: Hex, receiptHash: Hex, caller: Address): void {
    const a = this.deliverable(id);
    if (!isAddressEqual(a.payee, caller)) this.revert("deliver", "NotPayee");
    this.deliverNow(id, a, receiptHash);
  }

  directDispute(id: Hex, caller: Address): void {
    const a = this.inReview(id, "dispute");
    if (!isAddressEqual(a.payer, caller)) this.revert("dispute", "NotPayer");
    this.disputeNow(id, a);
  }

  directRelease(id: Hex, caller: Address): void {
    const a = this.live(id, "release");
    if (!isAddressEqual(a.payer, caller)) this.revert("release", "NotPayer");
    this.mine(id, "release", this.settle(a, "payee", 0));
  }

  directClaim(id: Hex): void {
    const a = this.exact(id, "claim", Status.Delivered);
    if (BigInt(this.clock()) < a.reviewEnds) this.revert("claim", "ReviewNotOver");
    this.mine(id, "claim", this.settle(a, "payee", 2));
  }

  directResolve(id: Hex, toPayee: bigint, caller: Address): void {
    const a = this.rulable(id);
    if (!isAddressEqual(a.arbiter, caller)) this.revert("resolve", "NotArbiter");
    this.resolveNow(id, a, toPayee);
  }

  // ---- escrow owner

  /** `setRevoked`: a revoked verifier cannot attest, a revoked arbiter cannot rule. */
  setRevoked(signer: Address, value: boolean): void {
    if (value) this.revoked.add(signer.toLowerCase());
    else this.revoked.delete(signer.toLowerCase());
  }

  /** `reassignArbiter`: a disputed agreement whose arbiter was revoked goes to the escrow's current arbiter; the ruling deadline stays. */
  reassignArbiter(id: Hex): void {
    const a = this.exact(id, "reassignArbiter", Status.Disputed);
    if (!this.isRevoked(a.arbiter)) this.revert("reassignArbiter", "ArbiterNotRevoked");
    const next = this.arbiter;
    if (this.isRevoked(next) || isAddressEqual(next, a.payer) || isAddressEqual(next, a.payee)) this.revert("reassignArbiter", "BadArbiter");
    a.arbiter = getAddress(next);
    this.emit(id);
  }

  // ---- verifier, ERC-8004

  async signAttestation(id: Hex, receiptHash: Hex, validBefore: bigint): Promise<Hex> {
    if (!this.verifierAccount) throw new ChainCheckError("this server has no verifier key");
    return this.verifierAccount.signTypedData(attestTypedData(this.config.chainId, this.config.escrow, id, receiptHash, validBefore));
  }

  async agentControllers(agentId: string): Promise<Address[]> {
    if (this.failAgentReads > 0) {
      this.failAgentReads--;
      throw new ChainError("reading the identity registry failed: network down");
    }
    const owner = this.agentOwners.get(agentId);
    return owner ? [owner] : [];
  }

  async controlsAgent(agentId: string, wallet: Address): Promise<boolean> {
    return (await this.agentControllers(agentId)).some((c) => isAddressEqual(c, wallet));
  }

  /** Deploys `token` (a plain ERC-20) in this fake chain. */
  addToken(token: Address, decimals: number): void {
    this.tokens.set(token.toLowerCase(), { decimals, balances: new Map() });
  }

  /** Sets `wallet`'s balance of `token` in whole tokens. */
  setTokens(token: Address, wallet: Address, whole: number | bigint): void {
    const t = this.tokens.get(token.toLowerCase())!;
    t.balances.set(wallet.toLowerCase(), BigInt(whole) * 10n ** BigInt(t.decimals));
  }

  private token(token: Address): { decimals: number; balances: Map<string, bigint> } {
    this.tokenReads++;
    if (this.failTokenReads > 0) {
      this.failTokenReads--;
      throw new ChainError("reading a token balance failed: network down");
    }
    const t = this.tokens.get(token.toLowerCase());
    if (!t) throw new ChainError("reading a token balance failed: the contract returned no data");
    return t;
  }

  async tokenDecimals(token: Address): Promise<number> {
    return this.token(token).decimals;
  }

  async tokenBalance(token: Address, wallet: Address): Promise<bigint> {
    return this.token(token).balances.get(wallet.toLowerCase()) ?? 0n;
  }

  async giveFeedback(args: GiveFeedbackArgs): Promise<Hex> {
    if (this.failFeedback > 0) {
      this.failFeedback--;
      throw new ChainCheckError("escrow rejected reputation feedback: registry unavailable");
    }
    const tx = randomHex(32);
    this.feedback.push({ args, tx, at: this.clock() });
    return tx;
  }

  async feedbackLogs(agentIds: string[]): Promise<FeedbackLog[]> {
    this.feedbackLogCalls++;
    if (this.failFeedbackLogs > 0) {
      this.failFeedbackLogs--;
      throw new ChainError("reading the reputation registry failed: network down");
    }
    const wanted = new Set(agentIds);
    const perAgent = new Map<string, number>();
    const out: FeedbackLog[] = [];
    for (const f of this.feedback) {
      const agentId = String(f.args[0]);
      const index = (perAgent.get(agentId) ?? 0) + 1;
      perAgent.set(agentId, index);
      if (!wanted.has(agentId)) continue;
      out.push({ agentId, index, value: f.args[1], valueDecimals: f.args[2], tag1: f.args[3], tag2: f.args[4], endpoint: f.args[5], tx: f.tx, at: f.at });
    }
    return out;
  }
}

/** The key the tests seal webhook secrets with. */
export const TEST_WEBHOOK_KEY = Buffer.alloc(32, 7);
