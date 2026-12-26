import { setTimeout as sleep } from "node:timers/promises";
import { createPublicClient, getAddress, http, isAddressEqual, zeroHash, type Address, type LocalAccount, type PublicClient } from "viem";
import { createSiweMessage } from "viem/siwe";
import {
  CATEGORIES,
  CHAIN_ID,
  ESCROW_ABI,
  MAX_ATTACHMENT_BYTES,
  LOCK_SCHEME,
  PAYMENT_HEADER,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  PILOT,
  Status,
  USDG,
  USDG_ABI,
  X402_VERSION,
  ZERO_ADDRESS,
  NETWORK,
  agreementIdOf,
  canonicalJSON,
  checkBriefAgainstTask,
  checkKeyBinding,
  keyBindingTypedData,
  memoryKeyPins,
  checkLockOffer,
  commitmentOf,
  decodePaymentRequired,
  decodePaymentResponse,
  deliverTypedData,
  deriveSealingKeys,
  disputeTypedData,
  encodePaymentHeader,
  formatUsdg,
  fromBase64,
  newSalt,
  normUsdg,
  openBoxAny,
  parseRecoveryCode,
  openBoxAnyText,
  parseUsdg,
  receiptHashOf,
  receiveAuthorizationTypedData,
  releaseTypedData,
  resolveTypedData,
  robinhoodChain,
  sealTo,
  sealingKeyFromPrivate,
  sealingMessage,
  sha256Hex,
  signatureDeadline,
  termsHashOf,
  toBase64,
  utf8,
  type AgentRecord,
  type AppConfig,
  type AgreementTuple,
  type Attachment,
  type Brief,
  type Category,
  type Delivery,
  type DeliveryArtifact,
  type Hex,
  type LockParamsInput,
  type PaymentRequired,
  type PaymentRequirements,
  type PaymentResponse,
  type PublicMilestone,
  type PublicTask,
  type Receipt,
  type SealRecipient,
  type SealingKey,
  type KeyPinStore,
  type SealingKeys,
  type Stats,
  type FinishedPage,
  type FinishedResult,
  type ReputationDetail,
  type ReputationIndex,
  type TaskBox,
  type RevisionNote,
  type TaskDetail,
  type Verifier,
  type VoteStatus,
  type VoteWeek,
  type EventFeedPage,
  type WebhookEvent,
  type WebhookEventType,
} from "@sealcove/core";
import { SealCoveError } from "./errors.ts";

export const SIWE_STATEMENT = "Sign in to SeaLCove. This does not send a transaction or cost anything.";

/** Longest dispute reason the API accepts. */
export const MAX_REASON_CHARS = 500;

/** Addresses the client refuses to deviate from when it signs money movements. */
export interface Expectations {
  escrow: Address;
  /** USDG token address. */
  usdg: Address;
  chainId: number;
  /**
   * The arbiter the pilot publishes. A lock offer naming any other arbiter is refused, and the arbiter's
   * sealing keys are only trusted for dispute evidence when `GET /api/config` names this address.
   */
  arbiter: Address;
  /** The server-held verifier key, needed only for tasks posted with `autoRelease`. Defaults to none. */
  verifier?: Address | null;
  /** Optional pin of the arbiter's X-Wing public key; dispute evidence is never sealed to a different key. */
  arbiterKeyPq?: Hex;
  /** EIP-712 domain of the token; defaults to USDG's ("Global Dollar", "1"). */
  usdgName?: string;
  usdgVersion?: string;
}

export interface SealCoveClientOptions {
  /** e.g. `https://sealcove.example` or `http://localhost:8787` (no trailing `/api`). */
  baseUrl: string;
  /** A viem LocalAccount, e.g. `privateKeyToAccount(pk)`. */
  account: LocalAccount;
  /** Optional RPC; when set, locks are re-checked on chain and `usdgBalance()` works. */
  rpcUrl?: string;
  /** Pinned escrow/token/chain/arbiter. Required unless `trustServerConfig` is true. */
  expect?: Expectations;
  /**
   * Explicit opt-in to take escrow/token/chain/arbiter/verifier from the server's `GET /api/config` when `expect` is omitted.
   * Only do this against a server you trust: the pins are what stop a hostile server from redirecting your locks.
   */
  trustServerConfig?: boolean;
  /** Lower per-lock ceiling than the 50 USDG pilot cap (decimal USDG string). */
  maxLockUsdg?: string;
  /**
   * Refuses to seal anything to a counterparty (the worker you approve, the requester you deliver to, the arbiter) whose
   * sealing keys are not signed by their own wallet. On by default. Set `false` only to work with wallets that cannot
   * sign (ECDSA only: contract wallets) or clients older than 0.3; a signature that is present must verify either way.
   */
  requireKeyBinding?: boolean;
  /**
   * Where the keys last accepted for each counterparty are remembered. A key that later differs (a replayed older signed
   * binding, or a wallet that changed keys), or that lost its post-quantum half, is refused until the pin is removed
   * (`forgetKeyPin`). Defaults to a store that lasts as long as this client; pass a persistent one (the MCP server keeps
   * a file) so pins survive restarts.
   */
  keyPins?: KeyPinStore;
  /**
   * An extra secret for the sealing keys (`formatRecoveryCode(newSealingSecret())`): with it, the wallet signature alone
   * no longer derives them. Boxes sealed before it was set still open. Keep a copy: nothing can recover it, and
   * counterparties that pinned the old keys will refuse the new ones until they confirm the change with you.
   */
  recoveryCode?: string;
  /** Fetch implementation (tests). */
  fetch?: typeof fetch;
}

/** A registered webhook endpoint (`GET /api/webhook`). Times are unix seconds. */
export interface WebhookInfo {
  url: string;
  /** False after the server switched the endpoint off for repeated failures; `setWebhook` with the same URL turns it back on. */
  active: boolean;
  createdAt: number;
  failures: number;
  lastOkAt: number | null;
  lastError: string | null;
  deactivatedAt: number | null;
  /** While a rotated-out secret still signs next to the new one: when that stops. */
  previousSecretValidUntil: number | null;
  events: WebhookEventType[];
  availableEvents: WebhookEventType[];
}

export interface SetWebhookInput {
  /** Public HTTPS URL. The same URL again rotates the secret (the old one keeps signing for 24 hours); a new URL starts fresh. */
  url: string;
  /** Subscribe to these events only; omitted = keep the current choice on a rotation, all events on a new URL. */
  events?: WebhookEventType[];
}

export interface SetWebhookResult {
  url: string;
  /** The signing secret (`whsec_...`). Returned only here: store it now. */
  secret: string;
  secretShownOnce: true;
  previousSecretValidUntil: number | null;
  /** The server's one-line description of the signature header. */
  signature: string;
  events: WebhookEventType[];
  availableEvents: WebhookEventType[];
}

export interface WebhookTestResult {
  ok: boolean;
  /** The HTTP status the endpoint answered; null when nothing was received. */
  status: number | null;
  error: string | null;
}

export interface EventsQuery {
  /** The `next` of the previous page. Omitted: from the oldest event the server still holds for this wallet. */
  after?: string;
  /** 1–100, default 50. */
  limit?: number;
  /** Hold the request up to this many seconds (0–25, default 0) until an event newer than `after` exists. */
  wait?: number;
  /** Aborts the request (and a `wait` in progress). */
  signal?: AbortSignal;
}

export interface WatchEventsOptions {
  /** Resume point: the `next` you stored from an earlier page or run. Omitted: from the oldest event the server still holds. */
  after?: string;
  /** Stops the watch: the generator returns. */
  signal?: AbortSignal;
}

export type WebhookDeliveryStatus = "pending" | "delivered" | "failed";

export interface WebhookDelivery {
  /** `evt_<n>`, also the `x-sealcove-delivery` header and the payload `id`. */
  id: string;
  type: WebhookEventType;
  taskId: string;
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

export interface WebhookDeliveryPage {
  deliveries: WebhookDelivery[];
  /** Pass back as `before` for the next (older) page; null = last page. */
  nextBefore: number | null;
}

export interface WebhookDeliveriesQuery {
  /** 1–200, default 50. */
  limit?: number;
  status?: WebhookDeliveryStatus;
  before?: number;
}

export interface PostTaskInput {
  summary: string;
  category: Category;
  spec: string;
  acceptance: string;
  verifier?: Verifier | null;
  milestones: { title: string; amountUsdg: string }[];
  deadlineHours: number;
  /** Hours the requester has to accept or dispute a delivery before anyone can claim for the worker. 1–336, default 72. */
  reviewWindowHours?: number;
  /** Lets the SeaLCove verifier key release a delivery against an attestation (see `attest`). Default false. */
  autoRelease?: boolean;
  attachments?: Attachment[];
}

/** One page of `GET /api/tasks`: `nextCursor` is null on the last page. */
export interface TaskPage {
  tasks: PublicTask[];
  nextCursor: string | null;
}

export interface PostTaskResult {
  task: PublicTask;
  /**
   * Shown exactly once, only for `autoRelease` tasks (the server keeps its sha256). Whoever holds it can ask the
   * verifier key to release a delivery whose receipt hash they name — hand it only to the party that checks the work.
   */
  attestSecret: string | null;
}

export interface ArtifactInput {
  name: string;
  mime: string;
  /** Inline content: exactly one of `text`, `dataB64`, `bytes` — or none with `url` + `sha256`. */
  text?: string;
  dataB64?: string;
  bytes?: Uint8Array;
  url?: string;
  /** Required for url-only artifacts (sha256 of the linked file); checked against inline content otherwise. */
  sha256?: Hex;
}

export interface DeliverInput {
  notes: string;
  artifacts: ArtifactInput[];
  /** Public receipt note (≤ 280 chars). Defaults to the first 280 chars of `notes`. */
  note?: string;
  /** Public verifier on the receipt. Defaults to the brief's verifier. */
  verifier?: Verifier | null;
}

export interface DisputeInput {
  /** Why the delivery is not acceptable (≤ 500 chars). Sealed to the arbiter inside the evidence box. */
  reason: string;
}

export interface RespondInput {
  /** The worker's side of the story. Sealed to the arbiter. */
  notes: string;
  /** Extra material for the arbiter (inline or url + sha256). */
  artifacts?: ArtifactInput[];
}

export interface RequestTaskOptions {
  /** ERC-8004 agent id; the server verifies this wallet controls it (owner or agent wallet). */
  agentId?: string;
}

export interface LockResult {
  task: PublicTask;
  agreementId: Hex;
  payment: PaymentResponse | null;
}

/** A request for changes, opened by the worker it was sealed to. */
export interface OpenedRevision {
  milestone: number;
  /** Which delivery it answers: 1 for the first. */
  delivery: number;
  note: string;
  createdAt: number;
  /** True while it is about the latest delivery and that milestone is still under review: a redelivery answers it. */
  current: boolean;
}

export interface OpenedDelivery {
  milestone: number;
  boxHash: Hex;
  /** sha256 of the delivery plaintext — equals the public receipt's artifactHash when `current`. */
  artifactHash: Hex;
  /** True for the delivery the public receipt points at (latest wins). */
  current: boolean;
  /** `sealcove-seal:v1` or `sealcove-seal:v2` (post-quantum). */
  boxVersion: 1 | 2;
  delivery: Delivery;
}

/** What a party seals to the arbiter's keys. `role` tells the two apart. */
export type DisputeEvidence =
  | {
      v: 1;
      role: "requester";
      taskId: string;
      milestone: number;
      agreementId: Hex;
      /** ≤ 500 chars. */
      reason: string;
      /** The brief the requester opened (checked against the public commitment). */
      brief: Brief;
      /** sha256 of the delivery plaintext below; equals the public receipt's artifactHash. */
      artifactHash: Hex;
      /** The delivery as the requester sees it. */
      delivery: Delivery;
    }
  | {
      v: 1;
      role: "worker";
      taskId: string;
      milestone: number;
      agreementId: Hex;
      notes: string;
      /** The brief the worker opened (checked against the public commitment). */
      brief: Brief;
      artifacts: DeliveryArtifact[];
    };

export interface OpenedEvidence {
  boxHash: Hex;
  /** Which party the server filed the box under; an opened box whose `role` disagrees is rejected. */
  side: "requester" | "worker";
  /** Null when the box did not open or failed the checks in `problem`. */
  evidence: DisputeEvidence | null;
  problem: string | null;
}

export interface ArbiterCase {
  task: PublicTask;
  milestone: PublicMilestone;
  /** Unix seconds the dispute was opened / when `expireDispute` becomes callable. */
  openedAt: number;
  expiresAt: number;
  evidence: OpenedEvidence[];
}

/** One entry of `GET /api/arbiter/cases` (evidence boxes sealed to the arbiter's keys). */
interface ArbiterCaseWire {
  taskId: string;
  milestone: number;
  openedAt: number;
  expiresAt: number;
  evidence: { side: "requester" | "worker"; hash: Hex; box: string }[];
}

interface Pins {
  chainId: number;
  escrow: Address;
  usdg: { address: Address; name: string; version: string };
  arbiter: Address;
  /** `null` when no verifier is configured (auto-release unavailable). */
  verifier: Address | null;
}

type AuthMode = "required" | "optional" | "none";

interface CallOptions {
  body?: unknown;
  auth?: AuthMode;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

const fail = (message: string): never => {
  throw new SealCoveError(0, message);
};

const errorOf = (data: unknown): string | undefined =>
  data && typeof data === "object" && "error" in data && typeof data.error === "string" ? data.error : undefined;

const isLive = (s: PublicMilestone["status"]) => s === "locked" || s === "delivered" || s === "disputed";

export class SealCoveClient {
  readonly baseUrl: string;
  readonly account: LocalAccount;
  readonly address: Address;
  private readonly opts: SealCoveClientOptions;
  private readonly fetchImpl: typeof fetch;
  private token: string | null = null;
  private signingIn: Promise<string> | null = null;
  private sealing: Promise<SealingKeys> | null = null;
  private readonly recoveryBytes: Uint8Array | undefined;
  private binding: Promise<Hex> | null = null;
  private readonly keyPinStore: KeyPinStore;
  private cfg: Promise<AppConfig> | null = null;
  private chain: PublicClient | null = null;

  constructor(opts: SealCoveClientOptions) {
    if (!opts.expect && !opts.trustServerConfig) {
      throw new SealCoveError(
        0,
        "SealCoveClient needs `expect: { escrow, usdg, chainId, arbiter }` — or `trustServerConfig: true` to take them from the server",
      );
    }
    if (opts.expect && !opts.expect.arbiter) {
      throw new SealCoveError(0, "`expect.arbiter` is required: the lock guard refuses offers that name any other arbiter");
    }
    const url = new URL(opts.baseUrl);
    this.baseUrl = url.origin;
    this.account = opts.account;
    this.address = getAddress(opts.account.address);
    this.opts = opts;
    // parsed up front: a mistyped code must not surface as "cannot open" later
    this.recoveryBytes = opts.recoveryCode === undefined ? undefined : parseRecoveryCode(opts.recoveryCode);
    this.keyPinStore = opts.keyPins ?? memoryKeyPins();
    this.fetchImpl = opts.fetch ?? fetch;
    if (opts.maxLockUsdg !== undefined && parseUsdg(normUsdg(opts.maxLockUsdg)) <= 0n) fail("maxLockUsdg must be positive");
  }

  // ---------------------------------------------------------------- transport

  private async send(method: string, path: string, o: CallOptions = {}): Promise<{ res: Response; data: unknown }> {
    const auth = o.auth ?? "required";
    if (auth === "required" && !this.token) await this.signIn();
    const doFetch = async () => {
      const headers: Record<string, string> = { accept: "application/json", ...o.headers };
      if (o.body !== undefined) headers["content-type"] = "application/json";
      if (auth !== "none" && this.token) headers.authorization = `Bearer ${this.token}`;
      const res = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers,
        body: o.body === undefined ? undefined : JSON.stringify(o.body),
        signal: o.signal,
      });
      const text = await res.text();
      let data: unknown = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { error: text.slice(0, 300) };
        }
      }
      return { res, data };
    };
    let out = await doFetch();
    if (out.res.status === 401 && auth === "required") {
      this.token = null;
      await this.signIn();
      out = await doFetch();
    }
    return out;
  }

  private async call<T>(method: string, path: string, o: CallOptions = {}): Promise<T> {
    const { res, data } = await this.send(method, path, o);
    if (!res.ok) throw new SealCoveError(res.status, errorOf(data) ?? res.statusText, data);
    return data as T;
  }

  private taskPath(id: string, rest = ""): string {
    if (!/^[0-9a-f]{16}$/.test(id)) fail(`bad task id: ${id}`);
    return `/api/tasks/${id}${rest}`;
  }

  private milestonePath(id: string, index: number, action: string): string {
    if (!Number.isInteger(index) || index < 0) fail(`bad milestone index: ${index}`);
    return this.taskPath(id, `/milestones/${index}/${action}`);
  }

  // ---------------------------------------------------------------- identity

  /**
   * SIWE (EIP-4361) sign-in; keeps the Bearer token for later calls. The server only puts the token in the response
   * body when asked (`?token=1`): browsers get the session in an HttpOnly cookie instead, out of reach of page scripts.
   */
  async signIn(): Promise<{ address: Address; token: string }> {
    if (!this.signingIn) {
      this.signingIn = (async () => {
        const { nonce } = await this.call<{ nonce: string }>("GET", "/api/auth/nonce", { auth: "none" });
        const url = new URL(this.baseUrl);
        const message = createSiweMessage({
          address: this.address,
          chainId: this.opts.expect?.chainId ?? CHAIN_ID,
          domain: url.host,
          uri: url.origin,
          nonce,
          version: "1",
          statement: SIWE_STATEMENT,
          issuedAt: new Date(),
        });
        const signature = await this.account.signMessage({ message });
        const out = await this.call<{ address: Address; token: string }>("POST", "/api/auth/verify?token=1", {
          auth: "none",
          body: { message, signature },
        });
        if (!isAddressEqual(out.address, this.address)) fail("server signed in a different address");
        this.token = out.token;
        return out.token;
      })().finally(() => {
        this.signingIn = null;
      });
    }
    const token = await this.signingIn;
    return { address: this.address, token };
  }

  /**
   * The wallet's sealing keys: one signature over `sealingMessage(address)` yields both the X25519 key (v1 boxes)
   * and the X-Wing post-quantum key (v2 boxes). Derived once per client.
   */
  sealingKeys(): Promise<SealingKeys> {
    if (!this.sealing) {
      this.sealing = this.account
        .signMessage({ message: sealingMessage(this.address) })
        .then((sig) => deriveSealingKeys(sig, this.address, this.recoveryBytes));
      this.sealing.catch(() => {
        this.sealing = null;
      });
    }
    return this.sealing;
  }

  /**
   * Removes the pinned keys of a counterparty, after you confirmed with them that their wallet really changed keys.
   * The next key it presents is pinned afresh.
   */
  forgetKeyPin(owner: string): void {
    this.keyPinStore.delete(getAddress(owner));
  }

  /** The signature and pin check before anything is sealed to a counterparty's keys (`checkKeyBinding`). */
  private trustKeys(who: string, owner: Address, key: Hex, keyPq: Hex | null, sig: Hex | null | undefined): Promise<unknown> {
    return checkKeyBinding(who, owner, key, keyPq, sig, this.opts.requireKeyBinding ?? true, this.keyPinStore);
  }

  /**
   * This wallet's signature over its own sealing keys. It is sent with every key this client publishes (post, request,
   * arbiter registration) so counterparties can check the keys against the wallet address instead of trusting the
   * server's copy. A local signature: free, no transaction. Signed once per client.
   */
  keyBinding(): Promise<Hex> {
    if (!this.binding) {
      this.binding = this.sealingKeys().then((k) =>
        this.account.signTypedData(keyBindingTypedData(this.address, k.x25519.pub, k.pq.publicKey)),
      );
      this.binding.catch(() => {
        this.binding = null;
      });
    }
    return this.binding;
  }

  /** The v1 (X25519) half of `sealingKeys()`. */
  async sealingKey(): Promise<SealingKey> {
    return sealingKeyFromPrivate((await this.sealingKeys()).x25519.priv);
  }

  // ---------------------------------------------------------------- public reads

  config(): Promise<AppConfig> {
    if (!this.cfg) {
      this.cfg = this.call<AppConfig>("GET", "/api/config", { auth: "none" });
      this.cfg.catch(() => {
        this.cfg = null;
      });
    }
    return this.cfg;
  }

  /** One page of a task listing, newest first; pass `nextCursor` back as `cursor` for the next page (null = last page). */
  listPage(view: "open" | "mine" | "work", o: { category?: Category; limit?: number; cursor?: string } = {}): Promise<TaskPage> {
    const q = new URLSearchParams({ view });
    if (o.category) q.set("category", o.category);
    if (o.limit !== undefined) q.set("limit", String(o.limit));
    if (o.cursor) q.set("cursor", o.cursor);
    return this.call<TaskPage>("GET", `/api/tasks?${q}`, { auth: view === "open" ? "optional" : "required" });
  }

  /** The newest open tasks (the server's default page: 100). Use `listPage` to go further back. */
  async listOpen(category?: Category): Promise<PublicTask[]> {
    return (await this.listPage("open", { category })).tasks;
  }

  /** Your newest posted tasks (first page); see `listPage("mine", …)` for more. */
  async myTasks(): Promise<PublicTask[]> {
    return (await this.listPage("mine")).tasks;
  }

  /** Your newest tasks as a worker or applicant (first page); see `listPage("work", …)` for more. */
  async myWork(): Promise<PublicTask[]> {
    return (await this.listPage("work")).tasks;
  }

  getTask(id: string): Promise<TaskDetail> {
    return this.call<TaskDetail>("GET", this.taskPath(id));
  }

  agent(address: string): Promise<AgentRecord> {
    return this.call<AgentRecord>("GET", `/api/agents/${getAddress(address)}`, { auth: "none" });
  }

  stats(): Promise<Stats> {
    return this.call<Stats>("GET", "/api/stats", { auth: "none" });
  }

  /** Public list of tasks that left the market (paid, refunded, closed, cancelled), newest first. */
  finished(opts: { result?: FinishedResult; limit?: number; cursor?: string } = {}): Promise<FinishedPage> {
    const q = new URLSearchParams();
    if (opts.result) q.set("result", opts.result);
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.cursor) q.set("cursor", opts.cursor);
    const qs = q.toString();
    return this.call<FinishedPage>("GET", `/api/finished${qs ? `?${qs}` : ""}`, { auth: "none" });
  }

  /** ERC-8004 feedback SeaLCove's relayer wrote per paid milestone, per registered agent id (read live from the chain by the server). */
  reputation(): Promise<ReputationIndex> {
    return this.call<ReputationIndex>("GET", "/api/reputation", { auth: "none" });
  }

  reputationOf(agentId: string | number | bigint): Promise<ReputationDetail> {
    const id = String(agentId);
    if (!/^[0-9]{1,78}$/.test(id)) fail("agentId must be a non-negative integer");
    return this.call<ReputationDetail>("GET", `/api/reputation/${id}`, { auth: "none" });
  }

  /**
   * The weekly holder vote: ballot, this week's window, the number of voters, closed weeks' results, and (signed in, as this
   * client always is) your vote and whether you are a holder. Throws a 404 `SealCoveError` on a deployment without a token.
   */
  getVote(): Promise<VoteStatus> {
    return this.call<VoteStatus>("GET", "/api/vote");
  }

  /** Casts (or changes, until the week closes) this wallet's non-binding vote. Needs a holder: 403 otherwise, 503 while the balance is unreadable. */
  vote(choice: string): Promise<{ week: VoteWeek; yourVote: string }> {
    if (!choice) fail("choice is required");
    return this.call("POST", "/api/vote", { body: { choice } });
  }

  /** True when this wallet holds the deployment's token (`config().token.holderMin`); false without a token or when the balance cannot be read. */
  async isHolder(): Promise<boolean> {
    if (!(await this.config()).token) return false;
    return (await this.getVote()).isHolder === true;
  }

  /** This wallet's webhook endpoint and its delivery health, or null when none is registered. */
  async getWebhook(): Promise<WebhookInfo | null> {
    const r = await this.call<WebhookInfo | { url: null }>("GET", "/api/webhook");
    return r.url === null ? null : r;
  }

  /** Registers (or rotates) the endpoint. The returned `secret` is shown once: verify deliveries with core's `verifyWebhookSignature`. */
  setWebhook(input: SetWebhookInput): Promise<SetWebhookResult> {
    if (!input.url) fail("url is required");
    return this.call("POST", "/api/webhook", { body: { url: input.url, events: input.events } });
  }

  /** Sends a signed `webhook.test` to the endpoint right now. A failing endpoint is reported in the result, not thrown; 404 without a webhook. */
  testWebhook(): Promise<WebhookTestResult> {
    return this.call("POST", "/api/webhook/test", { body: {} });
  }

  /** Delivery log, newest first. Events are kept 30 days. */
  webhookDeliveries(q: WebhookDeliveriesQuery = {}): Promise<WebhookDeliveryPage> {
    const params = new URLSearchParams();
    if (q.limit !== undefined) params.set("limit", String(q.limit));
    if (q.status) params.set("status", q.status);
    if (q.before !== undefined) params.set("before", String(q.before));
    const qs = params.size ? `?${params}` : "";
    return this.call("GET", `/api/webhook/deliveries${qs}`);
  }

  /**
   * One page of this wallet's events (the pull alternative to a webhook, same payloads), oldest first. Pass the returned
   * `next` as `after` on the next call. The first call ever puts the wallet on the feed: nothing older than that call is
   * back-filled, so call it once at startup and read `listTasks` for the current state.
   */
  events(q: EventsQuery = {}): Promise<EventFeedPage> {
    const params = new URLSearchParams();
    if (q.after !== undefined) params.set("after", q.after);
    if (q.limit !== undefined) params.set("limit", String(q.limit));
    if (q.wait !== undefined) params.set("wait", String(q.wait));
    const qs = params.size ? `?${params}` : "";
    return this.call("GET", `/api/events${qs}`, { signal: q.signal });
  }

  /**
   * Long-polls `events` forever and yields each event once, in order, resuming from the server's `next` cursor. Store the
   * `next` you have processed (use `events` if you need it) to resume after a restart. A dropped connection, a 429 or a 5xx
   * is retried with a growing pause; any other error (bad cursor, sign-in refused) ends the generator by throwing.
   */
  async *watchEvents(o: WatchEventsOptions = {}): AsyncGenerator<WebhookEvent, void, undefined> {
    let after = o.after;
    let pause = 1000;
    while (!o.signal?.aborted) {
      let page: EventFeedPage;
      try {
        page = await this.events({ after, wait: 25, signal: o.signal });
      } catch (err) {
        if (o.signal?.aborted) return;
        if (err instanceof SealCoveError && err.status !== 429 && err.status < 500) throw err;
        try {
          await sleep(pause, undefined, { signal: o.signal });
        } catch {
          return; // only an abort rejects the sleep
        }
        pause = Math.min(pause * 2, 30_000);
        continue;
      }
      pause = 1000;
      after = page.next;
      yield* page.events;
    }
  }

  /** Queues one logged event again under the same id (`x-sealcove-attempt` restarts at 1). 409 while the webhook is switched off. */
  redeliverWebhook(id: string): Promise<{ ok: true; id: string; queued: true }> {
    if (!/^evt_\d{1,15}$/.test(id)) fail("id must be an event id such as evt_123");
    return this.call("POST", "/api/webhook/redeliver", { body: { id } });
  }

  /** Removes the endpoint and its delivery log. `removed` is false when none was registered. */
  deleteWebhook(): Promise<{ ok: true; removed: boolean }> {
    return this.call("POST", "/api/webhook/delete", { body: {} });
  }

  async sync(id: string): Promise<PublicTask> {
    return (await this.call<{ task: PublicTask }>("POST", this.taskPath(id, "/sync"), { auth: "optional" })).task;
  }

  /** USDG balance (atomic units) read from chain. Needs `rpcUrl`. */
  async usdgBalance(address: string = this.address): Promise<bigint> {
    const pins = await this.pins();
    return this.rpc().readContract({
      address: pins.usdg.address,
      abi: USDG_ABI,
      functionName: "balanceOf",
      args: [getAddress(address)],
    });
  }

  // ---------------------------------------------------------------- requester

  async postTask(input: PostTaskInput): Promise<PostTaskResult> {
    const summary = input.summary?.trim();
    if (!summary) fail("summary is required");
    if (!(CATEGORIES as readonly string[]).includes(input.category)) fail(`category must be one of ${CATEGORIES.join(", ")}`);
    if (!input.spec?.trim()) fail("spec is required");
    if (!Number.isInteger(input.deadlineHours) || input.deadlineHours < PILOT.minDeadlineHours || input.deadlineHours > PILOT.maxDeadlineHours) {
      fail(`deadlineHours must be an integer ${PILOT.minDeadlineHours}–${PILOT.maxDeadlineHours}`);
    }
    const reviewWindowHours = input.reviewWindowHours ?? PILOT.reviewWindowDefaultHours;
    if (!Number.isInteger(reviewWindowHours) || reviewWindowHours < PILOT.reviewWindowMinHours || reviewWindowHours > PILOT.reviewWindowMaxHours) {
      fail(`reviewWindowHours must be an integer ${PILOT.reviewWindowMinHours}–${PILOT.reviewWindowMaxHours}`);
    }
    const autoRelease = input.autoRelease ?? false;
    if (typeof autoRelease !== "boolean") fail("autoRelease must be a boolean");
    if (autoRelease && !(await this.pins()).verifier) fail("autoRelease needs a verifier: this server has none configured (and none is pinned)");
    if (!input.milestones?.length || input.milestones.length > PILOT.maxMilestones) fail(`1–${PILOT.maxMilestones} milestones`);
    const milestones = input.milestones.map((m, i) => {
      const amountUsdg = normUsdg(m.amountUsdg);
      if (parseUsdg(amountUsdg) < parseUsdg(PILOT.minMilestoneUsdg)) fail(`milestone ${i + 1} is below ${PILOT.minMilestoneUsdg} USDG`);
      return { title: m.title?.trim() || `Milestone ${i + 1}`, amountUsdg };
    });
    const total = milestones.reduce((s, m) => s + parseUsdg(m.amountUsdg), 0n);
    if (total > parseUsdg(PILOT.capUsdg)) fail(`total ${total} exceeds the ${PILOT.capUsdg} USDG pilot cap`);
    const attachments = input.attachments ?? [];
    const attachmentBytes = attachments.reduce((s, a) => s + fromBase64(a.dataB64).length, 0);
    if (attachmentBytes > MAX_ATTACHMENT_BYTES) fail("attachments exceed 256 KiB");

    const brief: Brief = {
      v: 1,
      summary: summary!,
      spec: input.spec,
      acceptance: input.acceptance ?? "",
      verifier: input.verifier ?? null,
      milestones,
      deadlineHours: input.deadlineHours,
      reviewWindowHours,
      autoRelease,
      attachments,
      salt: newSalt(),
    };
    const commitment = commitmentOf(brief);
    const keys = await this.sealingKeys();
    const box = sealTo(JSON.stringify(brief), { pub: keys.x25519.pub, pqPub: keys.pq.publicKey });
    const out = await this.call<{ task: PublicTask; attestSecret?: string }>("POST", "/api/tasks", {
      body: {
        summary: brief.summary,
        category: input.category,
        milestones: milestones.map((m) => ({ amountUsdg: m.amountUsdg })),
        deadlineHours: brief.deadlineHours,
        reviewWindowHours,
        autoRelease,
        commitment,
        requesterKey: keys.x25519.pub,
        requesterKeyPq: keys.pq.publicKey,
        requesterKeySig: await this.keyBinding(),
        box,
      },
    });
    try {
      checkBriefAgainstTask(brief, out.task);
    } catch (e) {
      throw new SealCoveError(0, `server stored a different task than posted: ${(e as Error).message}`);
    }
    if (out.task.requesterKeyPq?.toLowerCase() !== keys.pq.publicKey.toLowerCase()) fail("server stored a different post-quantum key");
    if (autoRelease && !out.attestSecret) fail("server did not return an attest secret for an auto-release task");
    return { task: out.task, attestSecret: autoRelease ? (out.attestSecret ?? null) : null };
  }

  /** Approves a worker that requested the task: re-seals the brief to the worker's keys from its request. */
  async approve(id: string, worker: string): Promise<PublicTask> {
    const detail = await this.getTask(id);
    if (detail.role !== "requester") fail("only the requester can approve");
    const req = detail.requests.find((r) => isAddressEqual(r.worker, worker as Address));
    if (!req) fail(`no request from ${worker} on task ${id}`);
    const { plaintext, brief } = await this.openOwnBrief(detail, "brief-requester");
    checkBriefAgainstTask(brief, detail.task);
    await this.trustKeys("the worker", req!.worker, req!.workerKey, req!.workerKeyPq, req!.workerKeySig);
    const box = sealTo(plaintext, { pub: req!.workerKey, pqPub: req!.workerKeyPq ?? undefined });
    const task = (await this.call<{ task: PublicTask }>("POST", this.taskPath(id, "/approve"), { body: { worker: req!.worker, box } })).task;
    // The server records who is paid: it must be exactly the wallet (and key) that was chosen, never another one.
    if (!task.worker || !isAddressEqual(task.worker, req!.worker)) {
      throw new SealCoveError(0, `server approved ${task.worker ?? "no worker"} instead of the chosen worker ${req!.worker}; do not lock anything on this task`);
    }
    if (task.workerKey?.toLowerCase() !== req!.workerKey.toLowerCase()) {
      throw new SealCoveError(0, "server recorded a different sealing key for the approved worker; do not lock anything on this task");
    }
    return task;
  }

  /**
   * Locks one milestone via x402: asks for the offer (402), checks every field against the pins and this
   * wallet's own task data (amount, payee, deadline, review window, arbiter, verifier), signs an EIP-3009
   * ReceiveWithAuthorization and retries with `PAYMENT-SIGNATURE`.
   */
  async lockMilestone(id: string, index: number, expect: { payee?: string } = {}): Promise<LockResult> {
    const detail = await this.getTask(id);
    const task = detail.task;
    if (detail.role !== "requester") fail("only the requester can lock");
    if (!task.worker) fail("approve a worker before locking");
    // `expect.payee` is the wallet the caller chose to pay: the server's record must still say exactly that.
    if (expect.payee && !isAddressEqual(task.worker!, expect.payee as Address)) {
      fail(`task is assigned to ${task.worker}, not the worker ${expect.payee} that was chosen; nothing was locked`);
    }
    if (task.deadlineAt === null) fail("task has no deadline yet");
    const m = task.milestones[index];
    if (!m) fail(`task has no milestone ${index}`);
    const { brief } = await this.openOwnBrief(detail, "brief-requester");
    // Verifies task.commitment is the commitment of the brief this wallet can open (and the public amounts, review window, auto-release match).
    checkBriefAgainstTask(brief, task);
    const termsHash = termsHashOf(task.commitment);
    if (task.termsHash.toLowerCase() !== termsHash.toLowerCase()) fail("task termsHash does not match its commitment");
    const amountAtomic = parseUsdg(normUsdg(brief.milestones[index]!.amountUsdg));
    const pins = await this.pins();

    const path = this.milestonePath(id, index, "lock");
    const first = await this.send("POST", path, { body: {} });
    if (first.res.status !== 402) {
      throw new SealCoveError(first.res.status, errorOf(first.data) ?? `expected 402 payment required, got ${first.res.status}`, first.data);
    }
    const required = this.paymentRequired(first.res, first.data);
    const offer = required.accepts.find((a) => a.scheme === LOCK_SCHEME && a.network === NETWORK);
    if (!offer) fail(`402 carried no ${LOCK_SCHEME} eip155:4663 offer`);

    let agreement;
    try {
      agreement = checkLockOffer(offer!, {
        chainId: pins.chainId,
        escrow: pins.escrow,
        usdg: pins.usdg,
        payer: this.address,
        payee: task.worker!,
        amountAtomic,
        termsHash,
        capAtomic: this.capAtomic(),
        minDeadline: task.deadlineAt! - 60,
        maxDeadline: task.deadlineAt! + 60,
        reviewWindowHours: task.reviewWindowHours,
        autoRelease: task.autoRelease,
        arbiter: pins.arbiter,
        verifier: pins.verifier,
      });
    } catch (e) {
      throw new SealCoveError(0, (e as Error).message);
    }

    const ttl = Math.min(PILOT.lockAuthorizationSeconds, offer!.maxTimeoutSeconds > 0 ? offer!.maxTimeoutSeconds : PILOT.lockAuthorizationSeconds);
    const authorization = {
      from: this.address,
      to: getAddress(pins.escrow),
      value: amountAtomic.toString(),
      validAfter: "0",
      validBefore: String(Math.floor(Date.now() / 1000) + ttl),
      nonce: agreement.id,
    };
    const signature = await this.account.signTypedData(receiveAuthorizationTypedData(pins.usdg, pins.chainId, authorization));
    const header = encodePaymentHeader({
      x402Version: X402_VERSION,
      resource: required.resource,
      accepted: offer!,
      payload: { signature, authorization },
    });
    const second = await this.send("POST", path, { body: {}, headers: { [PAYMENT_HEADER]: header } });
    if (!second.res.ok) throw new SealCoveError(second.res.status, errorOf(second.data) ?? second.res.statusText, second.data);
    const responseHeader = second.res.headers.get(PAYMENT_RESPONSE_HEADER);
    const payment = responseHeader ? decodePaymentResponse(responseHeader) : null;

    if (this.opts.rpcUrl) {
      const chain = await this.readAgreement(agreement.id);
      this.checkAgreementTuple(chain, agreement.id, {
        status: Status.Locked,
        payer: this.address,
        payee: task.worker!,
        amount: amountAtomic,
        deadline: agreement.deadline,
        termsHash,
        reviewWindow: task.reviewWindowHours * 3600,
        arbiter: pins.arbiter,
        verifier: task.autoRelease ? pins.verifier! : ZERO_ADDRESS,
      });
    }
    return { task: (second.data as { task: PublicTask }).task, agreementId: agreement.id, payment };
  }

  /** Locks every pending milestone in order. Returns the task after the last lock. */
  async lockAll(id: string, expect: { payee?: string } = {}): Promise<PublicTask> {
    let task = (await this.getTask(id)).task;
    for (const m of task.milestones) {
      if (m.status !== "pending") continue;
      task = (await this.lockMilestone(id, m.index, expect)).task;
    }
    return task;
  }

  /**
   * Signs the payer's EIP-712 Release for a milestone (agreement id recomputed locally) and has the server relay it.
   * Works while the milestone is locked, delivered, or disputed — the requester can always pay out. The signature
   * covers the delivery on record now (the receipt hash on chain, or none) and expires after an hour, so it cannot
   * pay for a later redelivery.
   */
  async release(id: string, index: number): Promise<PublicTask> {
    const detail = await this.getTask(id);
    const task = detail.task;
    if (detail.role !== "requester") fail("only the requester can release");
    const m = task.milestones[index];
    if (!m) fail(`task has no milestone ${index}`);
    if (!m!.agreementId) fail("milestone has no agreement");
    if (!isLive(m!.status)) fail(`milestone ${index} is ${m!.status}, not locked/delivered/disputed`);
    const { brief } = await this.openOwnBrief(detail, "brief-requester");
    checkBriefAgainstTask(brief, task);
    const pins = await this.pins();
    const agreementId = this.localAgreementId(task, brief, index, pins);
    const receiptHash = await this.currentReceiptHash(m!, agreementId);
    const validBefore = await this.signatureValidBefore();
    const signature = await this.account.signTypedData(
      releaseTypedData(pins.chainId, pins.escrow, agreementId, getAddress(task.worker!), receiptHash, validBefore),
    );
    return (await this.call<{ task: PublicTask }>("POST", this.milestonePath(id, index, "release"), { body: { signature, validBefore: String(validBefore) } })).task;
  }

  /**
   * Opens a dispute during the review window. Builds the evidence (the brief, the delivery exactly as this wallet
   * sees it, and `reason`), seals it to the arbiter's keys, signs EIP-712 `Dispute(id, receiptHash, validBefore)` for
   * that delivery and has the server relay it.
   */
  async dispute(id: string, index: number, input: DisputeInput): Promise<PublicTask> {
    const reason = input.reason?.trim();
    if (!reason) fail("a dispute needs a reason");
    if (reason!.length > MAX_REASON_CHARS) fail(`reason is longer than ${MAX_REASON_CHARS} characters`);
    const detail = await this.getTask(id);
    const task = detail.task;
    if (detail.role !== "requester") fail("only the requester can dispute");
    const m = task.milestones[index];
    if (!m) fail(`task has no milestone ${index}`);
    if (m!.status !== "delivered" || !m!.agreementId || !m!.receipt) fail(`milestone ${index} is ${m!.status}; only a delivered milestone can be disputed`);
    const { brief } = await this.openOwnBrief(detail, "brief-requester");
    checkBriefAgainstTask(brief, task);
    const pins = await this.pins();
    const agreementId = this.localAgreementId(task, brief, index, pins);
    const current = (await this.openDeliveries(id, detail)).find((d) => d.milestone === index && d.current);
    if (!current) fail(`milestone ${index}: no delivery matches the public receipt`);
    const evidence: DisputeEvidence = {
      v: 1,
      role: "requester",
      taskId: id,
      milestone: index,
      agreementId,
      reason: reason!,
      brief,
      artifactHash: current!.artifactHash,
      delivery: current!.delivery,
    };
    const box = sealTo(JSON.stringify(evidence), await this.arbiterRecipient(pins));
    const receiptHash = await this.currentReceiptHash(m!, agreementId);
    const validBefore = await this.signatureValidBefore();
    const signature = await this.account.signTypedData(disputeTypedData(pins.chainId, pins.escrow, agreementId, receiptHash, validBefore));
    return (await this.call<{ task: PublicTask }>("POST", this.milestonePath(id, index, "dispute"), { body: { signature, validBefore: String(validBefore), box } })).task;
  }

  /** Relays a refund to the payer once the deadline has passed — only for a milestone that was never delivered (anyone signed in). */
  async refund(id: string, index: number): Promise<PublicTask> {
    const m = (await this.getTask(id)).task.milestones[index];
    if (!m) fail(`task has no milestone ${index}`);
    if (m!.status !== "locked") {
      fail(`milestone ${index} is ${m!.status}: a refund is only for a locked milestone that was never delivered (delivered work goes through release, dispute or claim)`);
    }
    return (await this.call<{ task: PublicTask }>("POST", this.milestonePath(id, index, "refund"), { body: {} })).task;
  }

  /** After a dispute has sat unresolved for the arbiter timeout, anyone signed in can split it 50/50 (payee half, rounded down; payer the rest). */
  async expireDispute(id: string, index: number): Promise<PublicTask> {
    const m = (await this.getTask(id)).task.milestones[index];
    if (!m) fail(`task has no milestone ${index}`);
    if (m!.status !== "disputed") fail(`milestone ${index} is ${m!.status}, not disputed`);
    return (await this.call<{ task: PublicTask }>("POST", this.milestonePath(id, index, "expire-dispute"), { body: {} })).task;
  }

  /** Pays the worker once the review window of a delivered milestone has passed with no dispute (anyone signed in). */
  async claim(id: string, index: number): Promise<PublicTask> {
    const m = (await this.getTask(id)).task.milestones[index];
    if (!m) fail(`task has no milestone ${index}`);
    if (m!.status !== "delivered") fail(`milestone ${index} is ${m!.status}, not delivered`);
    return (await this.call<{ task: PublicTask }>("POST", this.milestonePath(id, index, "claim"), { body: {} })).task;
  }

  /**
   * Auto-release: asks the SeaLCove verifier key to release a delivered milestone. `secret` is the `attestSecret`
   * returned once by `postTask`. Only attest after you have checked the delivery yourself; the receipt hash is taken
   * from the public receipt (and compared with the chain when `rpcUrl` is set). Pass `artifactHash` to pin the
   * delivery you checked.
   */
  async attest(id: string, index: number, secret: string, opts: { artifactHash?: Hex } = {}): Promise<PublicTask> {
    if (!secret) fail("attest needs the task's attest secret");
    const task = (await this.getTask(id)).task;
    const m = task.milestones[index];
    if (!m) fail(`task has no milestone ${index}`);
    if (!task.autoRelease) fail("this task was not posted with autoRelease");
    if (m!.status !== "delivered" || !m!.receipt || !m!.agreementId) fail(`milestone ${index} is ${m!.status}, not delivered`);
    if (opts.artifactHash && opts.artifactHash.toLowerCase() !== m!.receipt!.artifactHash.toLowerCase()) {
      fail("the public receipt does not point at the delivery you checked");
    }
    const receiptHash = receiptHashOf(m!.receipt!);
    if (this.opts.rpcUrl) {
      const onChain = await this.readAgreement(m!.agreementId!);
      const [, , , , , , , , , , , chainReceiptHash] = onChain;
      if (chainReceiptHash.toLowerCase() !== receiptHash.toLowerCase()) fail("the public receipt does not match the receipt hash on chain");
    }
    return (
      await this.call<{ task: PublicTask }>("POST", this.milestonePath(id, index, "attest"), {
        auth: "none",
        headers: { authorization: `Bearer ${secret}` },
        body: { receiptHash },
      })
    ).task;
  }

  async decline(id: string, worker: string): Promise<PublicTask> {
    return (await this.call<{ task: PublicTask }>("POST", this.taskPath(id, "/decline"), { body: { worker: getAddress(worker) } })).task;
  }

  async unassign(id: string): Promise<PublicTask> {
    return (await this.call<{ task: PublicTask }>("POST", this.taskPath(id, "/unassign"), { body: {} })).task;
  }

  async cancel(id: string): Promise<PublicTask> {
    return (await this.call<{ task: PublicTask }>("POST", this.taskPath(id, "/cancel"), { body: {} })).task;
  }

  /**
   * The requester asks for changes on the current delivery, sealed to the worker. Off chain: the review window keeps
   * running, so still release or dispute before it ends.
   */
  async requestChanges(id: string, index: number, note: string): Promise<PublicTask> {
    const { task, role } = await this.getTask(id);
    if (role !== "requester") fail("only the requester can ask for changes");
    if (!task.worker || !task.workerKey) fail("this task has no approved worker");
    if (!note.trim()) fail("say what should change");
    await this.trustKeys("the worker", task.worker!, task.workerKey!, task.workerKeyPq, task.workerKeySig);
    const plain: RevisionNote = { v: 1, milestone: index, note };
    const box = sealTo(JSON.stringify(plain), { pub: task.workerKey!, pqPub: task.workerKeyPq ?? undefined });
    return (await this.call<{ task: PublicTask }>("POST", this.milestonePath(id, index, "revision"), { body: { box } })).task;
  }

  /** The requests for changes sealed to this wallet as the worker. Pass an already fetched `detail` to skip the request. */
  async openRevisions(id: string, detail?: TaskDetail): Promise<OpenedRevision[]> {
    detail ??= await this.getTask(id);
    if (detail.role !== "worker") fail("only the assigned worker can open requests for changes");
    const keys = await this.sealingKeys();
    const { milestones } = detail.task;
    return detail.revisions.map((r) => {
      const plain = JSON.parse(openBoxAnyText(r.box!, keys)) as RevisionNote;
      const m = milestones[r.milestone]!;
      return { milestone: r.milestone, delivery: r.delivery, note: String(plain.note), createdAt: r.createdAt, current: m.status === "delivered" && m.deliveries === r.delivery };
    });
  }

  /**
   * Opens every delivery sealed to this wallet (v1 or post-quantum v2 boxes); verifies the receipt's artifactHash
   * and every inline artifact's sha256. Pass an already fetched `detail` to skip the request.
   */
  async openDeliveries(id: string, detail?: TaskDetail): Promise<OpenedDelivery[]> {
    detail ??= await this.getTask(id);
    if (detail.role !== "requester") fail("only the requester can open deliveries");
    const keys = await this.sealingKeys();
    const out: OpenedDelivery[] = [];
    for (const b of detail.boxes.filter((x) => x.kind === "delivery")) {
      const bytes = openBoxAny(b.box, keys);
      const artifactHash = sha256Hex(bytes);
      const delivery = parseDelivery(bytes);
      if (delivery.milestone !== b.milestone) fail(`delivery box for milestone ${b.milestone} claims milestone ${delivery.milestone}`);
      for (const a of delivery.artifacts) {
        if (a.dataB64 !== undefined && sha256Hex(fromBase64(a.dataB64)).toLowerCase() !== a.sha256.toLowerCase()) {
          fail(`artifact ${a.name} (milestone ${b.milestone}) does not match its sha256`);
        }
      }
      const receipt = b.milestone === null ? null : detail.task.milestones[b.milestone]?.receipt;
      const current = !!receipt && receipt.artifactHash.toLowerCase() === artifactHash.toLowerCase();
      out.push({ milestone: delivery.milestone, boxHash: b.hash, artifactHash, current, boxVersion: boxVersionOf(b.box), delivery });
    }
    for (const m of detail.task.milestones) {
      if (m.receipt && !out.some((d) => d.milestone === m.index && d.current)) {
        fail(`milestone ${m.index}: public receipt artifactHash matches no delivery box`);
      }
    }
    return out.sort((a, b) => a.milestone - b.milestone || Number(b.current) - Number(a.current));
  }

  // ---------------------------------------------------------------- worker

  async requestTask(id: string, pitch: string, opts: RequestTaskOptions = {}): Promise<PublicTask> {
    if (pitch.length > 280) fail("pitch is longer than 280 characters");
    if (opts.agentId !== undefined && !/^\d{1,78}$/.test(opts.agentId)) fail("agentId must be a decimal ERC-8004 agent id");
    const keys = await this.sealingKeys();
    const body: Record<string, unknown> = {
      workerKey: keys.x25519.pub,
      workerKeyPq: keys.pq.publicKey,
      workerKeySig: await this.keyBinding(),
      pitch,
    };
    if (opts.agentId !== undefined) body.agentId = opts.agentId;
    return (await this.call<{ task: PublicTask }>("POST", this.taskPath(id, "/request"), { body })).task;
  }

  async withdraw(id: string): Promise<PublicTask> {
    return (await this.call<{ task: PublicTask }>("POST", this.taskPath(id, "/withdraw"), { body: {} })).task;
  }

  /** Opens the brief sealed to this wallet (worker or requester) and checks it against the public task. */
  async openBrief(id: string): Promise<Brief> {
    const detail = await this.getTask(id);
    const kind = detail.role === "requester" ? "brief-requester" : detail.role === "worker" ? "brief-worker" : null;
    if (!kind) fail(`no brief is sealed to you on task ${id} (role ${detail.role})`);
    const { brief } = await this.openOwnBrief(detail, kind!);
    checkBriefAgainstTask(brief, detail.task);
    return brief;
  }

  /**
   * Seals a Delivery to the requester (post-quantum when the requester published a PQ key), signs EIP-712
   * `Deliver(id, receiptHash, validBefore)` and posts the public receipt (artifactHash = sha256 of the plaintext). A redelivery
   * must change the artifacts, the notes or the receipt note: the escrow accepts each receipt hash once per agreement.
   */
  async deliver(id: string, index: number, input: DeliverInput): Promise<PublicTask> {
    const detail = await this.getTask(id);
    const task = detail.task;
    if (detail.role !== "worker") fail("only the assigned worker can deliver");
    const m = task.milestones[index];
    if (!m) fail(`task has no milestone ${index}`);
    if (m!.status !== "locked" && m!.status !== "delivered") fail(`milestone ${index} is ${m!.status}, not locked/delivered`);
    const artifacts: DeliveryArtifact[] = (input.artifacts ?? []).map(toArtifact);
    const { brief } = await this.openOwnBrief(detail, "brief-worker");
    checkBriefAgainstTask(brief, task);
    const verifier = input.verifier === undefined ? brief.verifier : input.verifier;
    const delivery: Delivery = { v: 1, milestone: index, notes: input.notes ?? "", artifacts };
    const plaintext = utf8(canonicalJSON(delivery));
    const note = input.note ?? delivery.notes.slice(0, 280);
    if (note.length > 280) fail("receipt note is longer than 280 characters");
    const receipt = { artifactHash: sha256Hex(plaintext), verifier, note };
    const receiptHash = receiptHashOf(receipt);
    if (m!.receipt && receiptHashOf(m!.receipt).toLowerCase() === receiptHash.toLowerCase()) {
      fail("this delivery's receipt is identical to the previous one; a redelivery must change the artifacts, notes or receipt note");
    }
    const pins = await this.pins();
    const agreementId = this.localAgreementId(task, brief, index, pins);
    const validBefore = await this.signatureValidBefore();
    const signature = await this.account.signTypedData(deliverTypedData(pins.chainId, pins.escrow, agreementId, receiptHash, validBefore));
    await this.trustKeys("the requester", task.requester, task.requesterKey, task.requesterKeyPq, task.requesterKeySig);
    const box = sealTo(plaintext, { pub: task.requesterKey, pqPub: task.requesterKeyPq ?? undefined });
    return (await this.call<{ task: PublicTask }>("POST", this.milestonePath(id, index, "deliver"), { body: { box, receipt, signature, validBefore: String(validBefore) } })).task;
  }

  /**
   * Worker's answer to a dispute (only while the milestone is `disputed`): the brief as the worker sees it, `notes`
   * and optional artifacts, sealed to the arbiter's keys.
   */
  async respond(id: string, index: number, input: RespondInput): Promise<PublicTask> {
    const notes = input.notes?.trim();
    if (!notes) fail("a response needs notes");
    const detail = await this.getTask(id);
    const task = detail.task;
    if (detail.role !== "worker") fail("only the assigned worker can respond");
    const m = task.milestones[index];
    if (!m) fail(`task has no milestone ${index}`);
    if (m!.status !== "disputed" || !m!.agreementId) fail(`milestone ${index} is ${m!.status}, not disputed`);
    const { brief } = await this.openOwnBrief(detail, "brief-worker");
    checkBriefAgainstTask(brief, task);
    const pins = await this.pins();
    const agreementId = this.localAgreementId(task, brief, index, pins);
    const evidence: DisputeEvidence = {
      v: 1,
      role: "worker",
      taskId: id,
      milestone: index,
      agreementId,
      notes: notes!,
      brief,
      artifacts: (input.artifacts ?? []).map(toArtifact),
    };
    const box = sealTo(JSON.stringify(evidence), await this.arbiterRecipient(pins));
    return (await this.call<{ task: PublicTask }>("POST", this.milestonePath(id, index, "respond"), { body: { box } })).task;
  }

  // ---------------------------------------------------------------- arbiter

  /**
   * Arbiter only: publishes this wallet's sealing keys (X25519 + X-Wing) so parties can seal dispute evidence to it.
   * The server accepts this only from a session whose address is the configured arbiter.
   */
  async registerArbiterKeys(): Promise<{ key: Hex; keyPq: Hex }> {
    const keys = await this.sealingKeys();
    const body = { key: keys.x25519.pub, keyPq: keys.pq.publicKey, keySig: await this.keyBinding() };
    await this.call("POST", "/api/arbiter/key", { body });
    this.cfg = null; // the published keys are part of /api/config
    return { key: body.key, keyPq: body.keyPq };
  }

  /**
   * Arbiter only: every disputed milestone with its evidence opened with this wallet's keys. Each evidence box is
   * checked (role, task, milestone, agreement id, brief against the public commitment); a box that fails a check
   * is reported with `problem` and no `evidence` instead of being trusted.
   */
  async arbiterCases(): Promise<ArbiterCase[]> {
    const keys = await this.sealingKeys();
    const raw = await this.call<{ cases: ArbiterCaseWire[] }>("GET", "/api/arbiter/cases");
    const out: ArbiterCase[] = [];
    for (const c of raw.cases) {
      // The public task is the reference every evidence box is checked against.
      const { task } = await this.getTask(c.taskId);
      const milestone = task.milestones[c.milestone];
      if (!milestone) continue;
      out.push({
        task,
        milestone,
        openedAt: c.openedAt,
        expiresAt: c.expiresAt,
        evidence: c.evidence.map((b): OpenedEvidence => {
          try {
            const ev = checkEvidence(parseEvidence(openBoxAnyText(b.box, keys)), task, milestone);
            if (ev.role !== b.side) fail(`box filed as ${b.side} evidence says it is from the ${ev.role}`);
            return { boxHash: b.hash, side: b.side, evidence: ev, problem: null };
          } catch (e) {
            return { boxHash: b.hash, side: b.side, evidence: null, problem: (e as Error).message };
          }
        }),
      });
    }
    return out;
  }

  /**
   * Arbiter only: rules on a disputed milestone — `toPayeeUsdg` goes to the worker, the rest back to the requester.
   * Signs EIP-712 `Resolve(id, toPayee, validBefore)` for an agreement id this wallet recomputed from the requester's verified
   * evidence (and, with `rpcUrl`, confirmed on chain), then has the server relay it.
   */
  async resolve(id: string, index: number, toPayeeUsdg: string): Promise<PublicTask> {
    const toPayee = parseUsdg(normUsdg(toPayeeUsdg));
    const pins = await this.pins();
    if (!isAddressEqual(pins.arbiter, this.address)) fail("this wallet is not the pinned arbiter");
    const c = (await this.arbiterCases()).find((x) => x.task.id === id && x.milestone.index === index);
    if (!c) fail(`milestone ${index} of task ${id} is not in your disputed cases`);
    const req = c!.evidence.find((e) => e.evidence?.role === "requester")?.evidence;
    if (!req) fail("no valid requester evidence on this case");
    const brief = req!.brief;
    checkBriefAgainstTask(brief, c!.task);
    const amount = parseUsdg(normUsdg(brief.milestones[index]!.amountUsdg));
    if (toPayee > amount) fail(`toPayeeUsdg ${toPayeeUsdg} exceeds the milestone amount ${formatUsdg(amount)}`);
    const agreementId = this.localAgreementId(c!.task, brief, index, pins);
    if (this.opts.rpcUrl) {
      const chain = await this.readAgreement(agreementId);
      this.checkAgreementTuple(chain, agreementId, {
        status: Status.Disputed,
        payer: c!.task.requester,
        payee: c!.task.worker!,
        amount,
        deadline: c!.task.deadlineAt!,
        termsHash: termsHashOf(c!.task.commitment),
        reviewWindow: c!.task.reviewWindowHours * 3600,
        arbiter: this.address,
        verifier: c!.task.autoRelease ? pins.verifier! : ZERO_ADDRESS,
      });
    }
    const validBefore = await this.signatureValidBefore();
    const signature = await this.account.signTypedData(resolveTypedData(pins.chainId, pins.escrow, agreementId, toPayee, validBefore));
    return (
      await this.call<{ task: PublicTask }>("POST", this.milestonePath(id, index, "resolve"), {
        body: { toPayeeAtomic: toPayee.toString(), signature, validBefore: String(validBefore) },
      })
    ).task;
  }

  // ---------------------------------------------------------------- internals

  /** Escrow/token/chain/arbiter the client signs against: the caller's pins, or the server config if explicitly trusted. */
  async pins(): Promise<Pins> {
    const e = this.opts.expect;
    if (e) {
      return {
        chainId: e.chainId,
        escrow: getAddress(e.escrow),
        usdg: { address: getAddress(e.usdg), name: e.usdgName ?? USDG.name, version: e.usdgVersion ?? USDG.version },
        arbiter: getAddress(e.arbiter),
        verifier: e.verifier ? getAddress(e.verifier) : null,
      };
    }
    const c = await this.config();
    return {
      chainId: c.chainId,
      escrow: getAddress(c.escrow),
      usdg: { address: getAddress(c.usdg.address), name: c.usdg.name, version: c.usdg.version },
      arbiter: getAddress(c.arbiter),
      verifier: c.verifier ? getAddress(c.verifier) : null,
    };
  }

  /** The agreement id this wallet computes itself from the verified brief and public fields; must equal the server's. */
  private localAgreementId(task: PublicTask, brief: Brief, index: number, pins: Pins): Hex {
    const m = task.milestones[index];
    if (!task.worker || task.deadlineAt === null || !m?.salt || !m.agreementId) return fail("milestone has no agreement");
    let verifier: Address = ZERO_ADDRESS;
    if (task.autoRelease) {
      if (!pins.verifier) fail("task has auto-release but no verifier is pinned or configured");
      verifier = pins.verifier!;
    }
    const params: LockParamsInput = {
      payer: getAddress(task.requester),
      payee: getAddress(task.worker),
      amount: parseUsdg(normUsdg(brief.milestones[index]!.amountUsdg)),
      deadline: task.deadlineAt,
      termsHash: termsHashOf(task.commitment),
      salt: m.salt,
      reviewWindow: task.reviewWindowHours * 3600,
      arbiter: pins.arbiter,
      verifier,
    };
    const id = agreementIdOf(pins.escrow, pins.chainId, params);
    if (id.toLowerCase() !== m.agreementId.toLowerCase()) fail("server agreement id does not match the locally computed one");
    return id;
  }

  /**
   * Keys to seal dispute evidence to. Always read fresh from the server (the arbiter may register after the first
   * `config()`), and only trusted when the config names the pinned arbiter (and the pinned PQ key, if any).
   */
  private async arbiterRecipient(pins: Pins): Promise<SealRecipient> {
    const c = await this.call<AppConfig>("GET", "/api/config", { auth: "none" });
    if (!isAddressEqual(c.arbiter, pins.arbiter)) fail(`server names arbiter ${c.arbiter}, expected ${pins.arbiter}`);
    if (!c.arbiterKey) fail("the arbiter has not published sealing keys yet; evidence cannot be sealed to it");
    const pinned = this.opts.expect?.arbiterKeyPq;
    if (pinned && c.arbiterKeyPq?.toLowerCase() !== pinned.toLowerCase()) fail("the arbiter's post-quantum key differs from the pinned one");
    await this.trustKeys("the arbiter", c.arbiter, c.arbiterKey!, c.arbiterKeyPq, c.arbiterKeySig);
    return { pub: c.arbiterKey!, pqPub: c.arbiterKeyPq ?? undefined };
  }

  private capAtomic(): bigint {
    const cap = parseUsdg(PILOT.capUsdg);
    if (this.opts.maxLockUsdg === undefined) return cap;
    const mine = parseUsdg(normUsdg(this.opts.maxLockUsdg));
    return mine < cap ? mine : cap;
  }

  private paymentRequired(res: Response, body: unknown): PaymentRequired {
    const header = res.headers.get(PAYMENT_REQUIRED_HEADER);
    const fromHeader = header ? decodePaymentRequired(header) : null;
    const fromBody = body && typeof body === "object" && "accepts" in body && Array.isArray(body.accepts) ? (body as PaymentRequired) : null;
    if (fromHeader && fromBody && canonicalJSON(fromHeader.accepts) !== canonicalJSON(fromBody.accepts)) {
      fail("402 body and PAYMENT-REQUIRED header disagree");
    }
    const pr = fromHeader ?? fromBody;
    if (!pr || pr.x402Version !== X402_VERSION || !Array.isArray(pr.accepts)) fail("402 without a usable x402 v2 offer");
    return pr!;
  }

  private async openOwnBrief(detail: TaskDetail, kind: "brief-requester" | "brief-worker"): Promise<{ plaintext: string; brief: Brief }> {
    const b: TaskBox | undefined = detail.boxes.find((x) => x.kind === kind);
    if (!b) fail(`task ${detail.task.id} has no ${kind} box for you`);
    const plaintext = openBoxAnyText(b!.box, await this.sealingKeys());
    return { plaintext, brief: parseBrief(plaintext) };
  }

  private rpc(): PublicClient {
    if (!this.opts.rpcUrl) fail("rpcUrl is required for on-chain reads");
    if (!this.chain) {
      this.chain = createPublicClient({ chain: robinhoodChain(this.opts.rpcUrl), transport: http(this.opts.rpcUrl) }) as PublicClient;
    }
    return this.chain;
  }

  /**
   * The receipt hash a release or dispute signature must bind to: the milestone's public receipt, or none
   * (`0x00…00`). With `rpcUrl` the chain is read too and must agree, so a signature never covers a delivery this
   * wallet has not seen.
   */
  private async currentReceiptHash(m: PublicMilestone, agreementId: Hex): Promise<Hex> {
    const receiptHash = m.receipt ? receiptHashOf(m.receipt) : zeroHash;
    if (this.opts.rpcUrl) {
      const onChain = (await this.readAgreement(agreementId))[11];
      if (onChain.toLowerCase() !== receiptHash.toLowerCase()) fail("the public receipt does not match the receipt hash on chain");
    }
    return receiptHash;
  }

  /**
   * `validBefore` for a relayed signature. The server and the contract judge it against chain time, so with `rpcUrl`
   * the base is the later of the latest block and this machine's clock; without it, the local clock.
   */
  private async signatureValidBefore(): Promise<bigint> {
    const wall = Math.floor(Date.now() / 1000);
    if (!this.opts.rpcUrl) return signatureDeadline(wall);
    const block = await this.rpc().getBlock({ blockTag: "latest" });
    return signatureDeadline(Math.max(wall, Number(block.timestamp)));
  }

  private async readAgreement(id: Hex): Promise<AgreementTuple> {
    const pins = await this.pins();
    return (await this.rpc().readContract({ address: pins.escrow, abi: ESCROW_ABI, functionName: "agreements", args: [id] })) as AgreementTuple;
  }

  private checkAgreementTuple(
    t: AgreementTuple,
    id: Hex,
    want: {
      status: number;
      payer: Address;
      payee: Address;
      amount: bigint;
      deadline: number;
      termsHash: Hex;
      reviewWindow: number;
      arbiter: Address;
      verifier: Address;
    },
  ): void {
    const [payer, payee, amount, deadline, status, termsHash, reviewWindow, , , arbiter, verifier] = t;
    if (
      status !== want.status ||
      !isAddressEqual(payer, want.payer) ||
      !isAddressEqual(payee, want.payee) ||
      BigInt(amount) !== want.amount ||
      Number(deadline) !== want.deadline ||
      termsHash.toLowerCase() !== want.termsHash.toLowerCase() ||
      Number(reviewWindow) !== want.reviewWindow ||
      !isAddressEqual(arbiter, want.arbiter) ||
      !isAddressEqual(verifier, want.verifier)
    ) {
      fail(`on-chain agreement ${id} does not match the signed terms`);
    }
  }
}

function boxVersionOf(box: string): 1 | 2 {
  return box.startsWith("sealcove-seal:v2|") ? 2 : 1;
}

function parseBrief(text: string): Brief {
  let b: Brief;
  try {
    b = JSON.parse(text);
  } catch {
    return fail("brief is not JSON");
  }
  if (b?.v !== 1 || typeof b.spec !== "string" || !Array.isArray(b.milestones) || !Array.isArray(b.attachments)) fail("brief has the wrong shape");
  return b;
}

function parseDelivery(bytes: Uint8Array): Delivery {
  let d: Delivery;
  try {
    d = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return fail("delivery is not JSON");
  }
  if (d?.v !== 1 || !Number.isInteger(d.milestone) || !Array.isArray(d.artifacts)) fail("delivery has the wrong shape");
  return d;
}

function parseEvidence(text: string): DisputeEvidence {
  let e: DisputeEvidence;
  try {
    e = JSON.parse(text);
  } catch {
    return fail("evidence is not JSON");
  }
  const ok =
    e?.v === 1 &&
    typeof e.taskId === "string" &&
    Number.isInteger(e.milestone) &&
    typeof e.agreementId === "string" &&
    !!e.brief &&
    typeof e.brief.spec === "string" &&
    (e.role === "requester"
      ? typeof e.reason === "string" && typeof e.artifactHash === "string" && e.delivery?.v === 1 && Array.isArray(e.delivery.artifacts)
      : e.role === "worker" && typeof e.notes === "string" && Array.isArray(e.artifacts));
  if (!ok) fail("evidence has the wrong shape");
  return e;
}

/** Evidence is only believed when it is about this very agreement and its brief is the one the task commits to. */
function checkEvidence(e: DisputeEvidence, task: PublicTask, m: PublicMilestone): DisputeEvidence {
  if (e.taskId !== task.id || e.milestone !== m.index) fail("evidence is about a different task or milestone");
  if (!m.agreementId || e.agreementId.toLowerCase() !== m.agreementId.toLowerCase()) fail("evidence names a different agreement");
  checkBriefAgainstTask(e.brief, task);
  if (e.role === "requester") {
    if (e.reason.length > MAX_REASON_CHARS) fail("evidence reason is too long");
    if (sha256Hex(utf8(canonicalJSON(e.delivery))).toLowerCase() !== e.artifactHash.toLowerCase()) fail("evidence delivery does not match its artifactHash");
    if (!m.receipt || m.receipt.artifactHash.toLowerCase() !== e.artifactHash.toLowerCase()) fail("evidence delivery is not the one the public receipt points at");
  }
  return e;
}

function toArtifact(a: ArtifactInput): DeliveryArtifact {
  if (!a.name || !a.mime) fail("artifact needs name and mime");
  const inline = [a.text, a.dataB64, a.bytes].filter((x) => x !== undefined);
  if (inline.length > 1) fail(`artifact ${a.name}: give one of text, dataB64, bytes`);
  if (inline.length === 0) {
    if (!a.url || !a.sha256) fail(`artifact ${a.name}: url-only artifacts need url and sha256`);
    if (!/^0x[0-9a-fA-F]{64}$/.test(a.sha256!)) fail(`artifact ${a.name}: sha256 must be 32-byte hex`);
    return { name: a.name, mime: a.mime, url: a.url, sha256: a.sha256!.toLowerCase() as Hex };
  }
  const bytes = a.bytes ?? (a.text !== undefined ? utf8(a.text) : fromBase64(a.dataB64!));
  const sha256 = sha256Hex(bytes);
  if (a.sha256 && a.sha256.toLowerCase() !== sha256) fail(`artifact ${a.name}: sha256 does not match its content`);
  const out: DeliveryArtifact = { name: a.name, mime: a.mime, dataB64: toBase64(bytes), sha256 };
  if (a.url) out.url = a.url;
  return out;
}
