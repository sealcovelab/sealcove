import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const FINAL_TASK = "('paid','refunded','closed','cancelled')";
const FINAL_MILESTONE = "('released','refunded','split')";

/** Stamped into every v2 database: a v1 file (application_id 0, user_version 1) must never be opened by v2 code. */
const APPLICATION_ID = 0x53433032; // "SC02"

/** Columns of `milestones` that never change once the milestone is final (the reputation columns do, once). */
const MILESTONE_FROZEN_COLUMNS = [
  "task_id", "idx", "amount_atomic", "status", "agreement_id", "salt", "arbiter", "verifier",
  "lock_tx", "deliver_tx", "dispute_tx", "claim_tx", "release_tx", "refund_tx", "resolve_tx",
  "receipt", "receipt_hash", "deliveries",
  "locked_at", "delivered_at", "review_ends_at", "disputed_at", "released_at", "refunded_at", "split_at",
  "release_how", "paid_atomic", "resolution_how",
].join(", ");

/** Append-only. Each entry runs once, in order, tracked by PRAGMA user_version. Entry 1 is the whole v2 schema. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE tasks (
    id                  TEXT PRIMARY KEY CHECK (length(id) = 16),
    state               TEXT NOT NULL CHECK (state IN ('open','locking','working','paid','refunded','closed','cancelled')),
    category            TEXT NOT NULL CHECK (category IN ('research','code','data','content','ops','integration','other')),
    summary             TEXT NOT NULL,
    requester           TEXT NOT NULL,
    requester_key       TEXT NOT NULL,
    requester_key_pq    TEXT,
    worker              TEXT,
    worker_key          TEXT,
    worker_key_pq       TEXT,
    worker_agent_id     TEXT,
    bounty_atomic       INTEGER NOT NULL CHECK (bounty_atomic > 0),
    deadline_hours      INTEGER NOT NULL CHECK (deadline_hours BETWEEN 1 AND 720),
    review_window_hours INTEGER NOT NULL CHECK (review_window_hours BETWEEN 1 AND 336),
    auto_release        INTEGER NOT NULL CHECK (auto_release IN (0, 1)),
    attest_secret_hash  TEXT CHECK (auto_release = 1 OR attest_secret_hash IS NULL),
    deadline_at         INTEGER,
    commitment          TEXT NOT NULL,
    terms_hash          TEXT NOT NULL,
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL,
    approved_at         INTEGER,
    finalized_at        INTEGER
  );
  CREATE INDEX tasks_state ON tasks(state, created_at);
  CREATE INDEX tasks_requester ON tasks(requester, state);
  CREATE INDEX tasks_worker ON tasks(worker);

  CREATE TABLE milestones (
    task_id             TEXT NOT NULL REFERENCES tasks(id),
    idx                 INTEGER NOT NULL CHECK (idx BETWEEN 0 AND 4),
    amount_atomic       INTEGER NOT NULL CHECK (amount_atomic > 0),
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending','locked','delivered','disputed','released','refunded','split')),
    agreement_id        TEXT UNIQUE,
    salt                TEXT,
    arbiter             TEXT,
    verifier            TEXT,
    lock_tx             TEXT,
    deliver_tx          TEXT,
    dispute_tx          TEXT,
    claim_tx            TEXT,
    release_tx          TEXT,
    refund_tx           TEXT,
    resolve_tx          TEXT,
    receipt             TEXT,
    receipt_hash        TEXT,
    deliveries          INTEGER NOT NULL DEFAULT 0,
    locked_at           INTEGER,
    delivered_at        INTEGER,
    review_ends_at      INTEGER,
    disputed_at         INTEGER,
    released_at         INTEGER,
    refunded_at         INTEGER,
    split_at            INTEGER,
    release_how         INTEGER CHECK (release_how BETWEEN 0 AND 4),
    paid_atomic         INTEGER CHECK (paid_atomic >= 0 AND paid_atomic <= amount_atomic),
    resolution_how      TEXT CHECK (resolution_how IN ('arbiter','timeout')),
    reputation_tx       TEXT,
    reputation_attempts INTEGER NOT NULL DEFAULT 0,
    reputation_next_at  INTEGER,
    reputation_error    TEXT,
    PRIMARY KEY (task_id, idx)
  );

  CREATE TABLE requests (
    task_id       TEXT NOT NULL REFERENCES tasks(id),
    worker        TEXT NOT NULL,
    worker_key    TEXT NOT NULL,
    worker_key_pq TEXT,
    agent_id      TEXT,
    pitch         TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    PRIMARY KEY (task_id, worker)
  );
  CREATE INDEX requests_worker ON requests(worker);

  CREATE TABLE boxes (
    hash       TEXT PRIMARY KEY,
    task_id    TEXT NOT NULL REFERENCES tasks(id),
    kind       TEXT NOT NULL CHECK (kind IN ('brief-requester','brief-worker','delivery','dispute','response')),
    to_key_id  TEXT NOT NULL,
    milestone  INTEGER,
    author     TEXT NOT NULL,
    box        TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX boxes_task ON boxes(task_id, created_at);
  -- One piece of evidence per side and milestone.
  CREATE UNIQUE INDEX boxes_evidence ON boxes(task_id, milestone, kind) WHERE kind IN ('dispute','response');

  -- Receipt hashes already delivered for a milestone: the escrow accepts each only once, so a redelivery must differ.
  CREATE TABLE receipts (
    task_id      TEXT NOT NULL,
    idx          INTEGER NOT NULL,
    receipt_hash TEXT NOT NULL,
    tx           TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (task_id, idx, receipt_hash),
    FOREIGN KEY (task_id, idx) REFERENCES milestones(task_id, idx)
  );

  -- The arbiter's published sealing keys (evidence is sealed to them).
  CREATE TABLE arbiter_keys (
    address       TEXT PRIMARY KEY,
    key           TEXT NOT NULL,
    key_pq        TEXT NOT NULL,
    registered_at INTEGER NOT NULL
  );

  CREATE TABLE nonces (
    nonce      TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    used_at    INTEGER
  );

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    address    TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  -- Tasks: born open, never deleted, final states frozen, only legal transitions (protocol §5).
  CREATE TRIGGER tasks_insert_open BEFORE INSERT ON tasks WHEN NEW.state <> 'open'
  BEGIN SELECT RAISE(ABORT, 'task must start open'); END;

  CREATE TRIGGER tasks_no_delete BEFORE DELETE ON tasks
  BEGIN SELECT RAISE(ABORT, 'tasks are never deleted'); END;

  CREATE TRIGGER tasks_final_frozen BEFORE UPDATE ON tasks WHEN OLD.state IN ${FINAL_TASK}
  BEGIN SELECT RAISE(ABORT, 'task is final'); END;

  CREATE TRIGGER tasks_transition BEFORE UPDATE OF state ON tasks
  WHEN NEW.state <> OLD.state AND NOT (
       (OLD.state = 'open' AND NEW.state = 'locking'
          AND NEW.worker IS NOT NULL AND NEW.deadline_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM milestones m WHERE m.task_id = NEW.id AND m.agreement_id IS NULL))
    OR (OLD.state = 'open' AND NEW.state = 'cancelled')
    OR (OLD.state = 'locking' AND NEW.state IN ('open','cancelled')
          AND NOT EXISTS (SELECT 1 FROM milestones m WHERE m.task_id = NEW.id AND m.status <> 'pending'))
    OR (OLD.state = 'locking' AND NEW.state = 'working'
          AND NOT EXISTS (SELECT 1 FROM milestones m WHERE m.task_id = NEW.id AND m.status = 'pending'))
    OR (OLD.state = 'working' AND NEW.state = 'paid'
          AND NOT EXISTS (SELECT 1 FROM milestones m WHERE m.task_id = NEW.id AND m.status <> 'released'))
    OR (OLD.state = 'working' AND NEW.state = 'refunded'
          AND NOT EXISTS (SELECT 1 FROM milestones m WHERE m.task_id = NEW.id AND m.status <> 'refunded'))
    OR (OLD.state = 'working' AND NEW.state = 'closed'
          AND NOT EXISTS (SELECT 1 FROM milestones m WHERE m.task_id = NEW.id AND m.status NOT IN ${FINAL_MILESTONE})
          AND EXISTS (SELECT 1 FROM milestones m WHERE m.task_id = NEW.id AND m.status <> 'released')
          AND EXISTS (SELECT 1 FROM milestones m WHERE m.task_id = NEW.id AND m.status <> 'refunded'))
  )
  BEGIN SELECT RAISE(ABORT, 'illegal task transition'); END;

  -- Milestones: born pending, final statuses frozen, only legal transitions, ≤ 3 deliveries.
  CREATE TRIGGER milestones_insert_pending BEFORE INSERT ON milestones WHEN NEW.status <> 'pending' OR NEW.deliveries <> 0
  BEGIN SELECT RAISE(ABORT, 'milestone must start pending'); END;

  CREATE TRIGGER milestones_no_delete BEFORE DELETE ON milestones
  BEGIN SELECT RAISE(ABORT, 'milestones are never deleted'); END;

  -- Final means final: every column but the reputation bookkeeping is frozen.
  CREATE TRIGGER milestones_final_frozen BEFORE UPDATE OF ${MILESTONE_FROZEN_COLUMNS} ON milestones
  WHEN OLD.status IN ${FINAL_MILESTONE}
  BEGIN SELECT RAISE(ABORT, 'milestone is final'); END;

  -- pending → locked → delivered → disputed → released | refunded | split; locked|delivered → released | refunded.
  CREATE TRIGGER milestones_transition BEFORE UPDATE OF status ON milestones
  WHEN NEW.status <> OLD.status AND NOT (
       (OLD.status = 'pending' AND NEW.status = 'locked' AND NEW.agreement_id IS NOT NULL)
    OR (OLD.status = 'locked' AND NEW.status IN ('delivered','released','refunded'))
    OR (OLD.status = 'delivered' AND NEW.status IN ('disputed','released','refunded'))
    OR (OLD.status = 'disputed' AND NEW.status IN ('released','refunded','split'))
  )
  BEGIN SELECT RAISE(ABORT, 'illegal milestone transition'); END;

  CREATE TRIGGER milestones_disputed_needs_time BEFORE UPDATE OF status ON milestones
  WHEN NEW.status = 'disputed' AND OLD.status <> 'disputed' AND NEW.disputed_at IS NULL
  BEGIN SELECT RAISE(ABORT, 'a dispute needs its opening time'); END;

  -- A final status carries exactly the money it moved: released = all to the worker, refunded = none, split = some.
  CREATE TRIGGER milestones_settlement BEFORE UPDATE OF status ON milestones
  WHEN NEW.status <> OLD.status AND NEW.status IN ${FINAL_MILESTONE} AND (NEW.paid_atomic IS NULL OR NOT (
       (NEW.status = 'released' AND NEW.paid_atomic = NEW.amount_atomic)
    OR (NEW.status = 'refunded' AND NEW.paid_atomic = 0)
    OR (NEW.status = 'split' AND NEW.paid_atomic > 0 AND NEW.paid_atomic < NEW.amount_atomic)
  ))
  BEGIN SELECT RAISE(ABORT, 'illegal settlement amounts'); END;

  CREATE TRIGGER milestones_deliveries BEFORE UPDATE OF deliveries ON milestones
  WHEN NEW.deliveries < OLD.deliveries OR NEW.deliveries > 3
    OR (NEW.deliveries > OLD.deliveries AND OLD.status NOT IN ('locked','delivered'))
  BEGIN SELECT RAISE(ABORT, 'illegal delivery count'); END;

  CREATE TRIGGER milestones_agreement_fixed BEFORE UPDATE OF agreement_id, salt, arbiter, verifier ON milestones
  WHEN OLD.status <> 'pending'
   AND (NEW.agreement_id IS NOT OLD.agreement_id OR NEW.salt IS NOT OLD.salt
        OR NEW.arbiter IS NOT OLD.arbiter OR NEW.verifier IS NOT OLD.verifier)
  BEGIN SELECT RAISE(ABORT, 'agreement is fixed once locked'); END;

  -- Reputation feedback is written once, and only for a milestone that paid the worker something.
  CREATE TRIGGER milestones_reputation_once BEFORE UPDATE OF reputation_tx ON milestones
  WHEN NEW.reputation_tx IS NOT OLD.reputation_tx
   AND (OLD.reputation_tx IS NOT NULL OR OLD.status NOT IN ('released','split') OR COALESCE(OLD.paid_atomic, 0) = 0)
  BEGIN SELECT RAISE(ABORT, 'reputation is recorded once, for a paid milestone'); END;
  `,
  // 2: sweeper rotation (last_synced_at) and the request ledger behind the per-wallet request caps.
  `
  ALTER TABLE tasks ADD COLUMN last_synced_at INTEGER;
  CREATE INDEX tasks_sync_queue ON tasks(state, last_synced_at);

  -- Every request a wallet ever made on a task, withdrawn or declined ones included: a request row is deleted
  -- on withdraw/decline, this ledger is what keeps "withdraw and ask again" from being free.
  CREATE TABLE request_log (
    task_id    TEXT NOT NULL REFERENCES tasks(id),
    worker     TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX request_log_task_worker ON request_log(task_id, worker);
  CREATE INDEX request_log_worker_time ON request_log(worker, created_at);
  CREATE INDEX tasks_requester_time ON tasks(requester, created_at);
  `,
  // 3: escrow v2.1 lets the owner hand a disputed agreement whose arbiter was revoked to the current arbiter
  // (reassignArbiter): the milestone follows it while disputed, and the parties file their evidence again under the new
  // arbiter's keys (one piece per side, milestone and key).
  `
  DROP TRIGGER milestones_agreement_fixed;
  CREATE TRIGGER milestones_agreement_fixed BEFORE UPDATE OF agreement_id, salt, arbiter, verifier ON milestones
  WHEN OLD.status <> 'pending'
   AND (NEW.agreement_id IS NOT OLD.agreement_id OR NEW.salt IS NOT OLD.salt OR NEW.verifier IS NOT OLD.verifier
        OR (NEW.arbiter IS NOT OLD.arbiter AND OLD.status <> 'disputed'))
  BEGIN SELECT RAISE(ABORT, 'agreement is fixed once locked'); END;

  DROP INDEX boxes_evidence;
  CREATE UNIQUE INDEX boxes_evidence ON boxes(task_id, milestone, kind, to_key_id) WHERE kind IN ('dispute','response');
  `,
  // 4: the weekly holder vote (inert unless TOKEN_ADDRESS is set). `week` is the unix time of the Monday 00:00 UTC that
  // opens it. A wallet has one row per week, changeable until the week closes. The first request after the boundary
  // writes the week's tally once into vote_results (a JSON list of {choice, voters, weight}, weight in atomic token
  // units as a decimal string: balances can exceed 2^63) and from then on neither the week's votes nor its result change.
  `
  CREATE TABLE votes (
    week       INTEGER NOT NULL,
    wallet     TEXT NOT NULL,
    choice     TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (week, wallet)
  ) WITHOUT ROWID;

  CREATE TABLE vote_results (
    week      INTEGER PRIMARY KEY,
    closed_at INTEGER NOT NULL,
    decimals  INTEGER NOT NULL,
    tally     TEXT NOT NULL
  );

  CREATE TRIGGER votes_never_deleted BEFORE DELETE ON votes
  BEGIN SELECT RAISE(ABORT, 'votes are never deleted'); END;
  CREATE TRIGGER votes_closed_insert BEFORE INSERT ON votes
  WHEN EXISTS (SELECT 1 FROM vote_results WHERE week = NEW.week)
  BEGIN SELECT RAISE(ABORT, 'a closed vote is never changed'); END;
  CREATE TRIGGER votes_closed_update BEFORE UPDATE ON votes
  WHEN EXISTS (SELECT 1 FROM vote_results WHERE week = OLD.week OR week = NEW.week)
  BEGIN SELECT RAISE(ABORT, 'a closed vote is never changed'); END;
  CREATE TRIGGER vote_results_frozen_update BEFORE UPDATE ON vote_results
  BEGIN SELECT RAISE(ABORT, 'a closed vote is never changed'); END;
  CREATE TRIGGER vote_results_frozen_delete BEFORE DELETE ON vote_results
  BEGIN SELECT RAISE(ABORT, 'a closed vote is never changed'); END;
  `,
  // 5: webhook notifications (notify.ts). One endpoint per wallet; the outbox is idempotent through its unique key and holds
  // ids only, never briefs or deliveries.
  `
  CREATE TABLE webhooks (
    address     TEXT PRIMARY KEY,
    url         TEXT NOT NULL,
    secret      TEXT NOT NULL,
    active      INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at  INTEGER NOT NULL,
    failures    INTEGER NOT NULL DEFAULT 0,
    last_ok_at  INTEGER,
    last_error  TEXT
  );

  CREATE TABLE notify_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    address      TEXT NOT NULL,
    type         TEXT NOT NULL,
    task_id      TEXT NOT NULL,
    idx          INTEGER NOT NULL,
    ref          TEXT NOT NULL,
    occurred_at  INTEGER NOT NULL,
    next_at      INTEGER NOT NULL,
    attempts     INTEGER NOT NULL DEFAULT 0,
    delivered_at INTEGER,
    failed_at    INTEGER,
    last_error   TEXT,
    UNIQUE (address, type, task_id, idx, ref)
  );
  CREATE INDEX notify_due ON notify_events(next_at) WHERE delivered_at IS NULL AND failed_at IS NULL;
  `,
  // 6: webhook upgrade. A rotated secret stays valid next to the new one for a day (prev_secret*), an endpoint can subscribe
  // to a subset of events (events: JSON list, NULL = all), a switched-off endpoint records when (deactivated_at), and the
  // outbox keeps what the last attempt got back so the owner can read it (last_status, last_attempt_at, notify_address).
  `
  ALTER TABLE webhooks ADD COLUMN prev_secret TEXT;
  ALTER TABLE webhooks ADD COLUMN prev_secret_until INTEGER;
  ALTER TABLE webhooks ADD COLUMN events TEXT;
  ALTER TABLE webhooks ADD COLUMN deactivated_at INTEGER;
  ALTER TABLE notify_events ADD COLUMN last_status INTEGER;
  ALTER TABLE notify_events ADD COLUMN last_attempt_at INTEGER;
  CREATE INDEX notify_address ON notify_events(address, id);
  `,
  // 7: a wallet's own signature over the sealing keys it publishes (requesters, applicants, the arbiter), so a counterparty
  // can check the keys against the wallet address instead of trusting the server's copy. NULL = not signed.
  `
  ALTER TABLE tasks ADD COLUMN requester_key_sig TEXT;
  ALTER TABLE tasks ADD COLUMN worker_key_sig TEXT;
  ALTER TABLE requests ADD COLUMN worker_key_sig TEXT;
  ALTER TABLE arbiter_keys ADD COLUMN key_sig TEXT;
  `,
  // 8: pull feed of the webhook events (GET /api/events). `event_feeds` lists the wallets that use it (added on first call, no
  // back-fill; dropped after 30 idle days). Their events go into the same outbox; `notify_events.webhook` says whether the
  // webhook sender may deliver the row (1, also what every earlier row is) or it exists only for the feed (0).
  `
  ALTER TABLE notify_events ADD COLUMN webhook INTEGER NOT NULL DEFAULT 1 CHECK (webhook IN (0, 1));
  CREATE TABLE event_feeds (
    address      TEXT PRIMARY KEY,
    created_at   INTEGER NOT NULL,
    last_read_at INTEGER NOT NULL
  );
  `,
  // 9: relayed transactions per acting wallet (the gas budget in relay-budget.ts); rows older than 48 h are pruned by the sweep.
  `
  CREATE TABLE relay_usage (
    address TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX relay_usage_address_at ON relay_usage(address, at);
  CREATE INDEX relay_usage_at ON relay_usage(at);
  `,
  // 10: a requester's request for changes on a delivery, sealed to the worker. One per delivery; it moves nothing on chain.
  `
  CREATE TABLE revisions (
    task_id    TEXT NOT NULL,
    idx        INTEGER NOT NULL,
    delivery   INTEGER NOT NULL,
    hash       TEXT NOT NULL UNIQUE,
    box        TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, idx, delivery),
    FOREIGN KEY (task_id, idx) REFERENCES milestones(task_id, idx)
  );
  `,
  // 11: Telegram alerts (telegram.ts): one chat per wallet, single-use link codes, and the outbox's second channel
  // (`telegram`, with its own retry state, apart from the webhook's).
  `
  CREATE TABLE telegram_links (
    address    TEXT PRIMARY KEY,
    chat_id    INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE telegram_codes (
    code       TEXT PRIMARY KEY,
    address    TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  ALTER TABLE notify_events ADD COLUMN telegram INTEGER NOT NULL DEFAULT 0 CHECK (telegram IN (0, 1));
  ALTER TABLE notify_events ADD COLUMN tg_attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE notify_events ADD COLUMN tg_next_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE notify_events ADD COLUMN tg_done_at INTEGER;
  CREATE INDEX notify_telegram_due ON notify_events(tg_next_at) WHERE telegram = 1 AND tg_done_at IS NULL;
  `,
  // 12: chats that asked the bot for new tasks (no wallet), with the last task each was told about.
  `
  CREATE TABLE telegram_feed (
    chat_id INTEGER PRIMARY KEY,
    seen_at INTEGER NOT NULL,
    seen_id TEXT NOT NULL
  );
  `,
];


export type DB = Database;

export function openDb(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  migrate(db);
  return db;
}

export function migrate(db: Database): void {
  const current = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
  const appId = db.query<{ application_id: number }, []>("PRAGMA application_id").get()?.application_id ?? 0;
  if (current > 0 && appId !== APPLICATION_ID) {
    throw new Error("this database file is not a SeaLCove v2 database (a v1 file?): v2 needs a fresh DB_PATH");
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      if (v === 0) db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    })();
  }
}
