/**
 * `sealcove-mcp verify`: checks a task's public proof (`GET /api/proof/:taskId`) against the escrow read directly over
 * RPC. No wallet. The server only says what to look up: the escrow address is pinned in the package, and every amount,
 * address, state and receipt hash reported comes from the chain.
 */
import { parseArgs } from "node:util";
import {
  CHAIN_ID,
  DEFAULT_RPC_URL,
  DEPLOYMENT,
  ESCROW_ABI,
  MILESTONE_STATUSES,
  formatUsdg,
  parseUsdg,
  receiptHashOf,
  robinhoodChain,
  termsHashOf,
  type AgreementTuple,
  type Hex,
  type MilestoneStatus,
  type Verifier,
} from "@sealcove/core";
import {
  createPublicClient,
  getAddress,
  http,
  isAddress,
  isAddressEqual,
  parseEventLogs,
  zeroHash,
  type Address,
  type PublicClient,
} from "viem";
import { z } from "zod";

const address = z.string().refine((v): v is Address => isAddress(v, { strict: false }), "not an address");
const bytes32 = z.string().refine((v): v is Hex => /^0x[0-9a-fA-F]{64}$/.test(v), "not a 32-byte hex value");
const usdg = z.string().regex(/^\d{1,30}(\.\d{1,6})?$/);
const txLink = z.object({ hash: z.string() }).nullable();

/** The parts of the proof that are checked; everything else in it is ignored. */
const PROOF = z.object({
  task: z.object({
    id: z.string(),
    requester: address,
    worker: address.nullable(),
    commitment: bytes32,
    deadlineAt: z.number().int().nullable(),
    reviewWindowHours: z.number().int(),
  }),
  chain: z.object({ chainId: z.number(), escrow: address }),
  milestones: z.array(
    z.object({
      index: z.number().int().min(0),
      amountUsdg: usdg,
      status: z.enum(MILESTONE_STATUSES),
      agreementId: bytes32.nullable(),
      receipt: z.object({ artifactHash: bytes32, note: z.string(), verifier: z.unknown() }).nullable(),
      releaseHow: z.number().int().nullable(),
      resolution: z.object({ toPayeeUsdg: usdg, toPayerUsdg: usdg, tx: z.string() }).nullable(),
      txs: z.object({ release: txLink, refund: txLink, resolve: txLink }),
    }),
  ),
});
type Proof = z.infer<typeof PROOF>;
type ProofMilestone = Proof["milestones"][number];

export interface MilestoneCheck {
  index: number;
  agreementId: Hex | null;
  /** `pending` when the escrow holds no agreement. */
  chainStatus: MilestoneStatus;
  payee: Address | null;
  /** The amount locked, as the chain holds it. */
  amountUsdg: string | null;
  /** The chain holds a receipt hash and it is the hash of the published receipt. */
  deliveryRecorded: boolean;
  /** What the worker was paid; null when the chain could not show it. */
  paidUsdg: string | null;
  mismatches: string[];
}

export interface VerifyReport {
  taskId: string;
  ok: boolean;
  escrow: Address;
  milestones: MilestoneCheck[];
  /** Mismatches that concern the task as a whole. */
  mismatches: string[];
  notChecked: string;
}

export type ChainReader = Pick<PublicClient, "getChainId" | "readContract" | "getTransactionReceipt">;

const NOT_CHECKED = "whether the work meets the requirements (the brief and the delivery are sealed)";

/** What a settlement transaction paid the worker for this agreement, according to the escrow's own events. */
async function settlementOf(chain: ChainReader, escrow: Address, id: Hex, tx: Hex, amount: bigint) {
  const receipt = await chain.getTransactionReceipt({ hash: tx });
  if (receipt.status !== "success") return null;
  const logs = parseEventLogs({ abi: ESCROW_ABI, logs: receipt.logs, eventName: ["Released", "Refunded", "Resolved"] }).filter(
    (l) => isAddressEqual(l.address, escrow) && l.args.id.toLowerCase() === id.toLowerCase(),
  );
  let toPayee: bigint | null = null;
  let how: number | null = null;
  for (const l of logs) {
    if (l.eventName === "Released") {
      toPayee = amount;
      how = l.args.how;
    } else if (l.eventName === "Refunded") toPayee = 0n;
    else if (l.eventName === "Resolved") toPayee = l.args.toPayee;
  }
  return toPayee === null ? null : { toPayee, how };
}

async function checkMilestone(chain: ChainReader, escrow: Address, proof: Proof, m: ProofMilestone): Promise<MilestoneCheck> {
  const out: MilestoneCheck = {
    index: m.index,
    agreementId: m.agreementId,
    chainStatus: "pending",
    payee: null,
    amountUsdg: null,
    deliveryRecorded: false,
    paidUsdg: "0",
    mismatches: [],
  };
  const bad = (text: string) => out.mismatches.push(text);
  // `MILESTONE_STATUSES` is in the order of the contract's `Status` enum, with `pending` for `None`
  const a = m.agreementId
    ? ((await chain.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "agreements", args: [m.agreementId] })) as AgreementTuple)
    : null;
  if (a) out.chainStatus = MILESTONE_STATUSES[a[4]]!;
  if (out.chainStatus !== m.status) bad(`status: the server says ${m.status}, the chain says ${out.chainStatus}`);
  if (!a || out.chainStatus === "pending") {
    if (m.receipt) bad("the server publishes a delivery receipt, but the chain holds no agreement for it");
    if (m.resolution) bad("the server publishes a settlement, but the chain holds no agreement for it");
    return out;
  }

  const [payer, payee, amount, deadline, , termsHash, reviewWindow, , , , , receiptHash] = a;
  const { task } = proof;
  out.payee = payee;
  out.amountUsdg = formatUsdg(amount);
  if (!isAddressEqual(payer, task.requester)) bad(`payer: the chain says ${payer}, the server names ${task.requester}`);
  if (!task.worker || !isAddressEqual(payee, task.worker)) bad(`payee: the chain says ${payee}, the server names ${task.worker ?? "no worker"}`);
  if (amount !== parseUsdg(m.amountUsdg)) bad(`amount: the chain holds ${out.amountUsdg} USDG, the server says ${m.amountUsdg}`);
  // the terms hash is what ties the agreement to this task and not to another one of the same parties
  if (termsHash.toLowerCase() !== termsHashOf(task.commitment).toLowerCase()) bad("terms: the agreement was locked for other terms than the task's commitment");
  if (task.deadlineAt === null || deadline !== BigInt(task.deadlineAt)) bad("deadline: differs from the one on chain");
  if (reviewWindow !== task.reviewWindowHours * 3600) bad("review window: differs from the one on chain");

  if (receiptHash === zeroHash) {
    if (m.receipt) bad("delivery: the server publishes a receipt, but no delivery is recorded on chain");
  } else if (!m.receipt) {
    bad("delivery: the chain records a delivery, but the server publishes no receipt");
  } else if (receiptHashOf({ ...m.receipt, verifier: m.receipt.verifier as Verifier | null }).toLowerCase() !== receiptHash.toLowerCase()) {
    bad("receipt: the hash of the published receipt is not the one recorded on chain");
  } else out.deliveryRecorded = true;

  const final = out.chainStatus === "released" || out.chainStatus === "refunded" || out.chainStatus === "split";
  if (!final) {
    if (m.resolution) bad("settlement: the server publishes one, but the agreement is still open on chain");
    return out;
  }
  let toPayee = out.chainStatus === "released" ? amount : out.chainStatus === "refunded" ? 0n : null;
  const tx = [m.resolution?.tx, m.txs.release?.hash, m.txs.refund?.hash, m.txs.resolve?.hash].find(
    (h): h is Hex => bytes32.safeParse(h).success && h !== zeroHash,
  );
  if (tx) {
    const settled = await settlementOf(chain, escrow, m.agreementId!, tx, amount).catch((e: Error) => {
      if (e.name !== "TransactionReceiptNotFoundError") throw e;
      return null;
    });
    if (!settled) bad(`settlement: transaction ${tx} does not settle this agreement`);
    else {
      if (toPayee !== null && settled.toPayee !== toPayee) bad("settlement: the published transaction disagrees with the agreement's state");
      toPayee = settled.toPayee;
      if (settled.how !== null && m.releaseHow !== null && settled.how !== m.releaseHow) bad("settlement: the chain released it in another way than the server says");
    }
  } else if (toPayee === null) {
    bad("settlement: the split cannot be checked, the server publishes no settlement transaction");
  }
  out.paidUsdg = toPayee === null ? null : formatUsdg(toPayee);
  if (m.resolution && toPayee !== null && (parseUsdg(m.resolution.toPayeeUsdg) !== toPayee || parseUsdg(m.resolution.toPayerUsdg) !== amount - toPayee)) {
    bad(`settlement: the chain paid the worker ${formatUsdg(toPayee)} USDG, the server says ${m.resolution.toPayeeUsdg}`);
  }
  return out;
}

export async function verifyProof(raw: unknown, chain: ChainReader, o: { taskId: string; escrow: Address; milestone?: number }): Promise<VerifyReport> {
  const parsed = PROOF.safeParse(raw);
  if (!parsed.success) throw new Error(`the server's proof is malformed: ${parsed.error.issues[0]?.path.join(".")}`);
  const proof = parsed.data;
  const chainId = await chain.getChainId();
  if (chainId !== CHAIN_ID) throw new Error(`the RPC serves chain ${chainId}, not ${CHAIN_ID}`);

  const mismatches: string[] = [];
  if (proof.task.id !== o.taskId) mismatches.push("the server answered with another task");
  if (proof.chain.chainId !== CHAIN_ID) mismatches.push(`the server names chain ${proof.chain.chainId}, not ${CHAIN_ID}`);
  if (!isAddressEqual(proof.chain.escrow, o.escrow)) mismatches.push(`the server names escrow ${proof.chain.escrow}, the pinned one is ${o.escrow}`);
  const ids = proof.milestones.flatMap((m) => m.agreementId?.toLowerCase() ?? []);
  if (new Set(ids).size !== ids.length) mismatches.push("two milestones point at the same agreement");

  const wanted = o.milestone === undefined ? proof.milestones : proof.milestones.filter((m) => m.index === o.milestone);
  if (o.milestone !== undefined && wanted.length !== 1) throw new Error(`the task has no milestone ${o.milestone}`);
  const milestones: MilestoneCheck[] = [];
  for (const m of wanted) milestones.push(await checkMilestone(chain, o.escrow, proof, m));

  return {
    taskId: o.taskId,
    ok: mismatches.length === 0 && milestones.every((m) => m.mismatches.length === 0),
    escrow: o.escrow,
    milestones,
    mismatches,
    notChecked: NOT_CHECKED,
  };
}

function reportText(r: VerifyReport): string {
  const paid = (m: MilestoneCheck) =>
    m.paidUsdg === null ? "unknown" : m.paidUsdg === "0" ? "no" : m.paidUsdg === m.amountUsdg ? `yes, ${m.paidUsdg} USDG` : `partly, ${m.paidUsdg} of ${m.amountUsdg} USDG`;
  const count = r.mismatches.length + r.milestones.reduce((n, m) => n + m.mismatches.length, 0);
  return [
    `Task ${r.taskId}, checked against escrow ${r.escrow}`,
    ...r.mismatches.map((x) => `MISMATCH: ${x}`),
    ...r.milestones.flatMap((m) => [
      "",
      `Milestone ${m.index}: ${m.chainStatus} on chain${m.payee ? `, ${m.amountUsdg} USDG for ${m.payee}` : ""}`,
      `  delivery recorded on chain: ${m.deliveryRecorded ? "yes" : "no"}`,
      `  paid: ${paid(m)}`,
      ...m.mismatches.map((x) => `  MISMATCH: ${x}`),
    ]),
    "",
    `NOT checked: ${r.notChecked}.`,
    r.ok ? "OK: what was checked matches the chain." : `FAILED: ${count} mismatch(es).`,
  ].join("\n");
}

export async function verifyCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { json: { type: "boolean" }, rpc: { type: "string" } } });
  const [taskId, index, ...extra] = positionals;
  if (!taskId || !/^[0-9a-f]{16}$/.test(taskId) || (index !== undefined && !/^\d{1,3}$/.test(index)) || extra.length) {
    throw new Error("usage: sealcove-mcp verify <taskId> [milestone] [--json] [--rpc URL]");
  }
  const base = new URL(process.env.SEALCOVE_URL?.trim() || DEPLOYMENT.url).origin;
  const rpc = values.rpc ?? (process.env.SEALCOVE_RPC_URL?.trim() || DEFAULT_RPC_URL);
  // the user's own pin (a dev chain, another deployment) or the one shipped here; never the server's
  const escrow = getAddress(process.env.SEALCOVE_ESCROW?.trim() || DEPLOYMENT.escrow);
  const res = await fetch(`${base}/api/proof/${taskId}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${base} answered ${res.status} for the proof of task ${taskId}`);
  const report = await verifyProof(await res.json(), createPublicClient({ chain: robinhoodChain(rpc), transport: http(rpc) }), {
    taskId,
    escrow,
    milestone: index === undefined ? undefined : Number(index),
  });
  console.log(values.json ? JSON.stringify(report, null, 2) : reportText(report));
  return report.ok ? 0 : 1;
}
