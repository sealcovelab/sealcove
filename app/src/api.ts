import type { AgentRecord, AppConfig, FinishedPage, FinishedResult, Hex, ReputationDetail, ReputationIndex, MilestoneStatus, PublicTask, Stats, TaskDetail, TaskState, TeamFilter, Category, Verifier, VoteStatus, VoteWeek } from "@sealcove/core";
import type { CheckRequest, CheckResult } from "./check-model.ts";
import type { ScanState } from "./scan-model.ts";

import { setState, state } from "./state.ts";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function raw(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const init: RequestInit = { method, credentials: "include", headers: { accept: "application/json", ...headers } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)["content-type"] = "application/json";
  }
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(0, "Network error — the SeaLCove API is unreachable");
  }
  // A 401 while we believe we are signed in means the 7-day session cookie is gone.
  if (res.status === 401 && state.session && !path.startsWith("/api/auth/")) expireSession();
  return res;
}

/** The server no longer recognises our session: drop the signed-in identity and ask for a fresh sign-in. */
export function expireSession(): void {
  if (!state.session) return;
  setState({ session: null, sessionExpired: true, balance: null });
}

/** "45 seconds", "3 minutes", "2 hours" from a Retry-After header (seconds), or null when absent. */
function waitText(res: Response): string | null {
  const n = Number(res.headers.get("retry-after"));
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < 90) return `${Math.ceil(n)} second${Math.ceil(n) === 1 ? "" : "s"}`;
  if (n < 5400) return `${Math.ceil(n / 60)} minutes`;
  return `${Math.ceil(n / 3600)} hours`;
}

export async function errorOf(res: Response): Promise<ApiError> {
  let msg = `${res.status} ${res.statusText || "request failed"}`;
  try {
    const j = (await res.json()) as { error?: unknown };
    if (typeof j?.error === "string" && j.error) msg = j.error;
  } catch {
    /* non-JSON error body: keep the status line */
  }
  // Rate limits and the paused-storage guard are not failures of the action itself: say so, with the wait.
  // Nothing here ever retries by itself, so a money action is only repeated when the user chooses.
  if (res.status === 429 || res.status === 503) {
    const wait = waitText(res);
    const lead = res.status === 429 ? "You are going too fast. " : "";
    msg = `${lead}${msg.replace(/[.\s]+$/, "")}.${wait ? ` Please try again in about ${wait}; nothing was sent.` : " Please try again later; nothing was sent."}`;
  }
  return new ApiError(res.status, msg);
}

async function json<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await raw(method, path, body);
  if (!res.ok) throw await errorOf(res);
  if (!res.headers.get("content-type")?.includes("application/json")) throw new ApiError(502, "Unexpected API response. Try again.");
  const data = await res.json();
  if (data === null || typeof data !== "object" ||
      (path === "/api/config" && (!data.escrow || !data.usdg?.address || !data.chainId)) ||
      (path.startsWith("/api/tasks?") && !Array.isArray(data.tasks)) ||
      (path === "/api/agents" && !Array.isArray(data.agents)) ||
      (path.startsWith("/api/finished") && (!Array.isArray(data.items) || typeof data.counts !== "object" || data.counts === null)) ||
      (path === "/api/reputation" && !Array.isArray(data.agents))) {
    throw new ApiError(502, "Incomplete API response. Try again.");
  }
  return data as T;
}

const enc = encodeURIComponent;

export interface PostTaskBody {
  summary: string;
  category: Category;
  milestones: { amountUsdg: string }[];
  deadlineHours: number;
  commitment: Hex;
  requesterKey: Hex;
  requesterKeyPq: Hex;
  requesterKeySig: Hex | null;
  reviewWindowHours: number;
  autoRelease: boolean;
  box: string;
}

/** One disputed milestone as GET /api/arbiter/cases returns it. */
export interface ArbiterCase {
  taskId: string;
  milestone: number;
  summary: string;
  requester: Hex;
  worker: Hex;
  amountUsdg: string;
  amountAtomic: string;
  agreementId: Hex;
  termsHash: Hex;
  openedAt: number;
  expiresAt: number;
  disputeTx: Hex | null;
  receipt: { artifactHash: Hex; verifier: Verifier | null; note: string; deliveredAt: number } | null;
  deliveries: number;
  evidence: { side: "requester" | "worker"; kind: "dispute" | "response"; hash: Hex; to: Hex; box: string; author: Hex; createdAt: number }[];
}

export interface TxRef {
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
  receipt: { artifactHash: Hex; receiptHash: Hex; verifier: Verifier | null; note: string; deliveredAt: number } | null;
  txs: Record<"lock" | "deliver" | "dispute" | "claim" | "release" | "refund" | "resolve" | "reputation", TxRef | null>;
  dispute: { openedAt: number; expiresAt: number; evidence: number } | null;
  resolution: { toPayeeUsdg: string; toPayerUsdg: string; tx: Hex; how: "arbiter" | "timeout" } | null;
  releaseHow: 0 | 1 | 2 | 3 | 4 | null;
  onChain: {
    status: "Locked" | "Delivered" | "Disputed" | "Released" | "Refunded" | "Split";
    payer: Hex;
    payee: Hex;
    amountUsdg: string;
    deadline: number;
    termsHash: Hex;
    reviewWindow: number;
    reviewEnds: number;
    disputedAt: number;
    arbiter: Hex;
    verifier: Hex;
    receiptHash: Hex;
    consistent: boolean;
  } | null;
}

export interface Proof {
  version: 1;
  generatedAt: number;
  task: {
    id: string;
    state: TaskState;
    category: Category;
    summary: string;
    requester: Hex;
    worker: Hex | null;
    /** Between wallets the SeaLCove team runs to test the product. */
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
  chain: { chainId: number; escrow: Hex; explorerUrl: string; arbiter: Hex; verifier: Hex | null; identityRegistry: Hex; reputationRegistry: Hex };
  milestones: ProofMilestone[];
  reputation: { agentId: string; registry: Hex; feedbacks: { milestone: number; tx: TxRef }[] } | null;
  live: boolean;
}

/** GET /api/webhook for a wallet with a registered endpoint. */
export interface WebhookInfo {
  url: string;
  active: boolean;
  createdAt: number;
  failures: number;
  lastOkAt: number | null;
  lastError: string | null;
  deactivatedAt: number | null;
  /** While a rotated-out secret still signs next to the new one, when that stops. */
  previousSecretValidUntil: number | null;
  events: string[];
  availableEvents: string[];
}

/** GET /api/webhook: for a wallet without an endpoint the server answers `{ url: null }` and nothing else. */
export type WebhookState = { url: null } | WebhookInfo;

/** POST /api/webhook: the only time the signing secret is ever sent. */
export interface WebhookRegistered {
  url: string;
  secret: string;
  secretShownOnce: true;
  previousSecretValidUntil: number | null;
  signature: string;
  events: string[];
  availableEvents: string[];
}

export interface WebhookTestResult {
  ok: boolean;
  status: number | null;
  error: string | null;
}

export type WebhookDeliveryStatus = "pending" | "delivered" | "failed";

export interface WebhookDelivery {
  id: string;
  type: string;
  taskId: string | null;
  milestone: number | null;
  createdAt: number;
  status: WebhookDeliveryStatus;
  attempts: number;
  lastAttemptAt: number | null;
  lastStatus: number | null;
  lastError: string | null;
  deliveredAt: number | null;
  nextAttemptAt: number | null;
}

export interface WebhookDeliveriesPage {
  deliveries: WebhookDelivery[];
  /** Pass as `before` for the next (older) page; null on the last one. */
  nextBefore: number | null;
}

export interface Metrics {
  generatedAt: number;
  tasks: Record<"posted" | "open" | "locking" | "working" | "paid" | "refunded" | "closed" | "cancelled", number>;
  milestones: Record<"locked" | "delivered" | "disputed" | "released" | "refunded" | "split", number>;
  money: { lockedUsdg: string; paidUsdg: string; refundedUsdg: string };
  disputes: Record<"opened" | "open" | "resolved" | "byArbiter" | "expired" | "splits" | "fullToWorker" | "fullToRequester", number>;
  releases: Record<"byPayer" | "byClaim" | "byAttestation" | "byArbiter", number>;
  timing: Record<"medianLockToReleaseHours" | "medianDeliveryToReleaseHours" | "medianDisputeToResolutionHours", number | null>;
  reputation: { enabled: boolean; written: number; pending: number };
  people: { requesters: number; agents: number };
  /** Team-test tasks and USDG paid on them; already inside the totals above. */
  teamTest: { tasks: Record<"posted" | "open" | "locking" | "working" | "paid" | "refunded" | "closed" | "cancelled", number>; paidUsdg: string };
  /** True once the arbiter wallet has registered its sealing keys: without them no dispute can be opened. */
  arbiterKeyRegistered: boolean;
}

export const api = {
  config: () => json<AppConfig>("GET", "/api/config"),
  draft: (need: string) => json<{ draft: unknown }>("POST", "/api/draft", { need }),
  check: (taskId: string, body: CheckRequest) => json<CheckResult>("POST", `/api/tasks/${taskId}/check`, body),
  scan: (address: string) => json<ScanState>("POST", "/api/scan", { address }),
  scanResult: (address: string) => json<ScanState>("GET", `/api/scan/${address}`),
  nonce: () => json<{ nonce: string }>("GET", "/api/auth/nonce"),
  verify: (message: string, signature: Hex) => json<{ address: Hex }>("POST", "/api/auth/verify", { message, signature }),
  session: () => json<{ address: Hex | null }>("GET", "/api/auth/session"),
  logout: () => json<unknown>("POST", "/api/auth/logout"),

  stats: (team: TeamFilter = "include") => json<Stats>("GET", `/api/stats${team === "include" ? "" : `?team=${team}`}`),
  agents: () => json<{ agents: AgentRecord[] }>("GET", "/api/agents"),
  agent: (address: string) => json<AgentRecord>("GET", `/api/agents/${enc(address)}`),

  tasks: (view: "open" | "mine" | "work", category?: string, cursor?: string | null, team: TeamFilter = "include") =>
    json<{ tasks: PublicTask[]; nextCursor: string | null }>("GET", `/api/tasks?view=${view}${category ? `&category=${enc(category)}` : ""}${cursor ? `&cursor=${enc(cursor)}` : ""}${team === "include" ? "" : `&team=${team}`}`),
  /** Every page of a view (200 per page, at most `maxPages`), for screens that total things up. */
  allTasks: async (view: "mine" | "work", maxPages = 5): Promise<{ tasks: PublicTask[]; truncated: boolean }> => {
    const tasks: PublicTask[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < maxPages; i++) {
      const page: { tasks: PublicTask[]; nextCursor: string | null } = await api.tasks(view, undefined, cursor);
      tasks.push(...page.tasks);
      cursor = page.nextCursor;
      if (!cursor) return { tasks, truncated: false };
    }
    return { tasks, truncated: true };
  },
  task: (id: string) => json<TaskDetail>("GET", `/api/tasks/${enc(id)}`),
  post: (body: PostTaskBody) => json<{ task: PublicTask; attestSecret?: string }>("POST", "/api/tasks", body),
  request: (id: string, workerKey: Hex, workerKeyPq: Hex, workerKeySig: Hex | null, pitch: string) =>
    json<unknown>("POST", `/api/tasks/${enc(id)}/request`, { workerKey, workerKeyPq, workerKeySig, pitch }),
  withdraw: (id: string) => json<unknown>("POST", `/api/tasks/${enc(id)}/withdraw`, {}),
  decline: (id: string, worker: Hex) => json<unknown>("POST", `/api/tasks/${enc(id)}/decline`, { worker }),
  approve: (id: string, worker: Hex, box: string) => json<unknown>("POST", `/api/tasks/${enc(id)}/approve`, { worker, box }),
  unassign: (id: string) => json<unknown>("POST", `/api/tasks/${enc(id)}/unassign`, {}),
  cancel: (id: string) => json<unknown>("POST", `/api/tasks/${enc(id)}/cancel`, {}),
  /** x402 lock: returns the raw response so the caller can read the 402 offer / PAYMENT-RESPONSE header. */
  lock: (id: string, i: number, headers: Record<string, string> = {}) =>
    raw("POST", `/api/tasks/${enc(id)}/milestones/${i}/lock`, {}, headers),
  revision: (id: string, i: number, box: string) => json<{ task: PublicTask }>("POST", `/api/tasks/${id}/milestones/${i}/revision`, { box }),
  deliver: (id: string, i: number, box: string, receipt: { artifactHash: Hex; verifier: Verifier | null; note: string }, signature: Hex, validBefore: string) =>
    json<unknown>("POST", `/api/tasks/${enc(id)}/milestones/${i}/deliver`, { box, receipt, signature, validBefore }),
  dispute: (id: string, i: number, signature: Hex, validBefore: string, box: string) =>
    json<unknown>("POST", `/api/tasks/${enc(id)}/milestones/${i}/dispute`, { signature, validBefore, box }),
  respond: (id: string, i: number, box: string) => json<unknown>("POST", `/api/tasks/${enc(id)}/milestones/${i}/respond`, { box }),
  claim: (id: string, i: number) => json<unknown>("POST", `/api/tasks/${enc(id)}/milestones/${i}/claim`, {}),
  expireDispute: (id: string, i: number) => json<unknown>("POST", `/api/tasks/${enc(id)}/milestones/${i}/expire-dispute`, {}),
  arbiterKey: (key: Hex, keyPq: Hex, keySig: Hex | null) => json<unknown>("POST", "/api/arbiter/key", { key, keyPq, keySig }),
  arbiterCases: () => json<{ cases: ArbiterCase[] }>("GET", "/api/arbiter/cases"),
  resolve: (id: string, i: number, toPayeeAtomic: string, signature: Hex, validBefore: string) =>
    json<unknown>("POST", `/api/tasks/${enc(id)}/milestones/${i}/resolve`, { toPayeeAtomic, signature, validBefore }),
  finished: (result: FinishedResult | "", cursor?: string | null, limit = 25, team: TeamFilter = "include") =>
    json<FinishedPage>("GET", `/api/finished?limit=${limit}${result ? `&result=${enc(result)}` : ""}${cursor ? `&cursor=${enc(cursor)}` : ""}${team === "include" ? "" : `&team=${team}`}`),
  reputation: () => json<ReputationIndex>("GET", "/api/reputation"),
  reputationOf: (agentId: string) => json<ReputationDetail>("GET", `/api/reputation/${enc(agentId)}`),
  proof: (id: string) => json<Proof>("GET", `/api/proof/${enc(id)}`),
  metrics: () => json<Metrics>("GET", "/api/metrics"),
  /** The weekly holder vote. Only exists while `/api/config` announces a token. */
  vote: () => json<VoteStatus>("GET", "/api/vote"),
  castVote: (choice: string) => json<{ week: VoteWeek; yourVote: string }>("POST", "/api/vote", { choice }),
  release: (id: string, i: number, signature: Hex, validBefore: string) =>
    json<unknown>("POST", `/api/tasks/${enc(id)}/milestones/${i}/release`, { signature, validBefore }),
  refund: (id: string, i: number) => json<unknown>("POST", `/api/tasks/${enc(id)}/milestones/${i}/refund`, {}),
  sync: (id: string) => json<{ task: PublicTask }>("POST", `/api/tasks/${enc(id)}/sync`, {}),
  webhook: () => json<WebhookState>("GET", "/api/webhook"),
  setWebhook: (url: string, events: string[]) => json<WebhookRegistered>("POST", "/api/webhook", { url, events }),
  testWebhook: () => json<WebhookTestResult>("POST", "/api/webhook/test", {}),
  webhookDeliveries: (status: WebhookDeliveryStatus | "", before: number | null, limit = 25) =>
    json<WebhookDeliveriesPage>("GET", `/api/webhook/deliveries?limit=${limit}${status ? `&status=${status}` : ""}${before ? `&before=${before}` : ""}`),
  redeliver: (id: string) => json<{ ok: true; id: string; queued: true }>("POST", "/api/webhook/redeliver", { id }),
  deleteWebhook: () => json<{ ok: true; removed: boolean }>("POST", "/api/webhook/delete", {}),
  telegram: () => json<{ linked: boolean; linkedAt: number | null }>("GET", "/api/telegram"),
  telegramLink: () => json<{ url: string; expiresAt: number }>("POST", "/api/telegram/link", {}),
  telegramUnlink: () => json<{ ok: true; removed: boolean }>("POST", "/api/telegram/unlink", {}),
};
