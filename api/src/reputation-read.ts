import { getAddress } from "viem";
import {
  FEEDBACK_TAG1,
  FEEDBACK_TAG2,
  USDG,
  formatUsdg,
  isAgentId,
  txUrl,
  type Hex,
  type ReputationAgent,
  type ReputationDetail,
  type ReputationIndex,
  type ReputationLine,
} from "@sealcove/core";
import { ChainError, type FeedbackLog } from "./chain.ts";
import { bad, notFound } from "./http.ts";
import type { Deps } from "./model.ts";

const TTL_SECONDS = 60;
/** A failed registry read is remembered briefly, so a dead RPC is not hit once per visitor. */
const FAILURE_TTL_SECONDS = 10;
const MAX_AGENTS = 100;
const MAX_LINES = 200;
const DETAIL_CACHE_MAX = 128;

interface KnownAgent {
  address: Hex;
  agentId: string;
}

/** Workers whose approved tasks carried a verified ERC-8004 agent id: the only agents the registry is ever asked about. */
function knownAgents(d: Deps): KnownAgent[] {
  return d.db
    .query<{ address: string; agent_id: string }, [number]>(
      `SELECT worker AS address, worker_agent_id AS agent_id FROM tasks
       WHERE worker IS NOT NULL AND worker_agent_id IS NOT NULL
       GROUP BY worker, worker_agent_id ORDER BY MAX(approved_at) DESC, worker LIMIT ?`,
    )
    .all(MAX_AGENTS)
    .map((r) => ({ address: getAddress(r.address) as Hex, agentId: r.agent_id }));
}

/** Only what SeaLCove's relayer wrote with SeaLCove's tags and the USDG decimals counts as a SeaLCove line. */
const ours = (l: FeedbackLog): boolean => l.tag1 === FEEDBACK_TAG1 && l.tag2 === FEEDBACK_TAG2 && l.valueDecimals === USDG.decimals && l.value > 0n;

interface Summary {
  count: number;
  totalAtomic: bigint;
  lastAt: number | null;
}

function summarize(logs: FeedbackLog[]): Summary {
  let total = 0n;
  let last: number | null = null;
  for (const l of logs) {
    total += l.value;
    if (l.at !== null && (last === null || l.at > last)) last = l.at;
  }
  return { count: logs.length, totalAtomic: total, lastAt: last };
}

/** Exact average of atomic amounts, as a decimal USDG string rounded half up to the 6th decimal. */
export function averageUsdg(total: bigint, count: number): string {
  if (count === 0) return "0";
  const n = BigInt(count);
  return formatUsdg((total + n / 2n) / n);
}

/**
 * Live, public view of the feedback SeaLCove's relayer wrote to the ERC-8004 Reputation Registry for paid milestones.
 * The registry is the source: nothing here is stored, nothing is invented, and an unreadable registry is reported as
 * `available: false` rather than as an empty record. Results are reused for `TTL_SECONDS`.
 */
export function createReputationReads(d: Deps): {
  index: () => Promise<ReputationIndex>;
  detail: (agentId: string) => Promise<ReputationDetail>;
} {
  const base = () => ({
    generatedAt: d.now(),
    enabled: d.config.reputation.enabled,
    registry: d.config.reputation.reputationRegistry,
    identityRegistry: d.config.reputation.identityRegistry,
    writer: d.chain.relayer,
  });

  let indexCache: { at: number; ttl: number; value: ReputationIndex } | null = null;
  const detailCache = new Map<string, { at: number; ttl: number; value: ReputationDetail }>();

  async function readLogs(agentIds: string[]): Promise<FeedbackLog[] | null> {
    if (!d.config.reputation.enabled || agentIds.length === 0) return [];
    try {
      return (await d.chain.feedbackLogs(agentIds)).filter(ours);
    } catch (e) {
      if (!(e instanceof ChainError)) throw e;
      console.error(`[api] reputation registry unreadable: ${e.message}`);
      return null;
    }
  }

  return {
    async index() {
      const now = d.now();
      if (indexCache && now - indexCache.at < indexCache.ttl) return indexCache.value;
      const known = knownAgents(d);
      const logs = await readLogs([...new Set(known.map((k) => k.agentId))]);
      const byAgent = new Map<string, FeedbackLog[]>();
      for (const l of logs ?? []) {
        const list = byAgent.get(l.agentId);
        if (list) list.push(l);
        else byAgent.set(l.agentId, [l]);
      }
      const agents: ReputationAgent[] = known.map((k) => {
        if (logs === null) return { address: k.address, agentId: k.agentId, lines: null, average: null, lastAt: null };
        const s = summarize(byAgent.get(k.agentId) ?? []);
        return { address: k.address, agentId: k.agentId, lines: s.count, average: s.count ? averageUsdg(s.totalAtomic, s.count) : null, lastAt: s.lastAt };
      });
      // Agents with feedback first (most lines, then most recent); the rest keep the newest-registered order.
      agents.sort((a, b) => (b.lines ?? 0) - (a.lines ?? 0) || (b.lastAt ?? 0) - (a.lastAt ?? 0));
      const value: ReputationIndex = { ...base(), available: logs !== null, agents };
      indexCache = { at: now, ttl: logs === null ? FAILURE_TTL_SECONDS : TTL_SECONDS, value };
      return value;
    },

    async detail(agentId) {
      if (!isAgentId(agentId)) throw bad("agentId must be a decimal integer");
      const now = d.now();
      const hit = detailCache.get(agentId);
      if (hit && now - hit.at < hit.ttl) return hit.value;
      const known = knownAgents(d).find((k) => k.agentId === agentId);
      if (!known) throw notFound("no worker of this market has used that agent id");
      const logs = await readLogs([agentId]);
      let value: ReputationDetail;
      if (logs === null) {
        value = { ...base(), available: false, agentId, address: known.address, lines: null, count: null, average: null, totalUsdg: null, lastAt: null };
      } else {
        const s = summarize(logs);
        const byTx = new Map(
          d.db
            .query<{ tx: string; task_id: string; idx: number }, []>("SELECT reputation_tx AS tx, task_id, idx FROM milestones WHERE reputation_tx IS NOT NULL")
            .all()
            .map((r) => [r.tx.toLowerCase(), r] as const),
        );
        const lines: ReputationLine[] = logs
          .slice(-MAX_LINES)
          .reverse()
          .map((l) => {
            const m = byTx.get(l.tx.toLowerCase());
            return {
              index: l.index,
              value: l.value.toString(),
              valueUsdg: formatUsdg(l.value),
              tag1: l.tag1,
              tag2: l.tag2,
              endpoint: l.endpoint,
              taskId: m?.task_id ?? null,
              milestone: m?.idx ?? null,
              tx: l.tx,
              txUrl: txUrl(l.tx, d.config.explorerUrl),
              at: l.at,
            };
          });
        value = {
          ...base(),
          available: true,
          agentId,
          address: known.address,
          lines,
          count: s.count,
          average: s.count ? averageUsdg(s.totalAtomic, s.count) : null,
          totalUsdg: formatUsdg(s.totalAtomic),
          lastAt: s.lastAt,
        };
      }
      if (detailCache.size >= DETAIL_CACHE_MAX) detailCache.delete(detailCache.keys().next().value!);
      detailCache.set(agentId, { at: now, ttl: logs === null ? FAILURE_TTL_SECONDS : TTL_SECONDS, value });
      return value;
    },
  };
}
