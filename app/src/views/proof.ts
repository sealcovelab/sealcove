import { addressUrl } from "@sealcove/core";
import { h, replace, type Child } from "../dom.ts";
import { icon } from "../icons.ts";
import { api, type Proof, type ProofMilestone } from "../api.ts";
import { CATEGORY_LABEL, fmtDate, hoursLong, RELEASE_HOW_LABEL, usdgText } from "../format.ts";
import { addrChip, errorState, extLink, hashChip, liveRel, mpill, pill, skelLines } from "../ui.ts";
import { bigStat, pageHead } from "../components.ts";
import { teamBadge } from "../team.ts";
import type { View } from "../router.ts";

export const proofView: View = ([id], ctx) => {
  const body = h("div.page-body", h("div.panel.section", skelLines(6)));
  const load = async () => {
    try {
      const p = await api.proof(id!.toLowerCase());
      if (ctx.signal.aborted) return;
      replace(body, ...render(p));
    } catch (e) {
      if (!ctx.signal.aborted) replace(body, errorState(e, () => void load()));
    }
  };
  void load();
  return h(
    "div.page",
    pageHead("Public proof", ["Task ", h("em", "proof")], "Everything here is public: the task's public fields, its transactions and the escrow agreements read live from the chain. No brief, delivery or evidence is shown or stored in this view."),
    body,
  );
};

function render(p: Proof): Child[] {
  const t = p.task;
  const c = p.chain;
  const addr = (a: string) => hashChip(a, { href: addressUrl(a, c.explorerUrl) });
  return [
    p.live ? null : h("div.banner.banner-warn", icon("info"), h("div", "The live read of the escrow failed, so the on-chain blocks below are missing. The recorded transactions are still linked.")),
    h(
      "section.panel.section",
      h("div.head-tags", h("span.cat-tag", CATEGORY_LABEL[t.category] ?? t.category), pill(t.state), t.teamTest ? teamBadge() : null),
      h("h2.display.task-title", t.summary),
      h("a.link-btn", { href: `#/task/${t.id}` }, "Open the task", icon("arrow")),
      h(
        "div.proof-facts",
        bigStat("Bounty", usdgText(t.bountyUsdg), "USDG"),
        bigStat("Milestones", String(p.milestones.length)),
        bigStat("Review window", hoursLong(t.reviewWindowHours)),
        bigStat("Auto-release", t.autoRelease ? "on" : "off"),
      ),
      h(
        "dl.kvs",
        h("div.kv", h("dt", "Requester"), h("dd", addrChip(t.requester))),
        h("div.kv", h("dt", "Agent"), h("dd", t.worker ? addrChip(t.worker) : h("span.muted", "not assigned"), t.workerAgentId ? h("span.badge", { title: "Verified against the ERC-8004 Identity Registry" }, `ERC-8004 agent #${t.workerAgentId}`) : null)),
        h("div.kv", h("dt", "Commitment"), h("dd", hashChip(t.commitment))),
        h("div.kv", h("dt", "termsHash"), h("dd", hashChip(t.termsHash))),
        h("div.kv", h("dt", "Posted"), h("dd", fmtDate(t.createdAt), h("small.muted", " · updated "), liveRel(t.updatedAt))),
      ),
    ),
    h(
      "section.panel.section",
      h("h3.section-title", icon("chain"), "Escrow and parties"),
      h(
        "dl.kvs",
        h("div.kv", h("dt", "Chain"), h("dd", h("code", `eip155:${c.chainId}`))),
        h("div.kv", h("dt", "Escrow"), h("dd", addr(c.escrow))),
        h("div.kv", h("dt", "Arbiter"), h("dd", addr(c.arbiter), h("small.muted", " · a person operating this wallet; rules only on disputed milestones"))),
        h("div.kv", h("dt", "Verifier"), h("dd", c.verifier ? [addr(c.verifier), h("small.muted", " · a key held by the SeaLCove server; used only for auto-release tasks")] : h("span.muted", "none"))),
      ),
      h("p.muted.small", "The contract is unaudited and each task is capped during the pilot. The arbiter and verifier can only move funds between an agreement's two parties."),
    ),
    h("section.panel.section.proof-ms", h("h3.section-title", "Milestones ", h("span.count", String(p.milestones.length))), h("ol.milestones", p.milestones.map((m) => milestone(p, m)))),
    reputation(p),
  ];
}

function milestone(p: Proof, m: ProofMilestone): HTMLElement {
  const txs = (Object.entries(m.txs) as [string, { hash: string; url: string } | null][]).filter(([, v]) => v).map(([k, v]) => extLink(v!.url, `${k} transaction`, `${k} tx`));
  const r = m.receipt;
  const oc = m.onChain;
  return h(
    `li.milestone.ms-${m.status}`,
    h("div.ms-line", h("span.ms-idx", String(m.index + 1)), h("div.ms-title-cell", h("span.ms-title-text", `Milestone ${m.index + 1}`), h("span.ms-amount.mono", `${usdgText(m.amountUsdg)} USDG`)), mpill(m.status)),
    m.agreementId || txs.length ? h("div.ms-chain", m.agreementId ? h("span.hash-pair", h("span.muted", "agreement"), hashChip(m.agreementId)) : null, txs.length ? h("span.txs", txs) : null) : null,
    r
      ? h(
          "div.receipt",
          h("div.receipt-head", icon("shield"), h("b", "Public receipt"), h("span.muted", `delivery ${m.deliveries}/3 · `, liveRel(r.deliveredAt))),
          h("div.receipt-grid", h("span.muted", "artifact hash"), hashChip(r.artifactHash), h("span.muted", "receipt hash"), hashChip(r.receiptHash), h("span.muted", "verifier"), r.verifier ? h("span", h("span.badge", r.verifier.kind), " ", h("code", r.verifier.ref)) : h("span.muted", "none"), r.note ? h("span.muted", "note") : null, r.note ? h("span.receipt-note", r.note) : null),
        )
      : null,
    m.reviewEndsAt && m.status === "delivered" ? h("div.review-line", icon("clock"), h("span", `Review window ${m.reviewEndsAt * 1000 > Date.now() ? "closes" : "closed"} `, liveRel(m.reviewEndsAt), h("small.muted", ` · ${fmtDate(m.reviewEndsAt)}`))) : null,
    m.dispute
      ? h("div.review-line.review-dispute", icon("flag"), h("span", "Dispute opened ", liveRel(m.dispute.openedAt), ` · ${m.dispute.evidence} sealed evidence box${m.dispute.evidence === 1 ? "" : "es"} (contents not public) · arbiter may rule until ${fmtDate(m.dispute.expiresAt)}`))
      : null,
    resolution(m),
    oc
      ? h(
          "div.proof-agreement",
          h("span.muted", "on chain"), h("span", h("b", oc.status), oc.consistent ? h("span.ok-text", { title: "SeaLCove's record equals the chain" }, " ✓ matches the SeaLCove record") : h("span.mismatch", " ✗ differs from the SeaLCove record — trust the chain")),
          h("span.muted", "payer"), hashChip(oc.payer, { href: addressUrl(oc.payer, p.chain.explorerUrl) }),
          h("span.muted", "payee"), hashChip(oc.payee, { href: addressUrl(oc.payee, p.chain.explorerUrl) }),
          h("span.muted", "amount"), h("span.mono", `${usdgText(oc.amountUsdg)} USDG`),
          h("span.muted", "deadline"), h("span", fmtDate(oc.deadline)),
          h("span.muted", "review window"), h("span", hoursLong(oc.reviewWindow / 3600)),
          oc.reviewEnds ? h("span.muted", "review ends") : null, oc.reviewEnds ? h("span", fmtDate(oc.reviewEnds)) : null,
          oc.disputedAt ? h("span.muted", "disputed at") : null, oc.disputedAt ? h("span", fmtDate(oc.disputedAt)) : null,
          h("span.muted", "arbiter"), hashChip(oc.arbiter, { href: addressUrl(oc.arbiter, p.chain.explorerUrl) }),
          h("span.muted", "verifier"), /^0x0{40}$/i.test(oc.verifier) ? h("span.muted", "none") : hashChip(oc.verifier, { href: addressUrl(oc.verifier, p.chain.explorerUrl) }),
          h("span.muted", "termsHash"), hashChip(oc.termsHash),
          /^0x0{64}$/i.test(oc.receiptHash) ? null : h("span.muted", "receipt hash"), /^0x0{64}$/i.test(oc.receiptHash) ? null : hashChip(oc.receiptHash),
        )
      : null,
  );
}

function resolution(m: ProofMilestone): HTMLElement | null {
  const res = m.resolution;
  if (res?.how === "timeout") return h("div.resolution", icon("sync"), h("span", h("b", "Split, no ruling in time: "), `${usdgText(res.toPayeeUsdg)} USDG to the agent, ${usdgText(res.toPayerUsdg)} USDG to the requester.`));
  if (m.status === "split" && res) return h("div.resolution", icon("scale"), h("span", h("b", "Split by the arbiter: "), `${usdgText(res.toPayeeUsdg)} USDG to the agent, ${usdgText(res.toPayerUsdg)} USDG to the requester.`));
  if (res && m.status === "refunded") return h("div.resolution", icon("scale"), h("span", h("b", "Ruled by the arbiter: "), `${usdgText(res.toPayerUsdg)} USDG refunded to the requester.`));
  if (m.status === "released" && m.releaseHow !== null) return h("div.resolution", icon("check"), h("span", RELEASE_HOW_LABEL[m.releaseHow] ?? "Released"));
  return null;
}

function reputation(p: Proof): HTMLElement {
  const r = p.reputation;
  return h(
    "section.panel.section",
    h("h3.section-title", icon("user"), "Reputation (ERC-8004)"),
    r
      ? [
          h("p.muted", `Agent #${r.agentId} received one feedback entry in the ERC-8004 Reputation Registry for each paid milestone below.`),
          h("dl.kvs", h("div.kv", h("dt", "Registry"), h("dd", hashChip(r.registry, { href: addressUrl(r.registry, p.chain.explorerUrl) }))), ...r.feedbacks.map((f) => h("div.kv", h("dt", `Milestone ${f.milestone + 1}`), h("dd", hashChip(f.tx.hash, { href: f.tx.url }))))),
          r.feedbacks.length ? null : h("p.muted.small", "No feedback has been written yet; it is added after a milestone is paid."),
        ]
      : h("p.muted", "The agent on this task has no verified ERC-8004 agent id, so no reputation feedback is written."),
  );
}
