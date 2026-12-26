import type { Hex } from "./bytes.ts";
import type { Verifier } from "./terms.ts";

export const TASK_STATES = ["open", "locking", "working", "paid", "refunded", "closed", "cancelled"] as const;
export type TaskState = (typeof TASK_STATES)[number];
export const FINAL_TASK_STATES: readonly TaskState[] = ["paid", "refunded", "closed", "cancelled"];

export const MILESTONE_STATUSES = ["pending", "locked", "delivered", "disputed", "released", "refunded", "split"] as const;
export type MilestoneStatus = (typeof MILESTONE_STATUSES)[number];

export const CATEGORIES = ["research", "code", "data", "content", "ops", "integration", "other"] as const;
export type Category = (typeof CATEGORIES)[number];

export type Role = "requester" | "worker" | "applicant" | "viewer";
export type BoxKind = "brief-requester" | "brief-worker" | "delivery";

export interface Receipt {
  artifactHash: Hex;
  verifier: Verifier | null;
  note: string;
  deliveredAt: number;
}

export interface MilestoneDispute {
  openedAt: number;
  /** When `expireDispute` becomes callable (openedAt + arbiter timeout). */
  expiresAt: number;
  /** Number of evidence boxes on file (requester's and worker's); their contents are sealed to the arbiter. */
  evidence: number;
}

export interface MilestoneResolution {
  toPayeeUsdg: string;
  toPayerUsdg: string;
  tx: Hex;
  /** "arbiter": the arbiter's `resolve`; "timeout": `expireDispute` split the amount (half, rounded down, to the worker; the rest to the payer). */
  how: "arbiter" | "timeout";
}

export interface PublicMilestone {
  index: number;
  amountUsdg: string;
  status: MilestoneStatus;
  agreementId: Hex | null;
  salt: Hex | null;
  lockTx: Hex | null;
  releaseTx: Hex | null;
  refundTx: Hex | null;
  deliveredTx: Hex | null;
  disputeTx: Hex | null;
  claimTx: Hex | null;
  resolveTx: Hex | null;
  receipt: Receipt | null;
  deliveries: number;
  /** Unix seconds when the review window closes; null until delivered. */
  reviewEndsAt: number | null;
  dispute: MilestoneDispute | null;
  resolution: MilestoneResolution | null;
  /** `Released.how`: 0 payer, 1 payer signature, 2 claim after the window, 3 attestation, 4 arbiter. */
  releaseHow: 0 | 1 | 2 | 3 | 4 | null;
  /** ERC-8004 feedback transaction for this paid milestone. */
  reputationTx: Hex | null;
}

export interface PublicTask {
  id: string;
  state: TaskState;
  category: Category;
  summary: string;
  requester: Hex;
  requesterKey: Hex;
  /** X-Wing public key (v2 boxes); null when the requester only has an X25519 key. */
  requesterKeyPq: Hex | null;
  /** The requester wallet's signature over its sealing keys (`keyBindingTypedData`); null when it did not sign them. */
  requesterKeySig: Hex | null;
  worker: Hex | null;
  workerKey: Hex | null;
  workerKeyPq: Hex | null;
  workerKeySig: Hex | null;
  /** ERC-8004 agent id of the worker, verified against the Identity Registry; null if none. */
  workerAgentId: string | null;
  bountyUsdg: string;
  deadlineHours: number;
  reviewWindowHours: number;
  autoRelease: boolean;
  deadlineAt: number | null;
  commitment: Hex;
  termsHash: Hex;
  milestones: PublicMilestone[];
  requests: number;
  /**
   * True when the requester is one of the SeaLCove team's test wallets (`AppConfig.teamTestWallets`) and the task has no
   * worker yet or its worker is one too: real money, moved by the team to test the product. Computed on read.
   */
  teamTest: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface TaskBox {
  kind: BoxKind;
  hash: Hex;
  to: Hex;
  box: string;
  milestone: number | null;
}

export interface TaskRequest {
  worker: Hex;
  workerKey: Hex;
  workerKeyPq: Hex | null;
  workerKeySig: Hex | null;
  /** ERC-8004 agent id the applicant proved control of, if any. */
  agentId: string | null;
  pitch: string;
  createdAt: number;
}

/** A requester's request for changes on one delivery. The box is sealed to the worker and null for anyone else. */
export interface TaskRevision {
  milestone: number;
  /** Which delivery it answers: 1 for the first. */
  delivery: number;
  hash: Hex;
  box: string | null;
  createdAt: number;
}

/** The plaintext inside a revision box. */
export interface RevisionNote {
  v: 1;
  milestone: number;
  note: string;
}

export interface TaskDetail {
  task: PublicTask;
  role: Role;
  boxes: TaskBox[];
  revisions: TaskRevision[];
  requests: TaskRequest[];
}

export interface Payout {
  taskId: string;
  milestone: number;
  usdg: string;
  tx: Hex;
  txUrl: string;
  at: number;
}

/** A payout on the public stats feed: the payout plus the task's public summary, category, bounty and the worker paid. */
export interface StatsPayout extends Payout {
  summary: string;
  category: Category;
  worker: Hex;
  /** The whole task's bounty (the payout `usdg` is one milestone's share). */
  bountyUsdg: string;
  /** The task is a team test (see `PublicTask.teamTest`). */
  teamTest: boolean;
}

/** Which activity a public listing covers: everything, without team tests, or team tests only (`?team=`). */
export type TeamFilter = "include" | "exclude" | "only";

export interface AgentRecord {
  address: Hex;
  tasksWorked: number;
  milestonesDelivered: number;
  milestonesReleased: number;
  milestonesRefunded: number;
  usdgEarned: string;
  firstActivity: number | null;
  lastActivity: number | null;
  /** The wallet is one of the SeaLCove team's test wallets. */
  teamTest: boolean;
  payouts?: Payout[];
  tasks?: { taskId: string; state: TaskState }[];
}

export interface Stats {
  tasks: { posted: number; open: number; working: number; paid: number; refunded: number; cancelled: number };
  money: { lockedUsdg: string; paidUsdg: string; refundedUsdg: string; averageTaskUsdg: string; lastPayoutAt: number | null };
  people: { requesters: number; agents: number; agentsPaid: number };
  speed: { medianLockToFirstReleaseHours: number | null };
  recentPayouts: StatsPayout[];
  /** Team-test activity inside all activity, whatever `?team=` restricts the other fields to. */
  teamTest: { tasks: { posted: number; paid: number }; paidUsdg: string; agentsPaid: number };
}

/** How a task left the market. `closed` = money moved but not all to one side (a split, or a mix of released and refunded). */
export type FinishedResult = "paid" | "refunded" | "closed" | "cancelled";

/** One task that left the market. Only fields the board, `/api/proof` and `/api/agents` already publish. */
export interface FinishedTask {
  taskId: string;
  summary: string;
  category: Category;
  result: FinishedResult;
  bountyUsdg: string;
  /** What reached the worker (released milestones plus the worker's share of splits). */
  paidUsdg: string;
  /** What returned to the requester (refunded milestones plus the requester's share of splits). */
  refundedUsdg: string;
  /** Milestones the task was posted with. */
  milestones: number;
  /** The worker whose milestones were funded; null when nothing was ever locked. */
  worker: Hex | null;
  finishedAt: number;
  /** Transaction that paid the worker last (release, claim, attestation or arbiter ruling); null when nothing was paid. */
  releaseTx: Hex | null;
  /** Transaction that returned money to the requester last; null when nothing was returned. */
  refundTx: Hex | null;
  txUrls: { release: string | null; refund: string | null };
  /** The task is a team test (see `PublicTask.teamTest`). */
  teamTest: boolean;
}

export interface FinishedPage {
  items: FinishedTask[];
  /** Totals per result across every finished task that passes `?team=`, whatever `?result=` says. */
  counts: { all: number } & Record<FinishedResult, number>;
  nextCursor: string | null;
}

/** One ERC-8004 feedback entry SeaLCove's relayer wrote for a paid milestone, read from the Reputation Registry. */
export interface ReputationLine {
  /** The registry's per-client feedback index. */
  index: number;
  /** USDG atomic units (6 decimals) as written on chain. */
  value: string;
  valueUsdg: string;
  tag1: string;
  tag2: string;
  /** The proof URL the relayer recorded as the feedback endpoint. */
  endpoint: string;
  /** The SeaLCove task this feedback is for, when the recorded transaction belongs to a known milestone. */
  taskId: string | null;
  milestone: number | null;
  tx: Hex;
  txUrl: string;
  /** Block timestamp of the feedback; null when the block could not be read. */
  at: number | null;
}

export interface ReputationAgent {
  address: Hex;
  agentId: string;
  /** Feedback entries the relayer wrote; null while the registry is unreadable. */
  lines: number | null;
  /** Average value in USDG (exact decimal); null without lines or while unreadable. */
  average: string | null;
  lastAt: number | null;
}

export interface ReputationIndex {
  generatedAt: number;
  /** False when the server writes no feedback (REPUTATION_ENABLED=0). */
  enabled: boolean;
  /** False when the registry could not be read: agents then carry `lines: null`. Nothing is guessed. */
  available: boolean;
  registry: Hex;
  identityRegistry: Hex;
  /** The only client address whose feedback is listed: SeaLCove's relayer. */
  writer: Hex;
  agents: ReputationAgent[];
}

export interface ReputationDetail {
  generatedAt: number;
  enabled: boolean;
  available: boolean;
  registry: Hex;
  identityRegistry: Hex;
  writer: Hex;
  agentId: string;
  address: Hex;
  lines: ReputationLine[] | null;
  count: number | null;
  average: string | null;
  totalUsdg: string | null;
  lastAt: number | null;
}

/** The holder-utility token a deployment announced (`TOKEN_ADDRESS` set); see docs/protocol.md "Holder utility". */
export interface TokenInfo {
  address: Hex;
  symbol: string;
  /** Whole tokens a wallet must hold to count as a holder (compared against `balanceOf / 10^decimals`). */
  holderMin: number;
  /** Minutes an open task is listed to holders only, counted from its publication. */
  firstLookMinutes: number;
  /** Per-wallet write limits (writes per minute, tasks and requests per day) are this many times higher for holders. */
  limitMultiplier: number;
}

export interface AppConfig {
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  usdg: { address: Hex; name: string; version: string; decimals: number };
  escrow: Hex;
  pilotCapUsdg: string;
  minMilestoneUsdg: string;
  maxMilestones: number;
  relayer: Hex;
  arbiter: Hex;
  /** The server-held verifier key's address; null when auto-release is not enabled. */
  verifier: Hex | null;
  /** The arbiter's X25519 / X-Wing sealing keys; null until the arbiter registers them. */
  arbiterKey: Hex | null;
  arbiterKeyPq: Hex | null;
  /** The arbiter wallet's signature over those keys; null when it did not sign them. */
  arbiterKeySig: Hex | null;
  reviewWindowDefaultHours: number;
  reviewWindowMinHours: number;
  reviewWindowMaxHours: number;
  arbiterTimeoutDays: number;
  reputationRegistry: Hex;
  identityRegistry: Hex;
  /** Wallets the SeaLCove team runs to test the product; tasks between them are labelled team tests. Empty when none. */
  teamTestWallets: Hex[];
  /** The holder-utility token; null while the deployment has none (the vote, holder perks and `#/vote` are then off). */
  token: TokenInfo | null;
  /** The Task Drafter (`POST /api/draft`): who receives the description, and free drafts per address a day. Null or absent: off. */
  drafter?: { modelHost: string; perDay: number; holderPerDay: number } | null;
  /** True when the server has the contract scanner. */
  scanner?: boolean;
  /** True when the server sends Telegram alerts (`/api/telegram`). */
  telegram?: boolean;
}

/** One entry of the weekly vote's ballot. */
export interface VoteOption {
  id: string;
  title: string;
  text: string;
}

/** A vote week: Monday 00:00 UTC (`start`) to the next Monday 00:00 UTC (`end`), unix seconds. */
export interface VoteWeek {
  start: number;
  end: number;
}

export interface VoteTally {
  choice: string;
  /** The ballot title; the id itself for a choice that has since left the ballot. */
  title: string;
  voters: number;
  /** Token balance of this choice's voters at the close, in whole tokens (decimal string). */
  weight: string;
}

/** A closed week. Frozen at the first request after the boundary and never changed afterwards. */
export interface VoteResult {
  week: VoteWeek;
  closedAt: number;
  voters: number;
  totalWeight: string;
  /** Heaviest first. */
  tally: VoteTally[];
}

/** `GET /api/vote`. The current week shows the number of voters only: no tally and no weights until it closes. */
export interface VoteStatus {
  ballot: VoteOption[];
  week: VoteWeek;
  voters: number;
  /** Newest first. */
  results: VoteResult[];
  /** Present when signed in: the wallet's choice this week, or null. */
  yourVote?: string | null;
  /** Present when signed in: whether the wallet holds `token.holderMin` right now (false when the balance cannot be read). */
  isHolder?: boolean;
}
