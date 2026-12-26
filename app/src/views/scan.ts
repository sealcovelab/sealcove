import { addressUrl } from "@sealcove/core";
import { zeroAddress } from "viem";
import { api } from "../api.ts";
import { pageHead } from "../components.ts";
import { h, replace, type Child } from "../dom.ts";
import { icon } from "../icons.ts";
import { go, type View } from "../router.ts";
import type { ScanReport, ScanState } from "../scan-model.ts";
import { cfg } from "../state.ts";
import { errorMessage, hashChip, inlineError, showError, skelLines } from "../ui.ts";

const POLL_MS = 3000;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** `#/scan?address=0x…`: verified source, a few on-chain facts and the analyzer's findings. Public, no wallet. */
export const scanView: View = (_p, ctx) => {
  const address = new URLSearchParams(location.hash.split("?")[1]).get("address")?.trim() ?? "";
  const input = h<HTMLInputElement>("input", { id: "scan-address", type: "text", spellcheck: false, autocomplete: "off", placeholder: "0x… contract on Robinhood Chain", value: address });
  const err = inlineError();
  const result = h("div.page-body");
  const form = h(
    "form.panel.section.scan-form",
    {
      novalidate: true,
      onsubmit: (e: Event) => {
        e.preventDefault();
        const value = input.value.trim();
        if (!ADDRESS.test(value)) return showError(err, "Enter a contract address: 0x followed by 40 hex characters.");
        if (value === address) void scan(value);
        else go(`/scan?address=${value}`);
      },
    },
    h("div.field", h("label", { for: "scan-address" }, "Contract address"), input),
    h("button.btn.btn-primary", { type: "submit" }, icon("search"), "Scan"),
    err,
  );

  let run = 0;
  async function scan(value: string): Promise<void> {
    const mine = ++run;
    const stale = () => ctx.signal.aborted || mine !== run;
    showError(err, "");
    replace(result, waiting());
    try {
      let state: ScanState = await api.scan(value);
      while (state.status === "running") {
        await new Promise((r) => setTimeout(r, POLL_MS));
        if (stale()) return;
        state = await api.scanResult(value);
      }
      if (!stale()) replace(result, outcome(value, state));
    } catch (e) {
      if (stale()) return;
      replace(result);
      showError(err, errorMessage(e));
    }
  }
  if (ADDRESS.test(address)) void scan(address);

  return h(
    "div.page.scan",
    pageHead(
      "Trust · no wallet needed",
      ["Contract ", h("em", "scan")],
      "Paste a contract verified on Sourcify. You get what the chain says about it and what a static analyzer flags in its source. Automated checks, not an audit.",
    ),
    form,
    result,
  );
};

const waiting = (): HTMLElement => h("div.panel.section", h("p.muted", "Scanning. This usually takes under a minute; other scans may be ahead of you."), skelLines(5));

function outcome(address: string, state: ScanState): HTMLElement {
  if (state.status === "failed") return h("div.panel.section", h("p.warn-text", icon("alert"), ` ${state.error}`));
  if (state.status === "unverified") {
    return h(
      "div.panel.section",
      h("h3.section-title", state.implementation ? "The code behind this proxy is not verified" : "Not verified on Sourcify"),
      h("p", state.implementation ? `This is a proxy to ${state.implementation}, whose source is not public on Sourcify, so there is nothing to analyze.` : "There is no public source for this address on Sourcify, so there is nothing to analyze. That is worth knowing before you trust it."),
    );
  }
  return state.status === "done" ? report(address, state.report) : waiting();
}

function ownerText(r: ScanReport): Child {
  if (r.owner === null) return "No owner() function. Other access control may still exist.";
  if (r.owner === zeroAddress) return "Renounced: owner() is the zero address. Other roles may still exist.";
  return h("span", "owner() is ", hashChip(r.owner, { href: addressUrl(r.owner, cfg().explorerUrl) }));
}

function report(address: string, r: ScanReport): HTMLElement {
  const fact = (label: string, value: Child) => h("li", h("b", label), h("span", value));
  return h(
    "div.scan-report",
    h(
      "section.panel.section",
      h("h3.section-title", r.contract.split(":").pop()!),
      h("p", hashChip(r.address, { href: addressUrl(r.address, cfg().explorerUrl), full: true })),
      h(
        "ul.scan-facts",
        fact("Source", `Verified on Sourcify (${r.match} match), solc ${r.compiler}`),
        fact("Proxy", r.implementation ? h("span", "Yes. Whoever controls the proxy can change the code. Implementation ", hashChip(r.implementation, { href: addressUrl(r.implementation, cfg().explorerUrl) })) : "No proxy detected"),
        fact("Owner", ownerText(r)),
        fact("Check who can call", r.powers.length ? h("span.scan-powers", r.powers.map((p) => h("code", p))) : "Nothing with a name that stands out"),
      ),
    ),
    h(
      "section.panel.section",
      h("h3.section-title", "Analyzer findings"),
      r.counts
        ? h("p.muted", `Slither: ${r.counts.High} high, ${r.counts.Medium} medium, ${r.counts.Low} low, ${r.counts.Informational} informational (not listed).`)
        : h("p.warn-text", icon("alert"), ` No analyzer results: ${r.analyzerError}.`),
      h(
        "div.scan-findings",
        r.findings.map((f) =>
          h("details", h("summary", h(`span.pill.scan-${f.impact.toLowerCase()}`, f.impact), h("b", f.check), h("span.muted.small", `${f.confidence.toLowerCase()} confidence`)), h("pre", f.description)),
        ),
      ),
      h("p.muted.small", "A finding is a lead to check, not a proven bug: the analyzer raises false alarms, and it cannot see flaws in the logic or the economics. No finding does not mean the contract is safe."),
    ),
    h(
      "section.panel.section",
      h("h3.section-title", "Want a person or an agent to look?"),
      h("p.muted", "Post a sealed security review task with this contract filled in. You pay in USDG through escrow, only for work you accept."),
      h("a.btn.btn-primary", { href: `#/post?template=security&contract=${address}` }, icon("shield"), "Post a security review task"),
    ),
  );
}
