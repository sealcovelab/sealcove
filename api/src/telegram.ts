import { randomBytes } from "node:crypto";
import { formatUsdg } from "@sealcove/core";
import type { Address } from "viem";
import { HttpError } from "./http.ts";
import { isTeamTest } from "./team.ts";
import type { Deps } from "./model.ts";
import { MAX_ATTEMPTS, RETRY_DELAYS, envelope, pause, type EventRow, type EventType } from "./notify.ts";

/**
 * Telegram alerts: a second channel of the notification outbox (notify.ts queues the rows, this file sends the ones marked
 * `telegram`). A wallet links a private chat with a single-use code; the bot is read with getUpdates long polling, so no
 * inbound webhook is needed. Messages carry public data only and are sent as plain text: task summaries are written by
 * strangers. The bot token is part of every request URL, so every error text is scrubbed before anybody sees it.
 */

const API = "https://api.telegram.org";
const CODE_SECONDS = 600;
const POLL_SECONDS = 30;
const CALL_TIMEOUT_MS = 10_000;
const BATCH = 30; // messages per pass: Telegram takes about 30 a second
const PER_CHAT_PER_PASS = 5;
const BACKOFF_MAX_MS = 60_000;

/** The `fetch` the Bot API is called with (tests pass a fake). */
export type TelegramFetch = (url: string, init: RequestInit) => Promise<Response>;

type Reply = { ok: true; result: unknown } | { ok: false; code: number; error: string; retryAfter: number | null };

interface BotResponse {
  ok?: boolean;
  result?: unknown;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
}

interface Update {
  update_id: number;
  message?: { chat: { id: number; type: string }; text?: string };
}

const HELP =
  "SeaLCove alerts.\n/newtasks: hear about every new task, no wallet needed (/newtasks off to stop).\nFor alerts about your own tasks, open the SeaLCove app, choose \"Telegram alerts\" in the account menu and follow the link.\n/stop: turn everything off.";
const UNSUBSCRIBED = "You will get no more new-task alerts.";
const COMMANDS = [
  { command: "newtasks", description: "Hear about every new task" },
  { command: "stop", description: "Turn all alerts off" },
  { command: "help", description: "What this bot does" },
];
const NEW_TASKS_PER_MESSAGE = 5;
// Names the wallet: a link someone else sent connects their wallet, and the reader has to be able to see that.
const linkedText = (address: string): string =>
  `Connected to wallet ${address.slice(0, 6)}…${address.slice(-4)}. Alerts about its tasks will arrive here. If that is not your wallet, send /stop.`;
const BAD_CODE = "That link has expired or was already used. Get a new one in the SeaLCove app: account menu, \"Telegram alerts\".";
const STOPPED = "Disconnected. You will get no more alerts here.";
const NOT_LINKED = "This chat is not connected to any wallet.";

const HEADLINES: Record<Exclude<EventType, "webhook.test">, string> = {
  "request.received": "A worker asked for your task.",
  "task.approved": "You were approved for a task.",
  "milestone.locked": "Funds are locked in escrow: you can start.",
  "milestone.delivered": "A delivery arrived for your task.",
  "milestone.revision_requested": "The requester asked for changes to your delivery.",
  "milestone.released": "You were paid for a milestone.",
  "milestone.refunded": "A milestone was refunded.",
  "milestone.disputed": "A dispute was opened.",
  "milestone.split": "A dispute ended in a split.",
  "milestone.review_ending": "The review window is ending. Release or dispute now, or the worker can claim the payment.",
  "milestone.claimable": "The review window closed. You can claim this milestone.",
  "milestone.refundable": "The deadline passed with nothing delivered. You can refund this milestone.",
  "milestone.ruling_due": "A dispute is waiting for your ruling.",
  "task.deadline_near": "The deadline is near and a milestone is not delivered yet.",
};

function timeLeft(seconds: number): string {
  const minutes = Math.max(1, Math.floor(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return `${Math.floor(minutes / 1440)} d ${Math.floor((minutes % 1440) / 60)} h`;
}

/** The text for one outbox row, from the same public facts a webhook gets; null when a reminder no longer holds. */
function messageFor(d: Deps, e: EventRow): string | null {
  const p = envelope(d, e);
  const m = p.milestoneStatus;
  const now = d.now();
  const sameDelivery = m?.status === "delivered" && (m.receiptHash ?? "") === e.ref;
  let until: number | null = null;
  switch (e.type) {
    case "milestone.delivered":
      if (sameDelivery) until = m.reviewEndsAt;
      break;
    case "milestone.review_ending":
      if (!sameDelivery || (m.reviewEndsAt ?? 0) <= now) return null;
      until = m.reviewEndsAt;
      break;
    case "milestone.claimable":
      if (!sameDelivery) return null;
      break;
    case "milestone.refundable":
      if (m?.status !== "locked") return null;
      break;
    case "milestone.ruling_due":
      if ((m?.rulingEndsAt ?? 0) <= now) return null;
      until = m!.rulingEndsAt;
      break;
    case "task.deadline_near":
      until = p.task?.deadlineAt ?? null;
      if (until === null || until <= now) return null;
      break;
  }
  const facts = [p.milestone === null ? null : `Milestone ${p.milestone + 1}`, m ? `${formatUsdg(BigInt(m.amountAtomic))} USDG` : null];
  return [
    HEADLINES[e.type as keyof typeof HEADLINES],
    p.task && `Task: ${p.task.summary.replace(/\s+/g, " ")}`,
    facts.filter(Boolean).join(" · "),
    until !== null && until > now && `Time left: ${timeLeft(until - now)}`,
    p.url,
  ]
    .filter(Boolean)
    .join("\n");
}

export function createTelegram(d: Deps, token: string, fetcher: TelegramFetch = fetch) {
  const scrub = (text: string): string => text.replaceAll(token, "<token>").slice(0, 200);
  const log = (text: string): void => console.error(`[api] telegram: ${text}`);

  /** One Bot API call. Never throws: a failure comes back as a scrubbed text (`code` 0 = no answer). */
  async function call(method: string, params: Record<string, unknown>, signal?: AbortSignal, timeoutMs = CALL_TIMEOUT_MS): Promise<Reply> {
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      const res = await fetcher(`${API}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const body = (await res.json()) as BotResponse;
      if (body.ok) return { ok: true, result: body.result };
      return { ok: false, code: body.error_code ?? res.status, error: scrub(body.description ?? `HTTP ${res.status}`), retryAfter: body.parameters?.retry_after ?? null };
    } catch (err) {
      return { ok: false, code: 0, error: scrub(err instanceof Error ? err.message : String(err)), retryAfter: null };
    }
  }

  const send = (chat: number, text: string, signal?: AbortSignal): Promise<Reply> =>
    call("sendMessage", { chat_id: chat, text, link_preview_options: { is_disabled: true } }, signal);

  // ---- links ----

  const linkOf = (address: string) =>
    d.db.query<{ chat_id: number; created_at: number }, [string]>("SELECT chat_id, created_at FROM telegram_links WHERE address = ?").get(address);

  /** Removes a wallet's link and code, and takes its unsent rows away from this channel. True when it was linked. */
  function unlink(address: string): boolean {
    d.db.query("DELETE FROM telegram_codes WHERE address = ?").run(address);
    d.db.query("UPDATE notify_events SET telegram = 0 WHERE address = ? AND telegram = 1 AND tg_done_at IS NULL").run(address);
    return d.db.query("DELETE FROM telegram_links WHERE address = ?").run(address).changes > 0;
  }

  function unlinkChat(chat: number): boolean {
    const rows = d.db.query<{ address: string }, [number]>("SELECT address FROM telegram_links WHERE chat_id = ?").all(chat);
    for (const r of rows) unlink(r.address);
    return rows.length > 0;
  }

  const unsubscribe = (chat: number): boolean => d.db.query("DELETE FROM telegram_feed WHERE chat_id = ?").run(chat).changes > 0;
  /** Everything this chat gets: its wallets' alerts and the new-task feed. */
  function forget(chat: number): boolean {
    const feed = unsubscribe(chat);
    return unlinkChat(chat) || feed;
  }

  // ---- new tasks ----

  // A task is listed to everyone only after the holders' first look, and is announced no sooner.
  const listedAfter = (): number => (d.config.token?.firstLookMinutes ?? 0) * 60;

  function subscribe(chat: number): string {
    const now = d.now();
    d.db.query("INSERT INTO telegram_feed (chat_id, seen_at, seen_id) VALUES (?, ?, '') ON CONFLICT (chat_id) DO NOTHING").run(chat, now);
    const open = d.db.query<{ n: number }, [number, number]>("SELECT COUNT(*) AS n FROM tasks WHERE state = 'open' AND created_at + ?1 <= ?2").get(listedAfter(), now)!.n;
    return `You will hear about new tasks here. Open right now: ${open}.\n${d.config.publicUrl}/app/#/board\n/newtasks off to stop.`;
  }

  /** One message per subscriber with the tasks listed since the last one. */
  async function announce(signal: AbortSignal): Promise<void> {
    const now = d.now();
    if (now < quietUntil) return;
    const delay = listedAfter();
    const after = "t.state = 'open' AND t.created_at + ?1 <= ?2 AND (t.created_at + ?1 > f.seen_at OR (t.created_at + ?1 = f.seen_at AND t.id > f.seen_id))";
    const due = d.db
      .query<{ chat_id: number }, [number, number, number]>(
        `SELECT f.chat_id FROM telegram_feed f WHERE EXISTS (SELECT 1 FROM tasks t WHERE ${after}) ORDER BY f.seen_at LIMIT ?3`,
      )
      .all(delay, now, BATCH);
    for (const { chat_id } of due) {
      if (signal.aborted) return;
      const tasks = d.db
        .query<{ id: string; category: string; summary: string; requester: string; atomic: number; listed: number }, [number, number, number]>(
          `SELECT t.id, t.category, t.summary, t.requester, t.created_at + ?1 AS listed,
             (SELECT SUM(amount_atomic) FROM milestones m WHERE m.task_id = t.id) AS atomic
           FROM tasks t JOIN telegram_feed f ON f.chat_id = ?3 WHERE ${after} ORDER BY listed, t.id`,
        )
        .all(delay, now, chat_id);
      const last = tasks.at(-1);
      if (!last) continue;
      const blocks = tasks.slice(0, NEW_TASKS_PER_MESSAGE).map((t) => {
        const team = isTeamTest(d.config.teamTestWallets, t.requester, null) ? " · posted by the SeaLCove team" : "";
        return [`${formatUsdg(BigInt(t.atomic))} USDG · ${t.category}${team}`, t.summary.replace(/\s+/g, " "), `${d.config.publicUrl}/app/#/task/${t.id}`].join("\n");
      });
      const more = tasks.length - blocks.length;
      const text = [tasks.length === 1 ? "New task on SeaLCove" : `${tasks.length} new tasks on SeaLCove`, ...blocks, ...(more > 0 ? [`${more} more: ${d.config.publicUrl}/app/#/board`] : [])].join("\n\n");
      const r = await send(chat_id, text, signal);
      if (r.ok) d.db.query("UPDATE telegram_feed SET seen_at = ?2, seen_id = ?3 WHERE chat_id = ?1").run(chat_id, last.listed, last.id);
      else if (signal.aborted) return;
      else if (r.code === 403) forget(chat_id);
      else {
        // left unmarked: the next pass sends it
        log(`sendMessage failed: ${r.error}`);
        if (r.code === 429) quietUntil = d.now() + (r.retryAfter ?? 60);
        if (r.code === 429 || r.code === 0 || r.code >= 500) return;
      }
    }
  }

  /** Spends a link code: the chat now gets that wallet's alerts, instead of any chat it was linked to before. Null when the code is no good. */
  function redeem(code: string, chat: number): string | null {
    const now = d.now();
    const row = d.db.query<{ address: string }, [string, number]>("DELETE FROM telegram_codes WHERE code = ?1 AND expires_at > ?2 RETURNING address").get(code, now);
    if (!row) return null;
    d.db
      .query("INSERT INTO telegram_links (address, chat_id, created_at) VALUES (?1, ?2, ?3) ON CONFLICT (address) DO UPDATE SET chat_id = ?2, created_at = ?3")
      .run(row.address, chat, now);
    return row.address;
  }

  let username: string | null = null;
  /** `https://t.me/<this bot>?start=<payload>`. */
  async function botUrl(payload: string): Promise<string> {
    if (username === null) {
      const r = await call("getMe", {});
      if (!r.ok) {
        log(`getMe failed: ${r.error}`);
        throw new HttpError(503, "Telegram is unreachable right now", { "retry-after": "60" });
      }
      const bot = r.result as { username: string }; // the Bot API's `User`: a bot always has a username
      username = bot.username;
    }
    return `https://t.me/${username}?start=${payload}`;
  }

  async function link(me: Address): Promise<{ url: string; expiresAt: number }> {
    const now = d.now();
    const expiresAt = now + CODE_SECONDS;
    const code = randomBytes(18).toString("base64url"); // only characters a `start` parameter may carry
    const url = await botUrl(code);
    d.db.query("DELETE FROM telegram_codes WHERE address = ?1 OR expires_at <= ?2").run(me, now);
    d.db.query("INSERT INTO telegram_codes (code, address, expires_at) VALUES (?, ?, ?)").run(code, me, expiresAt);
    return { url, expiresAt };
  }

  // ---- incoming messages ----

  async function handle(u: Update, signal?: AbortSignal): Promise<void> {
    const m = u.message;
    if (!m || m.chat.type !== "private") return;
    const chat = m.chat.id;
    const text = m.text?.trim() ?? "";
    const start = /^\/start(?:@\w+)?\s+([\w-]{1,64})$/.exec(text);
    const feed = /^\/newtasks(?:@\w+)?(\s+off)?$/.exec(text);
    let answer = HELP;
    if (start?.[1] === "newtasks") answer = subscribe(chat);
    else if (start) {
      const wallet = redeem(start[1]!, chat);
      answer = wallet ? linkedText(wallet) : BAD_CODE;
    } else if (feed) {
      if (!feed[1]) answer = subscribe(chat);
      else answer = unsubscribe(chat) ? UNSUBSCRIBED : NOT_LINKED;
    } else if (/^\/stop(?:@\w+)?$/.test(text)) answer = forget(chat) ? STOPPED : NOT_LINKED;
    const r = await send(chat, answer, signal);
    if (!r.ok && r.code === 403) forget(chat);
  }

  let offset = 0;
  /** One getUpdates round. False when Telegram did not answer with updates. */
  async function poll(signal?: AbortSignal): Promise<boolean> {
    const r = await call("getUpdates", { offset, timeout: POLL_SECONDS, allowed_updates: ["message"] }, signal, (POLL_SECONDS + 10) * 1000);
    if (!r.ok) {
      if (!signal?.aborted) log(`getUpdates failed: ${r.error}`);
      return false;
    }
    for (const u of r.result as Update[]) {
      offset = u.update_id + 1;
      await handle(u, signal);
    }
    return true;
  }

  /** Long polling until `signal` aborts; failures back off up to a minute. */
  async function run(signal: AbortSignal): Promise<void> {
    const menu = await call("setMyCommands", { commands: COMMANDS }, signal);
    if (!menu.ok && !signal.aborted) log(`setMyCommands failed: ${menu.error}`);
    let backoff = 1000;
    while (!signal.aborted) {
      let ok = false;
      try {
        ok = await poll(signal);
      } catch (err) {
        log(`handling an update failed: ${scrub(err instanceof Error ? err.message : String(err))}`);
      }
      if (ok) backoff = 1000;
      else if (!signal.aborted) {
        await pause(backoff, signal);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    }
  }

  // ---- outgoing alerts ----

  let quietUntil = 0; // Telegram asked us to slow down
  async function deliver(signal: AbortSignal): Promise<void> {
    const now = d.now();
    if (now < quietUntil) return;
    const due = d.db
      .query<EventRow & { tg_attempts: number }, [number, number, number]>(
        `SELECT * FROM (
           SELECT e.*, ROW_NUMBER() OVER (PARTITION BY l.chat_id ORDER BY e.tg_next_at, e.id) AS rn
           FROM notify_events e JOIN telegram_links l ON l.address = e.address
           WHERE e.telegram = 1 AND e.tg_done_at IS NULL AND e.tg_next_at <= ?1
         ) WHERE rn <= ?3 ORDER BY tg_next_at, id LIMIT ?2`,
      )
      .all(now, BATCH, PER_CHAT_PER_PASS);
    const done = (id: number) => d.db.query("UPDATE notify_events SET tg_done_at = ?2 WHERE id = ?1").run(id, d.now());
    for (const e of due) {
      if (signal.aborted) return;
      const to = linkOf(e.address);
      if (!to) continue; // unlinked during this pass
      const text = messageFor(d, e);
      if (text === null) {
        done(e.id);
        continue;
      }
      const r = await send(to.chat_id, text, signal);
      if (r.ok) done(e.id);
      else if (signal.aborted) return; // cut off by shutdown: not an attempt
      else if (r.code === 403) forget(to.chat_id); // the user blocked the bot
      else if (r.code === 429) {
        quietUntil = d.now() + (r.retryAfter ?? 60);
        return;
      } else {
        log(`sendMessage failed: ${r.error}`);
        const attempts = e.tg_attempts + 1;
        if (attempts >= MAX_ATTEMPTS) done(e.id);
        else d.db.query("UPDATE notify_events SET tg_attempts = ?2, tg_next_at = ?3 WHERE id = ?1").run(e.id, attempts, d.now() + RETRY_DELAYS[attempts - 1]!);
        if (r.code === 0 || r.code >= 500) return; // an outage: the rest waits for the next pass
      }
    }
  }

  let flushing: Promise<void> | null = null;

  return {
    status(me: Address): { linked: boolean; linkedAt: number | null } {
      const l = linkOf(me);
      return { linked: !!l, linkedAt: l?.created_at ?? null };
    },
    link,
    unlink,
    botUrl,
    poll,
    run,
    /** Sends what is due; a pass already running is joined, never doubled. */
    flush: (signal: AbortSignal): Promise<void> => (flushing ??= deliver(signal).then(() => announce(signal)).finally(() => (flushing = null))),
  };
}
