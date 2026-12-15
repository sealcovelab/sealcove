import type { VoteResult, VoteStatus } from "@sealcove/core";
import { h, replace } from "../dom.ts";
import { api } from "../api.ts";
import { icon } from "../icons.ts";
import { state } from "../state.ts";
import { utcDate, utcTime } from "../format.ts";
import { actionBtn, emptyState, errorState, liveCountdown, skelLines, toast } from "../ui.ts";
import { pageHead, signInGate } from "../components.ts";
import { resultRows, tokenText, voteRight } from "../vote-model.ts";
import type { View } from "../router.ts";

/** The weekly, non-binding holder vote on the next task template or feature (`GET/POST /api/vote`). */
export const voteView: View = (_p, ctx) => {
  const token = state.config?.token;
  // Without a token the server has no vote: this page does not exist either.
  if (!token) {
    return h("div.page", emptyState({ icon: "search", title: "Nothing here", body: "That page does not exist.", action: h("a.btn.btn-primary", { href: "#/board" }, "Browse open work") }));
  }
  const symbol = token.symbol;
  const body = h("div.page-body", h("div.panel.section", skelLines(6)));
  let gen = 0;

  const load = async () => {
    const mine = ++gen;
    try {
      const status = await api.vote();
      if (ctx.signal.aborted || mine !== gen) return;
      replace(body, ...draw(status));
    } catch (e) {
      if (!ctx.signal.aborted && mine === gen) replace(body, errorState(e, () => void load()));
    }
  };

  const draw = (s: VoteStatus): HTMLElement[] => {
    const right = voteRight(s, !!state.session);
    const cast = async (choice: string) => {
      await api.castVote(choice);
      toast("Vote recorded. You can change it until the week closes.", "ok");
      await load();
    };
    const note =
      right === "signed-out"
        ? signInGate("Connect to vote", `Voting is for wallets holding at least ${tokenText(String(token.holderMin))} ${symbol}.`)
        : right === "not-holder"
          ? h("p.note.note-warn", `Your wallet holds less than ${tokenText(String(token.holderMin))} ${symbol} (or its balance cannot be read right now), so it cannot vote. Anyone can read the ballot and the results.`)
          : null;
    return [
      h(
        "section.panel.section.vote-week",
        h("h3.section-title", "This week"),
        h(
          "dl.kvs",
          h("div.kv", h("dt", "Closes"), h("dd", `${utcDate(s.week.end)} ${utcTime(s.week.end)} · `, liveCountdown(s.week.end, "closing…", " left"))),
          h("div.kv", h("dt", "Voters so far"), h("dd.mono", String(s.voters))),
          s.yourVote !== undefined ? h("div.kv", h("dt", "Your vote"), h("dd", s.yourVote ? (s.ballot.find((o) => o.id === s.yourVote)?.title ?? s.yourVote) : "Not voted yet")) : null,
        ),
        h(
          "p.muted.small",
          `Non-binding: the result guides what gets built next, nothing more. One vote per wallet, changeable until the week closes (Monday 00:00 UTC). Each voter weighs its ${symbol} balance read when the week closes; no weights or tallies are shown before then.`,
        ),
      ),
      note,
      h(
        "section.panel.section",
        h("h3.section-title", "Ballot"),
        h(
          "ul.vote-ballot",
          s.ballot.map((o) =>
            h(
              "li.vote-opt",
              { "aria-current": s.yourVote === o.id ? "true" : null },
              h("div.vote-opt-copy", h("h4", o.title, s.yourVote === o.id ? h("span.badge.badge-role", icon("check"), "Your vote") : null), h("p.muted", o.text)),
              actionBtn(s.yourVote === o.id ? "Voted" : s.yourVote ? "Switch to this" : "Vote", () => cast(o.id), {
                variant: s.yourVote === o.id ? "subtle" : "primary",
                size: "sm",
                pending: "Voting…",
                disabled: right !== "holder" || s.yourVote === o.id,
                title: right === "holder" ? undefined : `Voting needs ${tokenText(String(token.holderMin))} ${symbol}`,
              }),
            ),
          ),
        ),
      ),
      h("h2.group-title", "Past weeks ", h("span.count", String(s.results.length))),
      s.results.length
        ? h("div.vote-results", s.results.map(resultPanel))
        : h("div.panel.section", h("p.muted", "No week has closed with votes yet. The first result appears the first time anyone opens this page after a week ends.")),
    ].filter((el): el is HTMLElement => el !== null);
  };

  const resultPanel = (r: VoteResult): HTMLElement =>
    h(
      "section.panel.section.vote-result",
      h("h3.section-title", `Week of ${utcDate(r.week.start)}`),
      h("p.muted.small", `${r.voters} voter${r.voters === 1 ? "" : "s"} · ${tokenText(r.totalWeight)} ${symbol} total weight · closed ${utcDate(r.closedAt)} ${utcTime(r.closedAt)}`),
      h(
        "ul.vote-rows",
        resultRows(r).map((row) =>
          h(
            "li.vote-row",
            h("div.vote-row-head", h("span.vote-row-title", row.title, row.leading ? h("span.badge.badge-role", "Leading") : null), h("span.mono", `${row.percent}%`)),
            h("div.meter", { role: "img", "aria-label": `${row.percent}% of the weight` }, h("i", { style: { width: `${row.percent}%` } })),
            h("small.muted", `${tokenText(row.weight)} ${symbol} · ${row.voters} voter${row.voters === 1 ? "" : "s"}`),
          ),
        ),
      ),
    );

  void load();
  ctx.onState((changed) => {
    if (changed.includes("session")) void load();
  });
  return h(
    "div.page.vote",
    pageHead("Holders", ["Weekly ", h("em", "vote")], `A non-binding vote on what SeaLCove builds next: the task templates and features holders want first. Holder means a wallet with at least ${tokenText(String(token.holderMin))} ${symbol}.`),
    body,
  );
};
