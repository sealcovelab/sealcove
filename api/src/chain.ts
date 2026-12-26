import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  fallback,
  getAbiItem,
  getAddress,
  http,
  isAddressEqual,
  parseAbi,
  toHex,
  type Address,
  type Hash,
  type PublicClient,
  type TypedDataDefinition,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ESCROW_ABI,
  REPUTATION_REGISTRY_ABI,
  ERC8004,
  IDENTITY_REGISTRY_ABI,
  ZERO_ADDRESS,
  attestTypedData,
  isHex,
  parseAgentId,
  robinhoodChain,
  splitSignature,
  type ReceiveAuthorization,
  type GiveFeedbackArgs,
  type Hex,
  type AgreementTuple,
} from "@sealcove/core";

/** `agreements(id)` as the API uses it. `status` is the contract's `Status` enum value. */
export interface Agreement {
  payer: Address;
  payee: Address;
  amount: bigint;
  deadline: bigint;
  status: number;
  termsHash: Hex;
  /** Seconds. */
  reviewWindow: number;
  /** Unix seconds; 0 until the first delivery. */
  reviewEnds: bigint;
  /** Unix seconds; 0 when never disputed. */
  disputedAt: bigint;
  arbiter: Address;
  verifier: Address;
  receiptHash: Hex;
}

/** What the API expects an agreement to be: every field the server fixed when it approved the worker. */
export interface ExpectedAgreement {
  id: Hex;
  payer: Address;
  payee: Address;
  amount: bigint;
  deadline: bigint;
  termsHash: Hex;
  /** Seconds. */
  reviewWindow: number;
  arbiter: Address;
  /** `0x0` when the task has no auto-release. */
  verifier: Address;
}

export interface LockParams extends ExpectedAgreement {
  salt: Hex;
  validAfter: bigint;
  validBefore: bigint;
  signature: Hex;
}

export interface SiweCheck {
  message: string;
  signature: Hex;
  address: Address;
  domain: string;
  nonce: string;
  chainId: number;
}

/** How long the server-held verifier key's attestation stays valid, in seconds: it is relayed the moment it is signed. */
export const ATTESTATION_VALIDITY_SECONDS = 600;

/** One escrow event of one agreement, in chain order. */
export type EscrowLog =
  | { event: "Locked"; tx: Hex }
  | { event: "Delivered"; tx: Hex; receiptHash: Hex; reviewEnds: number }
  | { event: "Disputed"; tx: Hex }
  | { event: "DisputeExpired"; tx: Hex }
  | { event: "Released"; tx: Hex; amount: bigint; how: number }
  | { event: "Refunded"; tx: Hex; amount: bigint }
  | { event: "Resolved"; tx: Hex; toPayee: bigint; toPayer: bigint };

export type EscrowEvent = EscrowLog["event"];

/** One escrow event as the log watcher needs it: which agreement it concerns and where it was mined. */
export interface EscrowLogRef {
  /** Lower-case, as stored in `milestones.agreement_id`. */
  agreementId: Hex;
  blockNumber: bigint;
  /** A reorg that keeps a block number but replaces its content changes the hash, so the watcher syncs the agreement again. */
  blockHash: Hash;
}

/** One `NewFeedback` entry of the Reputation Registry written by the relayer. */
export interface FeedbackLog {
  agentId: string;
  /** The registry's per-client feedback index. */
  index: number;
  value: bigint;
  valueDecimals: number;
  tag1: string;
  tag2: string;
  endpoint: string;
  tx: Hex;
  /** Block timestamp (unix seconds); null when the block could not be read. */
  at: number | null;
}

/**
 * Everything the API needs from the chain. Production uses `createViemChain`; tests inject a fake.
 * Write methods resolve to the transaction hash once it is mined successfully.
 */
export interface EscrowChain {
  relayer: Address;
  /** Address of the server-held verifier key; null when auto-release is not enabled. */
  verifier: Address | null;
  verifySiwe(p: SiweCheck): Promise<boolean>;
  /** ECDSA or ERC-1271/6492 (contract wallets) verification of an EIP-712 signature. */
  verifyTypedData(address: Address, signature: Hex, typedData: TypedDataDefinition): Promise<boolean>;
  readAgreement(id: Hex): Promise<Agreement>;
  /** The escrow's current `arbiter()` / `verifier()` (they apply to future locks only). */
  escrowSettings(): Promise<{ arbiter: Address; verifier: Address }>;
  /** Timestamp of the latest block (unix seconds): the clock the escrow's checks use. */
  blockTime(): Promise<number>;
  /** Number of the latest block. Throws `ChainError` when the RPC cannot be reached. */
  blockNumber(): Promise<bigint>;
  /**
   * Escrow events that name an agreement (its id is topic 1) mined in blocks `from..to`, one `eth_getLogs`, oldest first.
   * Throws `ChainError` when the RPC refuses (range limits…): the caller halves the span (`collectLogs`).
   */
  escrowLogs(from: bigint, to: bigint): Promise<EscrowLogRef[]>;
  /**
   * Every escrow event of agreement `id`, oldest first. `null` when the log lookup failed (RPC range limits…):
   * logs only decorate the record with tx links and settlement details, so callers degrade instead of failing.
   */
  events(id: Hex): Promise<EscrowLog[] | null>;
  /** Simulate → send → wait → read `agreements(id)` and check it against `p` field by field. */
  lock(p: LockParams): Promise<Hex>;
  /**
   * A plain EIP-3009 transfer of USDG that its owner signed (an x402 `exact` payment). `checkTransfer` sends nothing
   * and throws `ChainCheckError` when USDG would refuse it: bad signature, used nonce, outside its window, or no funds.
   */
  checkTransfer(p: TransferParams): Promise<void>;
  /** Sends that transfer from the relayer and waits for it. */
  transfer(p: TransferParams): Promise<Hex>;
  /** Every `*WithSig` takes the `validBefore` (unix seconds) the signature was made with: the escrow refuses it afterwards. */
  deliverWithSig(id: Hex, receiptHash: Hex, validBefore: bigint, signature: Hex): Promise<Hex>;
  disputeWithSig(id: Hex, validBefore: bigint, signature: Hex): Promise<Hex>;
  claim(id: Hex): Promise<Hex>;
  expireDispute(id: Hex): Promise<Hex>;
  releaseWithSig(id: Hex, validBefore: bigint, signature: Hex): Promise<Hex>;
  releaseWithAttestation(id: Hex, receiptHash: Hex, validBefore: bigint, signature: Hex): Promise<Hex>;
  resolveWithSig(id: Hex, toPayee: bigint, validBefore: bigint, signature: Hex): Promise<Hex>;
  refund(id: Hex): Promise<Hex>;
  /** The verifier key's EIP-712 `Attest(id, receiptHash, validBefore)` signature. Throws when there is no verifier key. */
  signAttestation(id: Hex, receiptHash: Hex, validBefore: bigint): Promise<Hex>;
  /** Wallets that control an ERC-8004 agent id (token owner and registered agent wallet); empty for an unknown id. */
  agentControllers(agentId: string): Promise<Address[]>;
  /** True when `wallet` owns the agent id or is its registered agent wallet. */
  controlsAgent(agentId: string, wallet: Address): Promise<boolean>;
  /** `decimals()` of an ERC-20 (the holder-utility token). Throws `ChainError` when it cannot be read. */
  tokenDecimals(token: Address): Promise<number>;
  /** `balanceOf(wallet)` of an ERC-20, in atomic units. Throws `ChainError` when it cannot be read: callers fail safe, they never guess. */
  tokenBalance(token: Address, wallet: Address): Promise<bigint>;
  /** `ReputationRegistry.giveFeedback`, sent by the relayer. */
  giveFeedback(args: GiveFeedbackArgs): Promise<Hex>;
  /**
   * Every `NewFeedback` the relayer wrote for these agent ids (one bounded `eth_getLogs`, oldest first). Throws
   * `ChainError` when the registry cannot be read: callers show "unavailable", they never guess.
   */
  feedbackLogs(agentIds: string[]): Promise<FeedbackLog[]>;
}

export interface TransferParams extends ReceiveAuthorization {
  signature: Hex;
}

const USDG_TRANSFER_ABI = parseAbi([
  "function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)",
]);

/** The chain answered but refused (revert, failed check): maps to 422. */
export class ChainCheckError extends Error {}
/** The chain could not be reached or behaved unexpectedly: maps to 502. */
export class ChainError extends Error {}

/**
 * Returns the name of the first mismatching field, or null when every field the server fixed at approval is
 * exactly what the chain holds. Pass `status` to also compare the contract status.
 */
export function agreementMismatch(a: Agreement, e: ExpectedAgreement, status?: number): string | null {
  if (!isAddressEqual(a.payer, e.payer)) return "payer";
  if (!isAddressEqual(a.payee, e.payee)) return "payee";
  if (a.amount !== e.amount) return "amount";
  if (a.deadline !== e.deadline) return "deadline";
  if (a.termsHash.toLowerCase() !== e.termsHash.toLowerCase()) return "termsHash";
  if (a.reviewWindow !== e.reviewWindow) return "reviewWindow";
  if (!isAddressEqual(a.arbiter, e.arbiter)) return "arbiter";
  if (!isAddressEqual(a.verifier, e.verifier)) return "verifier";
  if (status !== undefined && a.status !== status) return "status";
  return null;
}

/** Fails fast when the configured arbiter / verifier differ from the escrow's: every lock would revert otherwise. */
export function assertEscrowSettings(
  chain: { arbiter: Address; verifier: Address },
  config: { arbiter: Address; verifier: Address | null },
): void {
  if (!isAddressEqual(chain.arbiter, config.arbiter)) {
    throw new Error(`ARBITER_ADDRESS ${config.arbiter} is not the escrow's arbiter ${chain.arbiter}`);
  }
  if (config.verifier && !isAddressEqual(chain.verifier, config.verifier)) {
    throw new Error(`the verifier key's address ${config.verifier} is not the escrow's verifier ${chain.verifier}`);
  }
}

/**
 * Wallets that control an ERC-8004 agent id: the token owner and the registered agent wallet.
 * `[]` only when the registry itself says the id does not exist (`ownerOf` reverts `ERC721NonexistentToken`);
 * a transport failure throws, so a flaky RPC is never mistaken for "this agent id is unknown".
 */
export async function agentControllersOf(
  client: Pick<PublicClient, "readContract">,
  agentId: string | bigint,
  identityRegistry: Address = ERC8004.identityRegistry,
): Promise<Address[]> {
  const id = parseAgentId(agentId);
  const reverted = (e: unknown): boolean => e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError) instanceof ContractFunctionRevertedError;
  let owner: Address;
  try {
    owner = await client.readContract({ address: identityRegistry, abi: IDENTITY_REGISTRY_ABI, functionName: "ownerOf", args: [id] });
  } catch (e) {
    if (reverted(e)) return [];
    throw e;
  }
  let wallet: Address = ZERO_ADDRESS;
  try {
    wallet = await client.readContract({ address: identityRegistry, abi: IDENTITY_REGISTRY_ABI, functionName: "getAgentWallet", args: [id] });
  } catch (e) {
    // A registry without a wallet getter (or one that reverts for this id) has no separate agent wallet.
    if (!reverted(e)) throw e;
  }
  const out = [getAddress(owner)];
  if (isHex(wallet, 20) && !isAddressEqual(wallet, ZERO_ADDRESS) && !isAddressEqual(wallet, owner)) out.push(getAddress(wallet));
  return out;
}

/** The two ERC-20 reads the holder utility needs; the token is any plain ERC-20. */
const ERC20_ABI = parseAbi(["function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)"]);

export interface ViemChainOptions {
  rpcUrl: string;
  /** Further endpoints tried, in order, when `rpcUrl` fails (transport errors and rate limits; never a contract revert). */
  rpcFallbackUrls?: string[];
  chainId: number;
  escrow: Address;
  relayerPrivateKey: Hex;
  /** Signs auto-release attestations; its address must be the escrow's `verifier()`. */
  verifierPrivateKey?: Hex | null;
  identityRegistry: Address;
  reputationRegistry: Address;
  /** First block to scan for escrow events (deployment block); 0 scans from genesis. */
  fromBlock?: bigint;
  /** The token `transfer` moves. */
  usdg: Address;
}

function wrap(e: unknown, what: string): never {
  if (e instanceof ChainCheckError || e instanceof ChainError) throw e;
  if (e instanceof BaseError) {
    const revert = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      // Custom errors carry a name; token reverts are `Error(string)`, whose text is in `reason`.
      const name = revert.data?.errorName;
      const why = name && name !== "Error" && name !== "Panic" ? name : (revert.reason ?? name ?? "reverted");
      throw new ChainCheckError(`escrow rejected ${what}: ${why}`);
    }
    throw new ChainError(`${what} failed: ${e.shortMessage}`);
  }
  throw new ChainError(`${what} failed: ${e instanceof Error ? e.message : String(e)}`);
}

type EscrowWrite =
  | "lock"
  | "deliverWithSig"
  | "disputeWithSig"
  | "claim"
  | "expireDispute"
  | "releaseWithSig"
  | "releaseWithAttestation"
  | "resolveWithSig"
  | "refund";

export function createViemChain(o: ViemChainOptions): EscrowChain {
  const chain = { ...robinhoodChain(o.rpcUrl), id: o.chainId };
  const account = privateKeyToAccount(o.relayerPrivateKey);
  const verifierAccount = o.verifierPrivateKey ? privateKeyToAccount(o.verifierPrivateKey) : null;
  const urls = [o.rpcUrl, ...(o.rpcFallbackUrls ?? [])];
  const transport = () => (urls.length > 1 ? fallback(urls.map((u) => http(u))) : http(o.rpcUrl));
  const pub: PublicClient = createPublicClient({ chain, transport: transport() });
  const wallet = createWalletClient({ chain, account, transport: transport() });
  const escrow = getAddress(o.escrow);
  const fromBlock = o.fromBlock ?? 0n;

  // One relayer account: serialize writes so concurrent requests never race on the account nonce.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  };

  async function readAgreement(id: Hex): Promise<Agreement> {
    try {
      const t = (await pub.readContract({
        address: escrow,
        abi: ESCROW_ABI,
        functionName: "agreements",
        args: [id],
      })) as AgreementTuple;
      return {
        payer: t[0],
        payee: t[1],
        amount: t[2],
        deadline: t[3],
        status: t[4],
        termsHash: t[5],
        reviewWindow: t[6],
        reviewEnds: t[7],
        disputedAt: t[8],
        arbiter: t[9],
        verifier: t[10],
        receiptHash: t[11],
      };
    } catch (e) {
      wrap(e, "reading the agreement");
    }
  }

  /** Simulate → send → wait for a successful receipt. All writes go through the relayer queue. */
  async function write(
    what: string,
    request: { address: Address; abi: unknown; functionName: string; args: readonly unknown[] },
  ): Promise<Hex> {
    return serial(async () => {
      try {
        const { request: simulated } = await pub.simulateContract({ account, ...request } as Parameters<PublicClient["simulateContract"]>[0]);
        const hash = await wallet.writeContract(simulated as Parameters<typeof wallet.writeContract>[0]);
        const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 90_000 });
        if (receipt.status !== "success") throw new ChainCheckError(`${what} transaction ${hash} reverted`);
        return hash;
      } catch (e) {
        wrap(e, what);
      }
    });
  }

  const send = (what: string, functionName: EscrowWrite, args: readonly unknown[]): Promise<Hex> =>
    write(what, { address: escrow, abi: ESCROW_ABI, functionName, args });

  const transferRequest = (p: TransferParams) => {
    const { v, r, s } = splitSignature(p.signature);
    return {
      address: getAddress(o.usdg),
      abi: USDG_TRANSFER_ABI,
      functionName: "transferWithAuthorization",
      args: [p.from, p.to, BigInt(p.value), BigInt(p.validAfter), BigInt(p.validBefore), p.nonce, v, r, s],
    } as const;
  };

  return {
    relayer: account.address,
    verifier: verifierAccount?.address ?? null,
    async verifySiwe(p) {
      try {
        return await pub.verifySiweMessage({
          message: p.message,
          signature: p.signature,
          address: p.address,
          domain: p.domain,
          nonce: p.nonce,
          chainId: p.chainId,
        });
      } catch (e) {
        wrap(e, "verifying the sign-in signature");
      }
    },
    async verifyTypedData(address, signature, typedData) {
      try {
        return await pub.verifyTypedData({ address, signature, ...typedData } as Parameters<PublicClient["verifyTypedData"]>[0]);
      } catch (e) {
        wrap(e, "verifying the signature");
      }
    },
    readAgreement,
    async checkTransfer(p) {
      try {
        await pub.simulateContract({ account, ...transferRequest(p) });
      } catch (e) {
        // USDG reverts with custom errors this ABI does not name, so any revert is a refusal
        if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError)) throw new ChainCheckError("USDG refuses this authorization");
        wrap(e, "checking the payment");
      }
    },
    transfer: (p) => write("the payment", transferRequest(p)),
    async escrowSettings() {
      try {
        const [arbiter, verifier] = await Promise.all([
          pub.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "arbiter" }),
          pub.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "verifier" }),
        ]);
        return { arbiter, verifier };
      } catch (e) {
        wrap(e, "reading the escrow settings");
      }
    },
    async blockTime() {
      try {
        const block = await pub.getBlock({ blockTag: "latest" });
        return Number(block.timestamp);
      } catch (e) {
        wrap(e, "reading the latest block");
      }
    },
    async blockNumber() {
      try {
        return await pub.getBlockNumber();
      } catch (e) {
        wrap(e, "reading the latest block number");
      }
    },
    async escrowLogs(from, to) {
      try {
        const logs = await pub.getLogs({ address: escrow, events: ESCROW_AGREEMENT_EVENTS, fromBlock: from, toBlock: to });
        const out: EscrowLogRef[] = [];
        for (const l of logs) {
          if (l.blockNumber === null || l.blockHash === null || !l.args.id) continue;
          out.push({ agreementId: l.args.id.toLowerCase() as Hex, blockNumber: l.blockNumber, blockHash: l.blockHash });
        }
        return out;
      } catch (e) {
        wrap(e, "reading the escrow logs");
      }
    },
    async events(id) {
      try {
        // Every escrow event of an agreement carries its id as the first indexed argument (topic 1).
        const raw = (await pub.request({
          method: "eth_getLogs",
          params: [{ address: escrow, topics: [null, id] as never, fromBlock: toHex(fromBlock), toBlock: "latest" }],
        })) as { data: Hex; topics: [Hex, ...Hex[]]; blockNumber: Hex; logIndex: Hex; transactionHash: Hex }[];
        raw.sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex) - BigInt(b.logIndex)));
        const out: EscrowLog[] = [];
        for (const l of raw) {
          const tx = l.transactionHash.toLowerCase() as Hex;
          const e = decodeEventLog({ abi: ESCROW_ABI, data: l.data, topics: l.topics });
          switch (e.eventName) {
            case "Locked":
            case "Disputed":
            case "DisputeExpired":
              out.push({ event: e.eventName, tx });
              break;
            case "Delivered":
              out.push({ event: "Delivered", tx, receiptHash: e.args.receiptHash, reviewEnds: Number(e.args.reviewEnds) });
              break;
            case "Released":
              out.push({ event: "Released", tx, amount: e.args.amount, how: Number(e.args.how) });
              break;
            case "Refunded":
              out.push({ event: "Refunded", tx, amount: e.args.amount });
              break;
            case "Resolved":
              out.push({ event: "Resolved", tx, toPayee: e.args.toPayee, toPayer: e.args.toPayer });
              break;
          }
        }
        return out;
      } catch {
        // Log lookups only decorate the record (tx links, settlement details); RPC range limits must not block reconciliation.
        return null;
      }
    },
    async lock(p) {
      const { v, r, s } = splitSignature(p.signature);
      const tx = await send("lock", "lock", [
        {
          payer: p.payer,
          payee: p.payee,
          amount: p.amount,
          deadline: p.deadline,
          termsHash: p.termsHash,
          salt: p.salt,
          reviewWindow: p.reviewWindow,
          arbiter: p.arbiter,
          verifier: p.verifier,
        },
        p.validAfter,
        p.validBefore,
        v,
        r,
        s,
      ]);
      const bad = agreementMismatch(await readAgreement(p.id), p);
      if (bad) throw new ChainCheckError(`locked agreement ${p.id} does not match the record (${bad})`);
      return tx;
    },
    deliverWithSig: (id, receiptHash, validBefore, signature) => send("deliver", "deliverWithSig", [id, receiptHash, validBefore, signature]),
    disputeWithSig: (id, validBefore, signature) => send("dispute", "disputeWithSig", [id, validBefore, signature]),
    claim: (id) => send("claim", "claim", [id]),
    expireDispute: (id) => send("expireDispute", "expireDispute", [id]),
    releaseWithSig: (id, validBefore, signature) => send("release", "releaseWithSig", [id, validBefore, signature]),
    releaseWithAttestation: (id, receiptHash, validBefore, signature) =>
      send("attestation release", "releaseWithAttestation", [id, receiptHash, validBefore, signature]),
    resolveWithSig: (id, toPayee, validBefore, signature) => send("resolve", "resolveWithSig", [id, toPayee, validBefore, signature]),
    refund: (id) => send("refund", "refund", [id]),
    async signAttestation(id, receiptHash, validBefore) {
      if (!verifierAccount) throw new ChainCheckError("this server has no verifier key");
      return verifierAccount.signTypedData(attestTypedData(o.chainId, escrow, id, receiptHash, validBefore));
    },
    async agentControllers(agentId) {
      try {
        return await agentControllersOf(pub, agentId, o.identityRegistry);
      } catch (e) {
        wrap(e, "reading the identity registry");
      }
    },
    async controlsAgent(agentId, wallet) {
      try {
        return (await agentControllersOf(pub, agentId, o.identityRegistry)).some((c) => isAddressEqual(c, wallet));
      } catch (e) {
        wrap(e, "reading the identity registry");
      }
    },
    async tokenDecimals(token) {
      try {
        return Number(await pub.readContract({ address: token, abi: ERC20_ABI, functionName: "decimals" }));
      } catch (e) {
        wrap(e, "reading the token's decimals");
      }
    },
    async tokenBalance(token, who) {
      try {
        return await pub.readContract({ address: token, abi: ERC20_ABI, functionName: "balanceOf", args: [who] });
      } catch (e) {
        wrap(e, "reading a token balance");
      }
    },
    giveFeedback: (args) =>
      write("reputation feedback", { address: o.reputationRegistry, abi: REPUTATION_REGISTRY_ABI, functionName: "giveFeedback", args }),
    async feedbackLogs(agentIds) {
      if (agentIds.length === 0) return [];
      try {
        const args = { agentId: agentIds.map((id) => parseAgentId(id)), clientAddress: account.address };
        const latest = await pub.getBlockNumber();
        // One request for the whole range first; an RPC that limits the span of `eth_getLogs` gets it in halves.
        const logs = await collectLogs(
          (from, to) => pub.getLogs({ address: o.reputationRegistry, event: NEW_FEEDBACK, args, fromBlock: from, toBlock: to }),
          fromBlock,
          latest,
        );
        const wanted = logs.filter((l) => l.blockNumber !== null && l.transactionHash !== null);
        const times = new Map<bigint, number | null>();
        await Promise.all(
          [...new Set(wanted.map((l) => l.blockNumber!))].map(async (n) => {
            let at = blockTimes.get(n) ?? null;
            if (at === null) {
              try {
                at = Number((await pub.getBlock({ blockNumber: n })).timestamp);
                if (blockTimes.size >= 2000) blockTimes.clear();
                blockTimes.set(n, at);
              } catch {
                at = null; // the time only decorates the line
              }
            }
            times.set(n, at);
          }),
        );
        const out: FeedbackLog[] = wanted.map((l) => ({
          agentId: String(l.args.agentId!),
          index: Number(l.args.feedbackIndex ?? 0n),
          value: l.args.value ?? 0n,
          valueDecimals: l.args.valueDecimals ?? 0,
          tag1: l.args.tag1 ?? "",
          tag2: l.args.tag2 ?? "",
          endpoint: l.args.endpoint ?? "",
          tx: l.transactionHash!.toLowerCase() as Hex,
          at: times.get(l.blockNumber!) ?? null,
        }));
        return out;
      } catch (e) {
        wrap(e, "reading the reputation registry");
      }
    },
  };
}

const ESCROW_RETRY_SECONDS = [2, 4, 8, 16, 30];

/**
 * Reads `[from, to]` with `read`, halving the span whenever a read fails (RPC providers cap the block range of
 * `eth_getLogs`), in order, with a bounded number of requests. Throws the last error when it cannot be done.
 */
export async function collectLogs<T>(
  read: (from: bigint, to: bigint) => Promise<T[]>,
  from: bigint,
  to: bigint,
  o: { minSpan?: bigint; budget?: number } = {},
): Promise<T[]> {
  if (to < from) return [];
  const minSpan = o.minSpan ?? 5_000n;
  const budget = { left: o.budget ?? 40 };
  const go = async (a: bigint, b: bigint): Promise<T[]> => {
    if (budget.left-- <= 0) throw new ChainError("the log range is too large for this RPC");
    try {
      return await read(a, b);
    } catch (e) {
      if (b - a < minSpan) throw e;
      const mid = a + (b - a) / 2n;
      const head = await go(a, mid);
      return [...head, ...(await go(mid + 1n, b))];
    }
  };
  return go(from, to);
}

const NEW_FEEDBACK = getAbiItem({ abi: REPUTATION_REGISTRY_ABI, name: "NewFeedback" });
/** The escrow events whose first indexed argument is an agreement id (the others, like `OwnershipTransferred`, are not about one). */
const ESCROW_AGREEMENT_EVENTS = [
  getAbiItem({ abi: ESCROW_ABI, name: "Locked" }),
  getAbiItem({ abi: ESCROW_ABI, name: "Delivered" }),
  getAbiItem({ abi: ESCROW_ABI, name: "Disputed" }),
  getAbiItem({ abi: ESCROW_ABI, name: "Released" }),
  getAbiItem({ abi: ESCROW_ABI, name: "Refunded" }),
  getAbiItem({ abi: ESCROW_ABI, name: "Resolved" }),
  getAbiItem({ abi: ESCROW_ABI, name: "DisputeExpired" }),
  getAbiItem({ abi: ESCROW_ABI, name: "ArbiterReassigned" }),
] as const;
/** Block number → timestamp; blocks never change, so entries live for the process (bounded). */
const blockTimes = new Map<bigint, number>();

/**
 * Reads the escrow's arbiter/verifier and checks them against the configuration. An RPC that cannot be reached yet is
 * retried with backoff (the caller keeps serving static files meanwhile); a mismatch is a configuration error and throws.
 */
export async function waitForEscrow(
  chain: Pick<EscrowChain, "escrowSettings">,
  config: { arbiter: Address; verifier: Address | null },
  o: { sleep?: (ms: number) => Promise<void>; log?: (msg: string) => void } = {},
): Promise<void> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    let settings: { arbiter: Address; verifier: Address };
    try {
      settings = await chain.escrowSettings();
    } catch (e) {
      if (!(e instanceof ChainError)) throw e;
      const wait = ESCROW_RETRY_SECONDS[Math.min(attempt, ESCROW_RETRY_SECONDS.length - 1)]!;
      o.log?.(`[api] escrow not readable yet (${e.message}); retrying in ${wait}s`);
      await sleep(wait * 1000);
      continue;
    }
    assertEscrowSettings(settings, config);
    return;
  }
}
