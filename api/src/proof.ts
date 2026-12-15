import { Status, formatUsdg, txUrl, type Hex, type MilestoneStatus, type PublicMilestone, type Receipt } from "@sealcove/core";
import type { Address } from "viem";
import { agreementMismatch, type Agreement } from "./chain.ts";
import {
  MILESTONE_OF_CHAIN,
  expectedAgreement,
  loadTask,
  serializeMilestone,
  type Deps,
  type Loaded,
  type MilestoneRow,
} from "./model.ts";
import { isTeamTest } from "./team.ts";

/** How long a live agreement read is reused: a public page must not turn every view into five RPC calls. */
const LIVE_TTL_SECONDS = 10;
const LIVE_CACHE_MAX = 1000;

interface Link {
  hash: Hex;
  url: string;
}

export interface ProofMilestone {
  index: number;
  amountUsdg: string;
  status: MilestoneStatus;
  agreementId: Hex | null;
  deliveries: number;
  reviewEndsAt: number | null;
  receipt: (Receipt & { receiptHash: Hex }) | null;
  txs: Record<"lock" | "deliver" | "dispute" | "claim" | "release" | "refund" | "resolve" | "reputation", Link | null>;
  dispute: PublicMilestone["dispute"];
  resolution: PublicMilestone["resolution"];
  releaseHow: PublicMilestone["releaseHow"];
  onChain: {
    status: keyof typeof Status;
    payer: Address;
    payee: Address;
    amountUsdg: string;
    deadline: number;
    termsHash: Hex;
    reviewWindow: number;
    reviewEnds: number;
    disputedAt: number;
    arbiter: Address;
    verifier: Address;
    receiptHash: Hex;
    /** True when the server's record of this milestone is exactly what the chain holds. */
    consistent: boolean;
  } | null;
}

export interface Proof {
  version: 1;
  generatedAt: number;
  task: {
    id: string;
    state: string;
    category: string;
    summary: string;
    requester: Address;
    worker: Address | null;
    /** A real-money test between wallets the SeaLCove team runs (see `/api/config` `teamTestWallets`). */
    teamTest: boolean;
    workerAgentId: string | null;
    bountyUsdg: string;
    deadlineHours: number;
    reviewWindowHours: number;
    autoRelease: boolean;
    deadlineAt: number | null;
    commitment: Hex;
    termsHash: Hex;
    createdAt: number;
    updatedAt: number;
  };
  chain: {
    chainId: number;
    escrow: Address;
    explorerUrl: string;
    arbiter: Address;
    verifier: Address | null;
    identityRegistry: Address;
    reputationRegistry: Address;
  };
  milestones: ProofMilestone[];
  reputation: { agentId: string; registry: Address; feedbacks: { milestone: number; tx: Link }[] } | null;
  /** False when at least one live on-chain read failed (those milestones carry `onChain: null`). */
  live: boolean;
}

const STATUS_NAME = Object.fromEntries(Object.entries(Status).map(([name, n]) => [n, name])) as Record<number, keyof typeof Status>;

/**
 * The public proof of a task: everything a third party needs to check the job against the chain, and nothing sealed.
 * No boxes, brief, evidence contents, applicants, session data or secrets ever enter this object.
 */
export function createProof(d: Deps): (taskId: string) => Promise<Proof> {
  const cache = new Map<string, { at: number; agreement: Agreement | null }>();

  /** The cache key includes what the record says about the milestone, so any recorded change forces a fresh read. */
  async function live(m: MilestoneRow): Promise<Agreement | null> {
    const now = d.now();
    const key = `${m.agreement_id}:${m.status}:${m.review_ends_at}:${m.deliveries}`;
    const hit = cache.get(key);
    if (hit && now - hit.at < LIVE_TTL_SECONDS) return hit.agreement;
    let agreement: Agreement | null = null;
    try {
      const a = await d.chain.readAgreement(m.agreement_id!);
      agreement = a.status === Status.None ? null : a;
    } catch {
      return null; // a failed read is not cached: the next view retries
    }
    if (agreement !== null) {
      if (cache.size >= LIVE_CACHE_MAX) cache.clear();
      cache.set(key, { at: now, agreement });
    }
    return agreement;
  }

  const link = (tx: Hex | null): Link | null => (tx ? { hash: tx, url: txUrl(tx, d.config.explorerUrl) } : null);

  async function milestone(t: Loaded, m: MilestoneRow): Promise<{ out: ProofMilestone; readable: boolean }> {
    const pub = serializeMilestone(m);
    let onChain: ProofMilestone["onChain"] = null;
    let readable = true;
    if (m.agreement_id && m.status !== "pending") {
      const a = await live(m);
      if (a) {
        const consistent = agreementMismatch(a, expectedAgreement(t, m)) === null && MILESTONE_OF_CHAIN[a.status] === m.status;
        onChain = {
          status: STATUS_NAME[a.status]!,
          payer: a.payer,
          payee: a.payee,
          amountUsdg: formatUsdg(a.amount),
          deadline: Number(a.deadline),
          termsHash: a.termsHash,
          reviewWindow: a.reviewWindow,
          reviewEnds: Number(a.reviewEnds),
          disputedAt: Number(a.disputedAt),
          arbiter: a.arbiter,
          verifier: a.verifier,
          receiptHash: a.receiptHash,
          consistent,
        };
      } else readable = false;
    }
    return {
      readable,
      out: {
        index: m.idx,
        amountUsdg: pub.amountUsdg,
        status: m.status,
        agreementId: m.agreement_id,
        deliveries: m.deliveries,
        reviewEndsAt: m.review_ends_at,
        receipt: pub.receipt && m.receipt_hash ? { ...pub.receipt, receiptHash: m.receipt_hash } : null,
        txs: {
          lock: link(m.lock_tx),
          deliver: link(m.deliver_tx),
          dispute: link(m.dispute_tx),
          claim: link(m.claim_tx),
          release: link(m.release_tx),
          refund: link(m.refund_tx),
          resolve: link(m.resolve_tx),
          reputation: link(m.reputation_tx),
        },
        dispute: pub.dispute,
        resolution: pub.resolution,
        releaseHow: pub.releaseHow,
        onChain,
      },
    };
  }

  return async (taskId) => {
    const t = loadTask(d.db, taskId);
    const built = await Promise.all(t.ms.map((m) => milestone(t, m)));
    const feedbacks = t.ms
      .filter((m) => m.reputation_tx)
      .map((m) => ({ milestone: m.idx, tx: link(m.reputation_tx)! }));
    return {
      version: 1,
      generatedAt: d.now(),
      task: {
        id: t.row.id,
        state: t.row.state,
        category: t.row.category,
        summary: t.row.summary,
        requester: t.row.requester,
        worker: t.row.worker,
        teamTest: isTeamTest(d.config.teamTestWallets, t.row.requester, t.row.worker),
        workerAgentId: t.row.worker_agent_id,
        bountyUsdg: formatUsdg(BigInt(t.row.bounty_atomic)),
        deadlineHours: t.row.deadline_hours,
        reviewWindowHours: t.row.review_window_hours,
        autoRelease: t.row.auto_release === 1,
        deadlineAt: t.row.deadline_at,
        commitment: t.row.commitment,
        termsHash: t.row.terms_hash,
        createdAt: t.row.created_at,
        updatedAt: t.row.updated_at,
      },
      chain: {
        chainId: d.config.chainId,
        escrow: d.config.escrow,
        explorerUrl: d.config.explorerUrl,
        arbiter: d.config.arbiter,
        verifier: d.config.verifier,
        identityRegistry: d.config.reputation.identityRegistry,
        reputationRegistry: d.config.reputation.reputationRegistry,
      },
      milestones: built.map((b) => b.out),
      reputation: t.row.worker_agent_id
        ? { agentId: t.row.worker_agent_id, registry: d.config.reputation.reputationRegistry, feedbacks }
        : null,
      live: built.every((b) => b.readable),
    };
  };
}
