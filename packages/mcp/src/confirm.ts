import type { Address } from "viem";
import { randomHex, type WebhookEventType } from "@sealcove/core";

export const CONFIRM_TTL_MS = 10 * 60 * 1000;

export type PendingKind = "approve_and_lock" | "release" | "dispute" | "claim" | "expire_dispute" | "attest" | "resolve" | "webhook_set" | "webhook_delete";

export interface Pending {
  kind: PendingKind;
  taskId: string;
  payee: Address;
  milestone: number | null;
  fingerprint: string;
  /** One line for the human: what exactly will be signed. Printed with the code when out-of-band confirmation is on. */
  label: string;
  /** What the human saw in the summary and the confirming call must not change (reason, split, attest secret). */
  detail?: { reason?: string; toPayeeUsdg?: string; secret?: string; artifactHash?: string; webhook?: { url: string; events?: WebhookEventType[] } };
  expires: number;
}

export interface Confirmations {
  /**
   * Registers a pending two-step action. Normally the code (`confirmId`) is returned to the caller, which is the same
   * model that makes the second call: that is a guard against accidents. With `humanConfirm` the code is written to
   * `stderr` only (for the person running the server) and the result tells the model to ask the human for it.
   */
  remember(p: Omit<Pending, "expires">): { confirmId?: string; confirmation?: string; expiresAt: string };
  /** Consumes a code (single use); throws when unknown, of another kind or task, or expired. */
  take(confirmId: string, kind: PendingKind, taskId?: string): Pending;
}

export function createConfirmations(o: { humanConfirm: boolean; stderr: (line: string) => void; now?: () => number }): Confirmations {
  const pending = new Map<string, Pending>();
  const clock = o.now ?? Date.now;
  return {
    remember(p) {
      const now = clock();
      for (const [k, v] of pending) if (v.expires <= now) pending.delete(k);
      const confirmId = randomHex(8).slice(2);
      pending.set(confirmId, { ...p, expires: now + CONFIRM_TTL_MS });
      const expiresAt = new Date(now + CONFIRM_TTL_MS).toISOString();
      if (!o.humanConfirm) return { confirmId, expiresAt };
      o.stderr(`[sealcove-mcp] confirmation code ${confirmId} (valid until ${expiresAt}): ${p.label}`);
      return {
        confirmation:
          "A one-time confirmation code was written to this MCP server's stderr for your human. Show the summary to the human; only if they approve, " +
          "ask them for the code and call again with it as confirmId. Do not guess it.",
        expiresAt,
      };
    },
    take(confirmId, kind, taskId) {
      const p = pending.get(confirmId);
      if (!p || p.kind !== kind) throw new Error(`unknown confirmId for ${kind}; call without confirmId to get a fresh summary`);
      pending.delete(confirmId);
      if (p.expires <= clock()) throw new Error("confirmId expired (10 min); call again without confirmId");
      if (taskId && taskId !== p.taskId) throw new Error("confirmId belongs to a different task");
      return p;
    },
  };
}
