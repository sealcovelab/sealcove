import { ESCROW_ABI, addressUrl, formatUsdg, fromBase64, normUsdg, openBoxAnyText, parseUsdg, type Hex } from "@sealcove/core";
import { toEvidenceView, type ArtifactView, type EvidenceView } from "../evidence.ts";
import { h, replace, safeHtml } from "../dom.ts";
import { icon } from "../icons.ts";
import { api, type ArbiterCase } from "../api.ts";
import { cfg, sameAddr, state } from "../state.ts";
import { fmtDate, shortAddr, usdgText } from "../format.ts";
import { actionBtn, addrChip, emptyState, errorMessage, errorState, hashChip, InputError, inlineError, liveCountdown, liveRel, pqBadge, signatureStep, skelLines, toast } from "../ui.ts";
import { arbiterKeysCard, keyFingerprints, pageHead } from "../components.ts";
import { compareArbiter, disputeFigures, keysRegistered } from "../arbiter-model.ts";
import { renderMarkdown } from "../markdown.ts";
import { publicClient, sealingKeys, signIn } from "../wallet.ts";
import { downloadBytes, registerArbiterKeys, resolveCase } from "../flows.ts";
import type { Ctx, View } from "../router.ts";

interface OpenedEvidence {
  side: string;
  box: string;
  evidence: EvidenceView | null;
  error: string | null;
}

/** Only boxes that opened and parsed are cached: a failing one is retried every time. */
const opened = new Map<string, OpenedEvidence>();

export const arbiterView: View = (_p, ctx) => {
  const nudge = h("div.arb-nudge");
  const consoleSlot = h("div.arb-console");
  const paintConsole = () => {
    const c = cfg();
    if (!state.session)
      return replace(
        consoleSlot,
        h(
          "div.panel.dash-signin",
          icon("scale"),
          h("p", h("b", "Are you the arbiter? "), "Sign in with the arbiter wallet to register your sealing keys and rule on disputed milestones. Everyone else can read this page without signing in."),
          actionBtn("Sign in", () => signIn(), { variant: "primary", icon: "wallet", pending: "Connecting…" }),
        ),
      );
    if (!sameAddr(state.session, c.arbiter))
      return replace(consoleSlot, h("p.panel.home-clear", icon("scale"), `The console is only shown to the arbiter wallet (${shortAddr(c.arbiter)}). You are signed in as ${shortAddr(state.session)}.`));
    replace(consoleSlot, keysPanel(ctx), casesPanel(ctx));
  };
  const head = pageHead("Trust · public", ["The ", h("em", "arbiter")], "Who settles a disputed milestone, what that person can and cannot do, and how to check it against the chain. The console for the arbiter's own wallet comes first when you are signed in with it, and is at the bottom otherwise.");
  const consoleSection = h("section.arb-console-wrap", { "aria-labelledby": "arb-console" }, h("h2.group-title", { id: "arb-console" }, "Arbiter console"), consoleSlot);
  const page = h("div.page.arbiter-page", head, nudge, whoPanel(ctx), h("div.arb-grid", powersPanel(), recordPanel(ctx)), verifyPanel(ctx));
  const paint = () => {
    replace(nudge, arbiterKeysCard());
    paintConsole();
    // the arbiter came to rule, not to read about the role: do not bury the cases under the public explanation
    if (sameAddr(state.session, cfg().arbiter)) head.after(consoleSection);
    else page.append(consoleSection);
  };
  ctx.onState((changed) => {
    if (changed.includes("session") || changed.includes("config")) paint();
  });
  paint();
  return page;
};

/* ───────────── public: who, powers, record, verify ───────────── */

function whoPanel(ctx: Ctx): HTMLElement {
  const slot = h("div.arb-who");
  const paint = () => {
    const c = cfg();
    const registered = keysRegistered(c);
    replace(
      slot,
      h("h2.section-title", icon("scale"), "Who the arbiter is"),
      h(
        "dl.kvs",
        h("div.kv", h("dt", "Wallet"), h("dd", hashChip(c.arbiter, { full: true, href: addressUrl(c.arbiter, c.explorerUrl) }), sameAddr(state.session, c.arbiter) ? h("span.you", "you") : null)),
        h("div.kv", h("dt", "What it is"), h("dd", h("b", "A person operating a wallet."), " No enclave, no TDX, no AI: the person reads the evidence the two parties choose to show and signs a ruling.")),
        h(
          "div.kv",
          h("dt", "Sealing keys"),
          h(
            "dd",
            registered
              ? [h("div", h("span.ok-text", icon("check"), "Registered — requesters can open disputes.")), h("div.arb-fp", keyFingerprints(c.arbiterKey, c.arbiterKeyPq))]
              : h("span.warn-text", icon("alert"), "Not registered — requesters cannot open disputes yet. Until the arbiter registers them, the only options are to release, or to let the review window end so the agent can claim."),
          ),
        ),
        h("div.kv", h("dt", "Can change?"), h("dd", "The escrow owner can name a different arbiter, but only for agreements locked afterwards: every agreement keeps the arbiter it was locked with.")),
      ),
    );
  };
  ctx.onState((changed) => changed.includes("config") && paint());
  paint();
  return h("section.panel.section", { "aria-label": "The arbiter" }, slot);
}

function powersPanel(): HTMLElement {
  const days = cfg().arbiterTimeoutDays;
  return h(
    "section.panel.section.arb-powers",
    h("h2.section-title", icon("shield"), "What the arbiter can and cannot do"),
    h(
      "div.arb-cols",
      h(
        "div",
        h("h3.arb-sub", "Can"),
        h(
          "ul.bullets",
          h("li", "Split one ", h("b", "disputed"), " milestone between its own two parties: all to the agent, all to the requester, or any amount in between."),
          h("li", "Read the evidence sealed to its keys — only what the parties put into the dispute. Briefs and deliveries stay sealed unless a party includes them."),
        ),
      ),
      h(
        "div",
        h("h3.arb-sub", "Cannot"),
        h(
          "ul.bullets",
          h("li", "Move any other funds: other milestones, other tasks, or anyone else's agreement."),
          h("li", "Change an agreement's parties or amount, or rule on a milestone nobody disputed."),
          h("li", `Hold a dispute hostage: if it has not ruled within ${days} days, anyone can expire the dispute and the amount is split 50/50 between the worker and the requester.`),
        ),
      ),
    ),
    h("a.dash-link", { href: "/docs/escrow.html#powers" }, "Review, dispute and refund rules", icon("arrow")),
  );
}

function recordPanel(ctx: Ctx): HTMLElement {
  const slot = h("div.arb-record", { "aria-busy": "true" }, skelLines(6));
  const load = async () => {
    try {
      const m = await api.metrics();
      if (ctx.signal.aborted) return;
      replace(
        slot,
        h(
          "dl.arb-figures",
          disputeFigures(m).map((f) => h("div", h("dt", f.label), h("dd.mono", f.value, f.unit ? h("small", ` ${f.unit}`) : null), f.note ? h("small.muted", f.note) : null)),
        ),
      );
      slot.removeAttribute("aria-busy");
    } catch (e) {
      if (!ctx.signal.aborted) replace(slot, h("p.muted", icon("alert"), ` The live record could not be loaded: ${errorMessage(e)} `), h("button.btn.btn-ghost.btn-sm", { type: "button", onclick: () => void load() }, icon("sync"), "Retry"));
    }
  };
  void load();
  return h(
    "section.panel.section.arb-live",
    h("h2.section-title", icon("chain"), "The record so far"),
    slot,
    h("p.muted.small", "Counts of every dispute this server has recorded, from ", h("a", { href: "/api/metrics" }, "/api/metrics"), ", cached for up to 30 seconds. Details of one task are on its ", h("a", { href: "#/finished" }, "proof page"), "."),
  );
}

function verifyPanel(ctx: Ctx): HTMLElement {
  const slot = h("div.arb-verify");
  const run = async () => {
    const c = cfg();
    replace(slot, h("p.muted", { "aria-busy": "true" }, h("span.spinner", { "aria-hidden": "true" }), " Reading the escrow on chain…"));
    let host = "the configured RPC";
    try {
      host = new URL(c.rpcUrl).host;
    } catch {
      /* keep the generic wording */
    }
    try {
      const onChain = (await publicClient().readContract({ address: c.escrow, abi: ESCROW_ABI, functionName: "arbiter" })) as Hex;
      if (ctx.signal.aborted) return;
      const check = compareArbiter(onChain, c.arbiter);
      replace(
        slot,
        h(
          "dl.kvs",
          h("div.kv", h("dt", "On chain"), h("dd", h("code", "arbiter()"), " on the escrow ", hashChip(c.escrow, { href: addressUrl(c.escrow, c.explorerUrl) }), " returns ", hashChip(onChain, { full: true, href: addressUrl(onChain, c.explorerUrl) }))),
          h("div.kv", h("dt", "This server"), h("dd", h("code", "/api/config"), " announces ", hashChip(c.arbiter, { full: true }))),
          h("div.kv", h("dt", "Result"), h("dd", check.state === "match" ? h("span.ok-text", icon("check"), check.text) : h("span.bad-text", icon("alert"), check.text))),
        ),
        h("p.muted.small", `Read through ${host}, the RPC this app is configured with. A result from the same site is not independent: `, h("a", { href: "/docs/verify.html" }, "the verify page"), " checks the same fields through a public RPC, and you can run ", h("code", "cast call"), " yourself."),
      );
    } catch (e) {
      if (!ctx.signal.aborted) replace(slot, h("p.warn-text", icon("alert"), ` The escrow could not be read through ${host}: ${errorMessage(e)} `), h("p.muted.small", "Nothing is assumed: try again, or use the verify page."));
    }
  };
  void run();
  return h(
    "section.panel.section",
    { "aria-labelledby": "arb-verify" },
    h("div.group-head", h("h2.section-title", { id: "arb-verify" }, icon("link"), "Verify on chain"), h("button.btn.btn-ghost.btn-sm", { type: "button", onclick: () => void run() }, icon("sync"), "Check again")),
    h("p.muted", "The escrow contract stores the arbiter it will accept for new agreements. This reads it directly and compares it with what the server tells you."),
    slot,
  );
}

/* ───────────── console: sealing keys ───────────── */

function keysPanel(_ctx: Ctx): HTMLElement {
  const c = cfg();
  const err = inlineError();
  const registered = keysRegistered(c);
  const mine = state.sealing && sameAddr(state.sealing.address, state.session) ? state.sealing.key : null;
  const matches = mine ? mine.x25519.pub.toLowerCase() === c.arbiterKey?.toLowerCase() && mine.pq.publicKey.toLowerCase() === c.arbiterKeyPq?.toLowerCase() : null;
  return h(
    "section.panel.section",
    h("h3.section-title", icon("key"), "Sealing keys"),
    h("p.muted", "Requesters and agents seal their dispute evidence to these public keys. Only this wallet can reopen it: your private keys are derived in this tab from one free wallet signature and never leave it."),
    h(
      "dl.kvs",
      h("div.kv", h("dt", "Status"), h("dd", registered ? h("span.ok-text", icon("check"), "Registered") : h("span.warn-text", icon("alert"), "Not registered — requesters cannot open disputes yet"))),
      c.arbiterKey ? h("div.kv", h("dt", "X25519"), h("dd", hashChip(c.arbiterKey))) : null,
      c.arbiterKeyPq ? h("div.kv", h("dt", "X-Wing"), h("dd", hashChip(c.arbiterKeyPq), h("span.badge.badge-pq", icon("shield"), "hybrid"))) : null,
      c.arbiterKey ? h("div.kv", h("dt", "Fingerprint"), h("dd", keyFingerprints(c.arbiterKey, c.arbiterKeyPq), h("small.muted", " publish this where requesters can compare it: they receive your keys from the server."))) : null,
      c.arbiterKey
        ? h(
            "div.kv",
            h("dt", "Signature"),
            h("dd", c.arbiterKeySig ? h("span.ok-text", icon("check"), "Signed by this wallet: requesters check it before sealing evidence to these keys") : h("span.warn-text", icon("alert"), "Not signed yet. Click Unlock keys to sign them, so requesters can verify them against this wallet instead of trusting the server.")),
          )
        : null,
      matches === false ? h("div.kv", h("dt", "Check"), h("dd", h("span.warn-text", icon("alert"), "The keys this wallet derives differ from the registered ones. Evidence sealed to the registered keys cannot be opened with this signature."))) : null,
      matches === true ? h("div.kv", h("dt", "Check"), h("dd", h("span.ok-text", icon("check"), "Derived keys match the registered ones"))) : null,
    ),
    h(
      "div.row-actions",
      actionBtn(
        registered && matches !== false ? "Unlock keys" : "Register sealing keys",
        async () => {
          const done = await registerArbiterKeys();
          toast(done === "registered" ? "Sealing keys registered" : "Keys unlocked", "ok");
        },
        { variant: "primary", size: "sm", icon: "key", pending: "Signing…", errorTarget: err },
      ),
    ),
    err,
  );
}

/* ───────────── cases ───────────── */

function casesPanel(ctx: Ctx): HTMLElement {
  const list = h("div.page-body", skelLines(4));
  const stamp = h("small.muted.last-updated");
  const load = async () => {
    try {
      const { cases } = await api.arbiterCases();
      if (ctx.signal.aborted) return;
      replace(stamp, "updated ", liveRel(Math.floor(Date.now() / 1000)));
      if (!cases.length) return replace(list, emptyState({ icon: "scale", title: "No open disputes", body: "Disputed milestones show up here with their sealed evidence." }));
      replace(list, ...cases.map((k) => safeCaseCard(k, load)));
    } catch (e) {
      if (!ctx.signal.aborted) replace(list, errorState(e, () => void load()));
    }
  };
  void load();
  return h(
    "div.page-body",
    h("div.group-head", h("h2.group-title", "Open disputes"), stamp, actionBtn("Refresh", load, { variant: "subtle", size: "sm", icon: "sync", pending: "Loading…" })),
    list,
  );
}

/** One malformed case must not take the list down with it. */
function safeCaseCard(k: ArbiterCase, reloadList: () => Promise<void>): HTMLElement {
  try {
    return caseCard(k, reloadList);
  } catch (e) {
    return h("section.panel.section.case", h("h3", k.summary || `Task ${k.taskId}`), h("p.warn-text", icon("alert"), `Could not display this case: ${errorMessage(e)}`), h("a", { href: `#/task/${k.taskId}` }, "Open the task"));
  }
}

function openEvidence(k: ArbiterCase, keysFor: ReturnType<typeof sealingKeys>): Promise<OpenedEvidence[]> {
  return keysFor.then((keys) =>
    k.evidence.map((e) => {
      const hit = opened.get(e.hash);
      if (hit) return hit;
      let o: OpenedEvidence;
      try {
        o = { side: e.side, box: e.box, evidence: toEvidenceView(JSON.parse(openBoxAnyText(e.box, keys)), k), error: null };
        opened.set(e.hash, o);
      } catch (x) {
        o = { side: e.side, box: e.box, evidence: null, error: errorMessage(x) };
      }
      return o;
    }),
  );
}

function caseCard(k: ArbiterCase, reloadList: () => Promise<void>): HTMLElement {
  const evidenceSlot = h("div.case-grid");
  const err = inlineError();
  const amount = BigInt(k.amountAtomic);
  const showEvidence = (items: OpenedEvidence[]) =>
    replace(evidenceSlot, items.length ? items.map(safeEvidenceCard) : h("p.muted", "No evidence boxes are on file for this case."));
  const cached = k.evidence.every((e) => opened.has(e.hash)) && k.evidence.length > 0;
  if (cached) showEvidence(k.evidence.map((e) => opened.get(e.hash)!));
  else replace(evidenceSlot, h("div.evidence", h("p.muted", `${k.evidence.length} sealed evidence box${k.evidence.length === 1 ? "" : "es"}. Open them locally with your sealing keys.`), actionBtn("Open evidence", async () => showEvidence(await openEvidence(k, sealingKeys())), { variant: "primary", size: "sm", icon: "unlock", pending: "Decrypting…", errorTarget: err })));

  // ruling state: one source of truth, in atomic USDG
  let toPayee = amount / 2n;
  // Nothing is pre-selected: the arbiter must pick a split on purpose before the ruling can be signed.
  let chosen = false;
  const choose = () => {
    chosen = true;
    rule.disabled = false;
    rule.title = "";
  };
  const bp = () => (amount === 0n ? 0 : Number((toPayee * 10000n) / amount));
  const slider = h<HTMLInputElement>("input", { type: "range", min: 0, max: 10000, step: 1, value: String(bp()), "aria-label": "Share paid to the agent" });
  const exact = h<HTMLInputElement>("input.mono", { inputmode: "decimal", value: usdgText(formatUsdg(toPayee)), "aria-label": "USDG paid to the agent" });
  const toAgent = h("dd");
  const toRequester = h("dd");
  const pct = h("small.muted");
  const paintAmounts = () => {
    replace(toAgent, usdgText(formatUsdg(toPayee)), h("small", "USDG"));
    replace(toRequester, usdgText(formatUsdg(amount - toPayee)), h("small", "USDG"));
    pct.textContent = `${(bp() / 100).toFixed(2)}% to the agent`;
  };
  slider.addEventListener("input", () => {
    toPayee = (amount * BigInt(slider.value)) / 10000n;
    choose();
    exact.value = usdgText(formatUsdg(toPayee));
    exact.removeAttribute("aria-invalid");
    paintAmounts();
  });
  exact.addEventListener("input", () => {
    try {
      const v = parseUsdg(normUsdg(exact.value.trim()));
      if (v > amount) throw new Error("above the milestone amount");
      toPayee = v;
      choose();
      slider.value = String(bp());
      exact.removeAttribute("aria-invalid");
      paintAmounts();
    } catch {
      exact.setAttribute("aria-invalid", "true");
    }
  });
  const preset = (label: string, value: bigint) =>
    h("button.btn.btn-subtle.btn-sm", { type: "button", onclick: () => { toPayee = value; choose(); slider.value = String(bp()); exact.value = usdgText(formatUsdg(toPayee)); exact.removeAttribute("aria-invalid"); paintAmounts(); } }, label);
  paintAmounts();

  const rule = actionBtn(
    "Sign ruling",
    async () => {
      if (!chosen) throw new InputError("Choose how to split the milestone first: a preset, the slider or an exact amount.");
      if (exact.getAttribute("aria-invalid")) throw new InputError("Fix the exact amount first.");
      const payerShare = amount - toPayee;
      await signatureStep({
        eyebrow: `Case ${k.taskId} · milestone ${k.milestone + 1}`,
        title: toPayee === amount ? "Rule fully for the agent" : toPayee === 0n ? "Rule fully for the requester" : "Rule a split",
        icon: "scale",
        intro: h("p", "You sign an EIP-712 Resolve. The relayer submits it and the escrow pays both parties at once. The signature expires after one hour. This is final."),
        details: h(
          "dl.kvs",
          h("div.kv", h("dt", "Agent"), h("dd", hashChip(k.worker, { full: true }), h("b.mono", ` ${usdgText(formatUsdg(toPayee))} USDG`))),
          h("div.kv", h("dt", "Requester"), h("dd", hashChip(k.requester, { full: true }), h("b.mono", ` ${usdgText(formatUsdg(payerShare))} USDG`))),
          h("div.kv", h("dt", "Agreement"), h("dd", hashChip(k.agreementId))),
          h("div.kv", h("dt", "Signs"), h("dd", h("code", "Resolve(bytes32 id, uint256 toPayee, uint256 validBefore)"), h("small.muted", ` · toPayee ${toPayee.toString()}`))),
        ),
        cta: "Sign & resolve",
        pending: "Resolving…",
        run: async () => {
          await resolveCase(k.taskId, k.milestone, k.agreementId as Hex, toPayee);
        },
      });
      toast("Ruling submitted", "ok");
      await reloadList();
    },
    { variant: "primary", icon: "scale", pending: "Preparing…", errorTarget: err, disabled: true, title: "Choose a split first" },
  );

  return h(
    "section.panel.section.case",
    h(
      "div.case-head",
      h("h3", k.summary),
      h("a.btn.btn-ghost.btn-sm", { href: `#/proof/${k.taskId}` }, icon("shield"), "Proof"),
      h("span.mono", `${usdgText(k.amountUsdg)} USDG`),
    ),
    h(
      "dl.kvs.kvs-tight",
      h("div.kv", h("dt", "Task"), h("dd", h("a", { href: `#/task/${k.taskId}` }, h("code", k.taskId)), ` · milestone ${k.milestone + 1}`)),
      h("div.kv", h("dt", "Parties"), h("dd", "requester ", addrChip(k.requester), " · agent ", addrChip(k.worker))),
      h("div.kv", h("dt", "Opened"), h("dd", liveRel(k.openedAt), h("small.muted", ` · expires ${fmtDate(k.expiresAt)} (`), liveCountdown(k.expiresAt, "timeout reached"), h("small.muted", ") — after that anyone can split it 50/50, unless you rule first"))),
    ),
    evidenceSlot,
    h(
      "div.ruling",
      h("h4.brief-label", "Ruling"),
      slider,
      h("div.ruling-quick", preset("All to requester", 0n), preset("50 / 50", amount / 2n), preset("All to agent", amount), h("label.ms-cell", h("span.muted", "agent gets exactly "), exact, h("span.muted", " USDG"))),
      h("dl.split-amounts", h("div", h("dt", "To the agent"), toAgent), h("div", h("dt", "Back to the requester"), toRequester)),
      pct,
      h("div.form-actions", h("span.muted.small", "The arbiter can only split this milestone between its two parties."), rule),
    ),
    err,
  );
}

function safeEvidenceCard(o: OpenedEvidence): HTMLElement {
  try {
    return evidenceCard(o);
  } catch (e) {
    return h("div.evidence", h("h4", o.side === "requester" ? "Requester" : "Agent"), h("p.warn-text", icon("alert"), `Could not display this evidence: ${errorMessage(e)}`));
  }
}

function evidenceCard(o: OpenedEvidence): HTMLElement {
  const label = o.side === "requester" ? "Requester" : "Agent";
  if (!o.evidence) return h("div.evidence", h("h4", label), h("p.warn-text", icon("alert"), `Could not open this evidence: ${o.error}`));
  const ev = o.evidence;
  const common = [
    ev.problems.length ? h("div.note.note-warn", h("b", "Check this box: "), ev.problems.join(" ")) : null,
    ev.brief
      ? [
          h("div", h("b", "Task as briefed: "), ev.brief.summary || h("span.muted", "(no summary)")),
          ev.briefMatchesTerms === true
            ? h("p.ok-text.small", icon("check"), "This brief hashes to the task's on-chain terms.")
            : ev.briefMatchesTerms === false
              ? h("p.warn-text.small", icon("alert"), "This brief does not hash to the task's on-chain terms: it may not be the brief both sides agreed to.")
              : null,
          h("details", h("summary.link-btn", "Spec and acceptance criteria"), safeHtml("div.md", renderMarkdown(`${ev.brief.spec}\n\n**Acceptance**\n\n${ev.brief.acceptance}`))),
        ]
      : null,
  ];
  if (ev.role === "requester") {
    return h(
      "div.evidence",
      h("h4", `${label} · reason`, pqBadge(o.box)),
      ev.reason ? h("blockquote", ev.reason) : h("p.muted", "No written reason."),
      ...common,
      h("h4", "Delivery the requester is disputing"),
      ev.delivery ? deliveryBody(ev.delivery) : h("p.muted", "No delivery copy in this box."),
    );
  }
  return h("div.evidence", h("h4", `${label} · response`, pqBadge(o.box)), ev.notes ? h("blockquote", ev.notes) : h("p.muted", "No written response."), ...common, artifactList(ev.artifacts));
}

function deliveryBody(d: { notes: string; artifacts: ArtifactView[] }): HTMLElement {
  return h("div", d.notes.trim() ? safeHtml("div.md", renderMarkdown(d.notes)) : h("p.muted", "No notes."), artifactList(d.artifacts));
}

function artifactList(list: ArtifactView[]): HTMLElement | null {
  if (!list.length) return null;
  return h(
    "ul.attach-list",
    list.map((a) => {
      const safeUrl = a.url && /^https?:\/\//i.test(a.url) ? a.url : null;
      return h(
        "li",
        icon(a.url ? "link" : "file"),
        h("span.attach-name", a.url ?? a.name),
        a.url !== null
          ? h("span.muted.small", { title: "Only the link is recorded; its content is never fetched, so it is not verified" }, "link · content not verified")
          : a.hashOk === null
            ? h("span.muted.small", "no content")
            : h(a.hashOk ? "span.ok-text.small" : "span.bad-text.small", a.hashOk ? "✓ sha256" : "✗ sha256"),
        a.dataB64 !== null
          ? h("button.btn.btn-subtle.btn-sm", { type: "button", onclick: () => { try { downloadBytes(a.name, fromBase64(a.dataB64!)); } catch { toast("This attachment is not valid base64.", "err"); } } }, icon("download"), "Download")
          : safeUrl
            ? h("a.btn.btn-subtle.btn-sm", { href: safeUrl, target: "_blank", rel: "noopener noreferrer nofollow" }, icon("external"), "Open")
            : null,
      );
    }),
  );
}
