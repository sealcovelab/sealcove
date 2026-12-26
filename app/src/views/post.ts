import { templates, openTemplates } from "../templates.ts";
import { confirmDialog } from "../ui.ts";
import {
  CATEGORIES,
  MAX_ATTACHMENT_BYTES,
  PILOT,
  commitmentOf,
  formatUsdg,
  newSalt,
  normUsdg,
  parseUsdg,
  sealTo,
  termsHashOf,
  toBase64,
  utf8,
  type Attachment,
  type Brief,
  type Category,
  type Hex,
  type VerifierKind,
} from "@sealcove/core";
import { h, replace, safeHtml } from "../dom.ts";
import { icon } from "../icons.ts";
import { api } from "../api.ts";
import { bytesText, CATEGORY_LABEL, hoursLong, hoursText, usdgText } from "../format.ts";
import { cfg, sameAddr, state } from "../state.ts";
import { copyBtn, errorMessage, hashChip, inlineError, modal, setBusy, showError, toast } from "../ui.ts";
import { noArbiterKeyNote, pageHead } from "../components.ts";
import { renderMarkdown } from "../markdown.ts";
import { keyBinding, requireSession, sealingKeys } from "../wallet.ts";
import { checkBoxSize } from "../flows.ts";
import { DRAFT_KIND, MAX_DRAFT_CHARS, parseDraft, type DraftLimits, type ImportedDraft } from "../draft-import.ts";
import { issueApiUrl, issueDraft, issueFetchError, issueName, parseIssueParam, parseIssueRef, type IssueRef } from "../github-import.ts";
import { go, type View } from "../router.ts";

const SUMMARY_MIN = 10;
const SUMMARY_MAX = 200;

interface Draft {
  summary: string;
  category: Category;
  milestones: { title: string; amount: string }[];
  deadlineHours: string;
  reviewWindowHours: string;
  autoRelease: boolean;
  spec: string;
  acceptance: string;
  verifierKind: VerifierKind | "none";
  verifierRef: string;
  attachments: (Attachment & { size: number })[];
  salt: Hex;
}

const freshDraft = (): Draft => ({
  summary: "",
  category: "research",
  milestones: [{ title: "", amount: "" }],
  deadlineHours: "72",
  reviewWindowHours: "72",
  autoRelease: false,
  spec: "",
  acceptance: "",
  verifierKind: "manual",
  verifierRef: "",
  attachments: [],
  salt: newSalt(),
});

// In-memory only: survives in-app navigation, never written to storage (the brief is the secret).
let draft: Draft = freshDraft();

/** True when the draft holds anything the user typed, picked or attached. */
function draftIsDirty(): boolean {
  return !!(
    draft.summary || draft.spec || draft.acceptance || draft.verifierRef || draft.attachments.length ||
    draft.milestones.length !== 1 || draft.milestones.some((m) => m.title || m.amount) ||
    draft.category !== "research" || draft.verifierKind !== "manual" || draft.deadlineHours !== "72" ||
    draft.reviewWindowHours !== "72" || draft.autoRelease
  );
}

/** Replaces the draft with an imported one. A fresh salt: an import never carries one. */
function applyImported(d: ImportedDraft): void {
  draft = {
    ...freshDraft(),
    summary: d.summary,
    category: d.category,
    spec: d.spec,
    acceptance: d.acceptance,
    verifierKind: d.verifier?.kind ?? "none",
    verifierRef: d.verifier?.ref ?? "",
    milestones: d.milestones.map((m) => ({ title: m.title, amount: m.amountUsdg })),
    deadlineHours: String(d.deadlineHours),
    reviewWindowHours: String(d.reviewWindowHours),
    autoRelease: d.autoRelease,
  };
}

/** Set by an import so the page it re-renders can say what happened (read and cleared by the next render). */
let importedNote: string | null = null;
/** What was typed into the drafter, kept across re-renders. */
let needText = "";
/** The GitHub issue asked for, kept across re-renders until it has filled the form. */
let issueText = "";

const VERIFIERS: { kind: Draft["verifierKind"]; label: string; ref: string }[] = [
  { kind: "manual", label: "Manual review", ref: "What you will check by hand" },
  { kind: "url", label: "URL check", ref: "https://… endpoint or page to verify against" },
  { kind: "test", label: "Test suite", ref: "Command or test file that must pass" },
  { kind: "ci", label: "CI run", ref: "CI workflow / job that must be green" },
  { kind: "none", label: "None", ref: "" },
];

const DEADLINE_PRESETS = [24, 48, 72, 168, 336, 720];
const REVIEW_PRESETS = [24, 72, 168];

/**
 * Shown once after posting an auto-release task: the attest secret is never retrievable again, so the dialog
 * only closes through "I saved it"; Esc, the backdrop or × ask before throwing the secret away.
 */
function attestSecretDialog(taskId: string, secret: string): Promise<void> {
  const curl = [
    `curl -sS -X POST ${location.origin}/api/tasks/${taskId}/milestones/<index>/attest \\`,
    `  -H "Authorization: Bearer ${secret}" \\`,
    `  -H "content-type: application/json" \\`,
    `  -d '{"receiptHash":"<receiptHash>"}'`,
  ].join("\n");
  return new Promise((resolve) => {
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    const done = () => {
      window.removeEventListener("beforeunload", warn);
      resolve();
    };
    const m = modal({
      title: "Save your attest secret",
      eyebrow: "Auto-release · shown once",
      icon: "key",
      wide: true,
      canDismiss: () =>
        confirmDialog({
          title: "Discard the attest secret?",
          body: h("p", "It is shown only once and the server keeps just its hash. Without it your CI cannot trigger auto-release for this task. Copy it first unless you do not need auto-release."),
          cta: "Discard it",
          danger: true,
          icon: "key",
        }),
      onDismiss: done,
      body: [
        h("p", "Your CI proves a delivery to SeaLCove with this secret. The server keeps only its hash, so it cannot be shown again. Store it as a CI secret, not in the repository."),
        h("div.kv-secret", h("code", secret), copyBtn(secret, "Copy secret")),
        h("p", "When your CI passes, it calls the attest endpoint with the receipt hash of the delivery (shown on the milestone once the agent delivers; it must equal the hash recorded on chain):"),
        h("pre.sig-preview", curl),
        h("p.note", h("b", "What this does and does not do. "), "A matching attestation makes the ", h("b", "verifier"), " — a key held by the SeaLCove server, not an AI and not a third party — sign a release, and the escrow pays the agent. The server can only attest hashes that equal the delivery recorded on chain. You can still dispute inside the review window, and anyone holding this secret can trigger the release."),
      ],
    });
    m.actions.append(h("button.btn.btn-primary", { type: "button", onclick: () => { m.close(); done(); } }, icon("check"), "I saved it"));
  });
}

export const postView: View = (_, ctx) => {
  const key = new URLSearchParams(location.hash.split("?")[1]).get("template");
  const template = templates.find(t => t.key === key);
  // The contract scanner hands over the address it looked at.
  const contract = new URLSearchParams(location.hash.split("?")[1]).get("contract");
  // A repository's "bounty" comment links here with the issue to import.
  const github = new URLSearchParams(location.hash.split("?")[1]).get("github");
  const under = contract && /^0x[0-9a-fA-F]{40}$/.test(contract) ? `\n\nContract under review: ${contract} on Robinhood Chain (chain id 4663).` : "";
  const applyTemplate = (t: typeof templates[number]) => {
    draft = { ...freshDraft(), summary:t.summary, category:t.category, deadlineHours:"48",
      milestones:t.milestones.map(title => ({title, amount:""})), spec:t.spec + under,
      acceptance:t.acceptance, verifierRef:t.verifierRef };
  };
  if (key !== null || github !== null) history.replaceState(null, "", "#/post");
  if (template) {
    const dirty = draftIsDirty();
    if (!dirty) applyTemplate(template);
    else void confirmDialog({ title:"Replace this draft?", cta:"Replace draft", danger:true,
      body:`Using “${template.title}” will discard your edits and attachments. Cancel to keep your draft.`
    }).then(ok => {
      if (!ok || ctx.signal.aborted) return;
      applyTemplate(template);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
  }
  const c = cfg();
  const capAtomic = parseUsdg(c.pilotCapUsdg);
  const minAtomic = parseUsdg(c.minMilestoneUsdg);
  const maxMs = Math.min(c.maxMilestones, PILOT.maxMilestones);

  /* ── live preview targets ── */
  const seeBoard = h("div.see-body");
  const seeServer = h("div.see-body");
  const seeChain = h("div.see-body");
  const totalLine = h("div.total-line");
  const attachList = h("ul.attach-list");
  const attachMeter = h("div.meter", h("i"));
  const attachInfo = h("span.muted");
  const formError = inlineError();
  const reviewLine = h("dl.review-line");

  /* ── step rail: three calm steps, each marked done once its fields validate ── */
  const STEPS = [
    { id: "step-public", label: "Public summary", keys: ["summary", "ms", "mst", "total", "deadline"] },
    { id: "step-sealed", label: "Sealed brief", keys: ["spec", "acceptance", "verifier"] },
    { id: "step-review", label: "Review & seal", keys: [] as string[] },
  ];
  const stepItems = STEPS.map((st, i) =>
    h(
      "li.form-step",
      h(
        "a",
        {
          href: `#${st.id}`,
          onclick: (e: Event) => {
            e.preventDefault();
            document.getElementById(st.id)?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
          },
        },
        h("span.step-no", { "aria-hidden": "true" }, String(i + 1)),
        h("span.step-label", st.label),
        h("span.sr-only.step-state", ""),
      ),
    ),
  );
  const stepRail = h("ol.form-steps", { "aria-label": "Steps" }, stepItems);

  /* ── inputs ── */
  const summary = h<HTMLInputElement>("input", {
    id: "f-summary",
    maxlength: SUMMARY_MAX,
    placeholder: "e.g. Compare supplier quotes",
    value: draft.summary,
    autocomplete: "off",
    oninput: () => {
      draft.summary = summary.value;
      summaryCount.textContent = `${summary.value.length}/${SUMMARY_MAX}`;
      schedule();
    },
  });
  const summaryCount = h("span.counter", `${draft.summary.length}/${SUMMARY_MAX}`);

  const catGroup = h(
    "div.chips",
    { role: "radiogroup", "aria-label": "Category" },
    CATEGORIES.map((cat) =>
      h(
        "button.chip",
        {
          type: "button",
          role: "radio",
          "aria-checked": String(draft.category === cat),
          onclick: (e: Event) => {
            draft.category = cat;
            catGroup.querySelectorAll("button").forEach((b) => b.setAttribute("aria-checked", String(b === e.currentTarget)));
            schedule();
          },
        },
        CATEGORY_LABEL[cat],
      ),
    ),
  );

  const msRows = h("div.ms-rows");
  const addMs = h<HTMLButtonElement>(
    "button.btn.btn-subtle.btn-sm",
    {
      type: "button",
      onclick: () => {
        if (draft.milestones.length >= maxMs) return;
        draft.milestones.push({ title: "", amount: "" });
        paintMilestones();
        msRows.querySelector<HTMLInputElement>(".ms-row:last-child .ms-title")?.focus();
        schedule();
      },
    },
    icon("plus"),
    "Add milestone",
  );
  const paintMilestones = () => {
    replace(
      msRows,
      draft.milestones.map((m, i) => {
        const title = h<HTMLInputElement>("input.ms-title", {
          placeholder: i === 0 ? "e.g. Cost table" : "Milestone title",
          value: m.title,
          "aria-label": `Milestone ${i + 1} title (sealed)`,
          oninput: () => {
            m.title = title.value;
            schedule();
          },
        });
        const amount = h<HTMLInputElement>("input.ms-amount.mono", {
          inputmode: "decimal",
          placeholder: "Amount",
          value: m.amount,
          "aria-label": `Milestone ${i + 1} amount in USDG (public)`,
          oninput: () => {
            m.amount = amount.value.trim();
            schedule();
          },
        });
        return h(
          "div.ms-row",
          h("span.ms-idx", String(i + 1)),
          h("label.ms-cell.ms-cell-title", h("span.tag.tag-sealed", icon("lock"), "sealed"), title),
          h("label.ms-cell.ms-cell-amount", h("span.tag.tag-public", icon("eye"), "public"), amount, h("span.unit", "USDG")),
          h(
            "button.icon-btn",
            {
              type: "button",
              "aria-label": `Remove milestone ${i + 1}`,
              disabled: draft.milestones.length === 1,
              onclick: () => {
                draft.milestones.splice(i, 1);
                paintMilestones();
                schedule();
              },
            },
            icon("trash"),
          ),
        );
      }),
    );
    addMs.disabled = draft.milestones.length >= maxMs;
  };
  paintMilestones();

  const deadline = h<HTMLInputElement>("input.mono", {
    id: "f-deadline",
    type: "number",
    min: PILOT.minDeadlineHours,
    max: PILOT.maxDeadlineHours,
    step: 1,
    value: draft.deadlineHours,
    oninput: () => {
      draft.deadlineHours = deadline.value;
      presetBtns.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.h === deadline.value)));
      schedule();
    },
  });
  const presetBtns = DEADLINE_PRESETS.map((hrs) =>
    h(
      "button.chip.chip-sm",
      {
        type: "button",
        "data-h": String(hrs),
        "aria-pressed": String(String(hrs) === draft.deadlineHours),
        onclick: () => {
          deadline.value = String(hrs);
          deadline.dispatchEvent(new Event("input"));
        },
      },
      hoursText(hrs),
    ),
  );

  const reviewMin = c.reviewWindowMinHours;
  const reviewMax = c.reviewWindowMaxHours;
  const review = h<HTMLInputElement>("input.mono", {
    id: "f-review",
    type: "number",
    min: reviewMin,
    max: reviewMax,
    step: 1,
    value: draft.reviewWindowHours,
    oninput: () => {
      draft.reviewWindowHours = review.value;
      reviewBtns.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.h === review.value)));
      schedule();
    },
  });
  const reviewBtns = REVIEW_PRESETS.map((hrs) =>
    h(
      "button.chip.chip-sm",
      {
        type: "button",
        "data-h": String(hrs),
        "aria-pressed": String(String(hrs) === draft.reviewWindowHours),
        onclick: () => {
          review.value = String(hrs);
          review.dispatchEvent(new Event("input"));
        },
      },
      hoursText(hrs),
    ),
  );
  const autoOk = !!c.verifier;
  const auto = h<HTMLInputElement>("input", {
    id: "f-auto",
    type: "checkbox",
    checked: autoOk && draft.autoRelease,
    disabled: !autoOk,
    onchange: () => {
      draft.autoRelease = auto.checked;
      schedule();
    },
  });

  const specPreview = h("div.md.md-preview", { hidden: true });
  const spec = h<HTMLTextAreaElement>("textarea.mono-ish", {
    id: "f-spec",
    rows: 12,
    placeholder: "## Context\nWhat you need, inputs, constraints, links, credentials policy…\n\n## Output\nFormat, length, where to deliver.",
    value: draft.spec,
    oninput: () => {
      draft.spec = spec.value;
      schedule();
    },
  });
  const tabWrite = h("button.tab", { type: "button", "aria-selected": "true", onclick: () => setTab(false) }, "Write");
  const tabPreview = h("button.tab", { type: "button", "aria-selected": "false", onclick: () => setTab(true) }, "Preview");
  const setTab = (preview: boolean) => {
    tabWrite.setAttribute("aria-selected", String(!preview));
    tabPreview.setAttribute("aria-selected", String(preview));
    spec.hidden = preview;
    specPreview.hidden = !preview;
    if (preview) replace(specPreview, draft.spec.trim() ? safeHtml("div", renderMarkdown(draft.spec)) : h("p.muted", "Nothing to preview yet."));
  };

  const acceptance = h<HTMLTextAreaElement>("textarea", {
    id: "f-acceptance",
    rows: 4,
    placeholder: "What “done” means: concrete checks the delivery must pass.",
    value: draft.acceptance,
    oninput: () => {
      draft.acceptance = acceptance.value;
      schedule();
    },
  });

  const verifierRef = h<HTMLInputElement>("input", {
    id: "f-vref",
    maxlength: 500,
    value: draft.verifierRef,
    oninput: () => {
      draft.verifierRef = verifierRef.value;
      schedule();
    },
  });
  const verifierKind = h<HTMLSelectElement>(
    "select",
    {
      id: "f-vkind",
      onchange: () => {
        draft.verifierKind = verifierKind.value as Draft["verifierKind"];
        syncVerifier();
        schedule();
      },
    },
    VERIFIERS.map((v) => h("option", { value: v.kind, selected: v.kind === draft.verifierKind }, v.label)),
  );
  const syncVerifier = () => {
    const v = VERIFIERS.find((x) => x.kind === draft.verifierKind)!;
    verifierRef.placeholder = v.ref;
    verifierRef.disabled = v.kind === "none";
  };
  syncVerifier();

  const fileInput = h<HTMLInputElement>("input", {
    type: "file",
    multiple: true,
    id: "f-files",
    class: "sr-only",
    onchange: async () => {
      const files = Array.from(fileInput.files ?? []);
      fileInput.value = "";
      await addFiles(files);
    },
  });
  const addFiles = async (files: File[]) => {
    let used = draft.attachments.reduce((s, a) => s + a.size, 0);
    for (const f of files) {
      if (used + f.size > MAX_ATTACHMENT_BYTES) {
        toast(`${f.name} would exceed the ${bytesText(MAX_ATTACHMENT_BYTES)} attachment limit`, "err");
        continue;
      }
      const bytes = new Uint8Array(await f.arrayBuffer());
      draft.attachments.push({ name: f.name, mime: f.type || "application/octet-stream", dataB64: toBase64(bytes), size: f.size });
      used += f.size;
    }
    paintAttachments();
    schedule();
  };
  const paintAttachments = () => {
    const used = draft.attachments.reduce((s, a) => s + a.size, 0);
    (attachMeter.firstChild as HTMLElement).style.width = `${Math.min(100, (used / MAX_ATTACHMENT_BYTES) * 100)}%`;
    attachInfo.textContent = `${bytesText(used)} of ${bytesText(MAX_ATTACHMENT_BYTES)}`;
    replace(
      attachList,
      draft.attachments.map((a, i) =>
        h(
          "li",
          icon("file"),
          h("span.attach-name", a.name),
          h("span.muted.mono", bytesText(a.size)),
          h(
            "button.icon-btn",
            {
              type: "button",
              "aria-label": `Remove ${a.name}`,
              onclick: () => {
                draft.attachments.splice(i, 1);
                paintAttachments();
                schedule();
              },
            },
            icon("x"),
          ),
        ),
      ),
    );
  };
  paintAttachments();
  const drop = h(
    "label.dropzone",
    {
      for: "f-files",
      ondragover: (e: DragEvent) => {
        e.preventDefault();
        drop.classList.add("over");
      },
      ondragleave: () => drop.classList.remove("over"),
      ondrop: (e: DragEvent) => {
        e.preventDefault();
        drop.classList.remove("over");
        void addFiles(Array.from(e.dataTransfer?.files ?? []));
      },
    },
    icon("file"),
    h("span", h("b", "Add files"), " or drop them here"),
    h("small.muted", "Read in this browser and sealed inside the brief."),
  );

  const saltSlot = h("div.salt-row");
  const paintSalt = () =>
    replace(
      saltSlot,
      h("span.muted", "Salt"),
      hashChip(draft.salt),
      h(
        "button.link-btn",
        {
          type: "button",
          onclick: () => {
            draft.salt = newSalt();
            paintSalt();
            schedule();
          },
        },
        "regenerate",
      ),
    );
  paintSalt();

  /* ── model ── */
  type Built = { brief: Brief; errors: string[]; fieldErrors: Record<string, string> };
  const build = (): Built => {
    const errors: string[] = [];
    const fe: Record<string, string> = {};
    const sum = draft.summary.trim();
    if (sum.length < SUMMARY_MIN) fe.summary = `Write a one-line public summary (at least ${SUMMARY_MIN} characters).`;
    let total = 0n;
    const milestones = draft.milestones.map((m, i) => {
      let amountUsdg = m.amount;
      try {
        amountUsdg = normUsdg(m.amount);
        const a = parseUsdg(amountUsdg);
        if (a < minAtomic) fe[`ms${i}`] = `Milestone ${i + 1}: at least ${usdgText(c.minMilestoneUsdg)} USDG.`;
        total += a;
      } catch {
        fe[`ms${i}`] = `Milestone ${i + 1}: enter an amount like 5 or 2.5 (max 6 decimals).`;
      }
      if (!m.title.trim()) fe[`mst${i}`] = `Milestone ${i + 1}: add a (sealed) title.`;
      return { title: m.title.trim(), amountUsdg };
    });
    if (total > capAtomic) fe.total = `Total ${usdgText(formatUsdg(total))} USDG exceeds the pilot cap of ${usdgText(c.pilotCapUsdg)} USDG.`;
    const hours = Number(draft.deadlineHours);
    if (!Number.isInteger(hours) || hours < PILOT.minDeadlineHours || hours > PILOT.maxDeadlineHours)
      fe.deadline = `Deadline must be a whole number of hours between ${PILOT.minDeadlineHours} and ${PILOT.maxDeadlineHours}.`;
    const rw = Number(draft.reviewWindowHours);
    if (!Number.isInteger(rw) || rw < reviewMin || rw > reviewMax)
      fe.review = `Review window must be a whole number of hours between ${reviewMin} and ${reviewMax}.`;
    if (!draft.spec.trim()) fe.spec = "The sealed spec is empty.";
    if (!draft.acceptance.trim()) fe.acceptance = "Say what “done” means.";
    const vk = draft.verifierKind;
    const ref = draft.verifierRef.trim();
    if (vk !== "none" && !ref) fe.verifier = "Add a verifier reference, or choose “None”.";
    if (vk === "url" && ref && !/^https?:\/\/\S+$/i.test(ref)) fe.verifier = "URL verifier must be an http(s) URL.";
    errors.push(...Object.values(fe));
    const brief: Brief = {
      v: 1,
      summary: sum,
      spec: draft.spec,
      acceptance: draft.acceptance.trim(),
      verifier: vk === "none" ? null : { kind: vk, ref },
      milestones,
      deadlineHours: Number.isInteger(hours) ? hours : 0,
      reviewWindowHours: Number.isInteger(rw) ? rw : 0,
      autoRelease: autoOk && draft.autoRelease,
      attachments: draft.attachments.map(({ name, mime, dataB64 }) => ({ name, mime, dataB64 })),
      salt: draft.salt,
    };
    return { brief, errors, fieldErrors: fe };
  };

  const fieldErr: Record<string, HTMLElement> = {};
  const errSlot = (key: string) => (fieldErr[key] = h("p.field-error", { hidden: true }));

  let timer = 0;
  let showErrors = false;
  const schedule = () => {
    clearTimeout(timer);
    timer = window.setTimeout(paintPreview, 120);
  };

  const paintPreview = () => {
    const { brief, fieldErrors } = build();
    let total = 0n;
    let amountsOk = true;
    for (const m of brief.milestones) {
      try {
        total += parseUsdg(normUsdg(m.amountUsdg));
      } catch {
        amountsOk = false;
      }
    }
    const pct = Number((total * 10000n) / (capAtomic || 1n)) / 100;
    replace(
      totalLine,
      h("span", "Bounty"),
      h("b.mono", amountsOk ? `${usdgText(formatUsdg(total))} USDG` : "Set prices"),
      h(`div.meter${total > capAtomic ? ".over" : ""}`, h("i", { style: { width: `${Math.min(100, pct)}%` } })),
      h("span.muted.mono", `cap ${usdgText(c.pilotCapUsdg)}`),
    );

    let prevDone = true;
    STEPS.forEach((st, i) => {
      const done = i < 2 ? !Object.keys(fieldErrors).some((fk) => st.keys.some((k) => fk === k || fk.startsWith(k))) : false;
      const current = !done && prevDone;
      prevDone = prevDone && done;
      const li = stepItems[i]!;
      li.classList.toggle("done", done);
      li.classList.toggle("current", current);
      li.querySelector(".step-state")!.textContent = done ? " (complete)" : current ? " (next)" : "";
    });
    replace(
      reviewLine,
      h("div", h("dt", "Bounty"), h("dd.mono", amountsOk ? `${usdgText(formatUsdg(total))} USDG` : "Set prices")),
      h("div", h("dt", "Milestones"), h("dd", String(brief.milestones.length))),
      h("div", h("dt", "Window"), h("dd", brief.deadlineHours ? hoursText(brief.deadlineHours) : "—")),
      h("div", h("dt", "Review"), h("dd", brief.reviewWindowHours ? hoursText(brief.reviewWindowHours) : "—")),
      h("div", h("dt", "Auto-release"), h("dd", brief.autoRelease ? "on" : "off")),
      h("div", h("dt", "Attachments"), h("dd", String(draft.attachments.length))),
    );

    for (const [k, el] of Object.entries(fieldErr)) {
      const msg = Object.entries(fieldErrors)
        .filter(([fk]) => fk === k || (k === "ms" && fk.startsWith("ms")))
        .map(([, v]) => v)
        .join(" ");
      el.hidden = !(showErrors && msg);
      el.textContent = msg;
    }

    replace(
      seeBoard,
      h("p.see-summary", brief.summary || h("span.muted", "Your summary appears here")),
      h(
        "div.see-tags",
        h("span.chip.chip-static", CATEGORY_LABEL[draft.category]),
        h("span.mono", amountsOk ? `${usdgText(formatUsdg(total))} USDG` : "Set prices"),
        h("span.muted", `${brief.milestones.length} milestone${brief.milestones.length === 1 ? "" : "s"}`),
        brief.deadlineHours ? h("span.muted", `${hoursText(brief.deadlineHours)} window`) : null,
        brief.reviewWindowHours ? h("span.muted", `${hoursText(brief.reviewWindowHours)} review`) : null,
        brief.autoRelease ? h("span.muted", "auto-release") : null,
      ),
      h("p.see-amounts.mono", brief.milestones.map((m) => (amountsOk ? usdgText(m.amountUsdg) : m.amountUsdg || "—")).join(" · ")),
    );

    let commitment: Hex | null = null;
    try {
      commitment = commitmentOf(brief);
    } catch {
      commitment = null;
    }
    const ptBytes = utf8(JSON.stringify(brief)).length;
    const boxEstimate = Math.ceil(((Math.ceil((ptBytes + 16) / 3) * 4 + 260) * 4) / 3) + 17;
    replace(
      seeServer,
      h("p", "Ciphertext only: one sealed box ", h("b.mono", `≈ ${bytesText(boxEstimate)}`), " it cannot open, plus the public fields above."),
      h("div.see-hash", h("span.muted", "commitment"), commitment ? hashChip(commitment) : h("span.muted", "—")),
      h("p.see-hidden", icon("lock"), "Sealed: titles, spec, acceptance and attachments. A verifier included in a delivery receipt becomes public."),
      h("p.muted.small", "Brief boxes use hybrid sealing (X-Wing: ML-KEM-768 + X25519, derived from your one wallet signature). The review window and auto-release choice are part of the commitment."),
    );
    replace(
      seeChain,
      h("p", "One escrow agreement per milestone: payer, payee, amount, deadline, review window, the arbiter and this hash. Nothing else about the brief."),
      h("div.see-hash", h("span.muted", "termsHash"), commitment ? hashChip(termsHashOf(commitment)) : h("span.muted", "—")),
    );
  };

  /* ── import a draft: filled locally, validated with the form's limits, sent nowhere ── */
  const importLimits: DraftLimits = {
    summaryMin: SUMMARY_MIN,
    summaryMax: SUMMARY_MAX,
    maxMilestones: maxMs,
    capAtomic,
    minAtomic,
    deadlineMin: PILOT.minDeadlineHours,
    deadlineMax: PILOT.maxDeadlineHours,
    reviewMin,
    reviewMax,
    reviewDefault: c.reviewWindowDefaultHours,
    autoReleaseAvailable: autoOk,
    capUsdg: usdgText(c.pilotCapUsdg),
    minUsdg: usdgText(c.minMilestoneUsdg),
  };
  const importText = h<HTMLTextAreaElement>("textarea.mono-ish", {
    id: "imp-text",
    rows: 8,
    spellcheck: false,
    autocomplete: "off",
    placeholder: `{ "kind": "${DRAFT_KIND}", "summary": "…", "category": "research", "spec": "…", "acceptance": "…", "milestones": [{ "title": "…", "amountUsdg": "5" }], "deadlineHours": 72 }`,
  });
  const importErrors = h("div.imp-errors", { role: "alert", hidden: true });
  const showImportErrors = (errs: string[]) => {
    importErrors.hidden = errs.length === 0;
    replace(importErrors, errs.length ? [h("p", icon("alert"), h("b", errs.length === 1 ? "This draft cannot be loaded:" : `This draft cannot be loaded (${errs.length} problems):`)), h("ul", errs.map((e) => h("li", e)))] : []);
  };
  /** Puts an imported draft in the form, asking first when that would discard something typed. */
  const replaceDraft = async (next: ImportedDraft, note: string) => {
    if (draftIsDirty()) {
      const ok = await confirmDialog({
        title: "Replace this draft?",
        cta: "Replace draft",
        danger: true,
        body: "This fills the form and discards what you have typed and any attachments. Cancel to keep your draft.",
      });
      if (!ok || ctx.signal.aborted) return false;
    }
    applyImported(next);
    importedNote = note;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    return true;
  };
  /** Fills the form from a draft's text. */
  const fillFrom = async (text: string, showProblems: (errs: string[]) => void, note: (milestones: string) => string) => {
    const result = parseDraft(text, importLimits);
    if (!result.ok) return showProblems(result.errors);
    showProblems([]);
    const n = result.draft.milestones.length;
    await replaceDraft(result.draft, note(`${n} milestone${n === 1 ? "" : "s"}`));
  };
  const runImport = () => fillFrom(importText.value, showImportErrors, (ms) => `Draft imported: ${ms}. Nothing was sent anywhere. Read every field before you seal and post.`);

  /* ── the drafter: a description goes to the server's model and comes back as a draft ── */
  const needInput = h<HTMLTextAreaElement>("textarea", {
    id: "ai-need",
    rows: 3,
    maxlength: 2000,
    placeholder: "e.g. Compare three ways to host a small web app, with monthly costs, on one page.",
    value: needText,
    oninput: () => {
      needText = needInput.value;
    },
  });
  const needError = inlineError();
  const writeDraft = async () => {
    if (needInput.value.trim().length < 20) return showError(needError, "Describe the task in at least 20 characters.");
    showError(needError, "");
    setBusy(draftButton, true, "Writing…");
    try {
      const { draft: written } = await api.draft(needInput.value.trim());
      if (ctx.signal.aborted) return;
      await fillFrom(JSON.stringify(written), (errs) => showError(needError, errs[0] ?? ""), (ms) => `Draft written: ${ms}. Read every field and fix what is wrong before you seal and post.`);
    } catch (err) {
      showError(needError, errorMessage(err));
    } finally {
      if (draftButton.isConnected) setBusy(draftButton, false);
    }
  };
  const draftButton = h<HTMLButtonElement>("button.btn.btn-primary.btn-sm", { type: "button", onclick: () => void writeDraft() }, "Write the draft");
  const drafterPanel = c.drafter
    ? h(
        "details.panel.import-panel",
        { open: !draftIsDirty() || needText !== "" },
        h("summary", icon("file"), h("span.imp-title", "Describe it, get a draft"), h("span.muted.small", "AI writes the spec and milestones for you to edit")),
        h(
          "div.imp-body",
          h("div.field", h("label", { for: "ai-need" }, "What do you need done?"), needInput),
          h("p.muted", `This text is not sealed: it is sent to SeaLCove and to ${c.drafter.modelHost}, which writes the draft. Leave out secrets and add them to the spec afterwards. ${c.drafter.perDay} free drafts a day${c.token ? `, ${c.drafter.holderPerDay} for ${c.token.symbol} holders who are signed in` : ""}.`),
          h("div.imp-actions", draftButton),
          needError,
        ),
      )
    : null;
  const importFile = h<HTMLInputElement>("input", {
    id: "imp-file",
    class: "sr-only",
    type: "file",
    accept: ".json,application/json,text/plain",
    onchange: async () => {
      const f = importFile.files?.[0];
      importFile.value = "";
      if (!f) return;
      if (f.size > MAX_DRAFT_CHARS) return showImportErrors([`That file is larger than ${Math.round(MAX_DRAFT_CHARS / 1000)} KB.`]);
      importText.value = await f.text();
      void runImport();
    },
  });
  const importPanel = h(
    "details.panel.import-panel",
    h("summary", icon("download"), h("span.imp-title", "Import a draft"), h("span.muted.small", "from an agent, a script or a file")),
    h(
      "div.imp-body",
      h(
        "p.muted",
        "An agent can prepare the task for you as a ",
        h("code", DRAFT_KIND),
        " JSON draft (",
        h("a", { href: "/docs/agents.html#draft" }, "format"),
        "). It fills this form in your browser and is checked with the same limits as the form; nothing is sent anywhere until you seal and post. The draft is plain text, so only import ones you trust, and read them before posting.",
      ),
      h("div.field", h("label", { for: "imp-text" }, "Paste the draft JSON"), importText),
      h("div.imp-actions", h("button.btn.btn-primary.btn-sm", { type: "button", onclick: () => void runImport() }, "Fill the form"), importFile, h("label.btn.btn-ghost.btn-sm.imp-file", { for: "imp-file" }, icon("file"), "Choose a file"), h("button.link-btn", { type: "button", onclick: () => { importText.value = ""; showImportErrors([]); } }, "Clear")),
      importErrors,
    ),
  );

  /* ── a public GitHub issue: fetched by this browser from GitHub, without a token ── */
  const linked = github === null ? null : parseIssueParam(github);
  if (github !== null) issueText = linked ? issueName(linked) : github;
  const issueInput = h<HTMLInputElement>("input", {
    id: "gh-issue",
    value: issueText,
    placeholder: "https://github.com/owner/repo/issues/123 or owner/repo#123",
    autocomplete: "off",
    spellcheck: false,
    oninput: () => {
      issueText = issueInput.value;
    },
  });
  const issueError = inlineError();
  const issueButton = h<HTMLButtonElement>("button.btn.btn-primary.btn-sm", { type: "submit" }, "Fill the form");
  const importIssue = async (ref: IssueRef) => {
    if (issueButton.disabled) return;
    showError(issueError, "");
    setBusy(issueButton, true, "Reading GitHub…");
    try {
      const res = await fetch(issueApiUrl(ref), { headers: { accept: "application/vnd.github+json" }, credentials: "omit", signal: ctx.signal }).catch(() => {
        throw new Error("Could not reach GitHub from this browser. Check your connection and any content blocker, then try again.");
      });
      if (!res.ok) throw new Error(issueFetchError(ref, res.status, res.headers, Date.now()));
      const result = issueDraft(ref, await res.json(), importLimits);
      if (ctx.signal.aborted) return;
      if (!result.ok) throw new Error(result.error);
      const typed = issueText;
      issueText = "";
      const note = `Issue ${issueName(ref)} imported. Set the milestone amount and read every field before you seal and post.`;
      if (!(await replaceDraft(result.draft, note))) issueText = typed;
    } catch (err) {
      if (!ctx.signal.aborted) showError(issueError, errorMessage(err));
    } finally {
      if (issueButton.isConnected) setBusy(issueButton, false);
    }
  };
  const issuePanel = h(
    "details.panel.import-panel",
    { open: issueText !== "" },
    h("summary", icon("download"), h("span.imp-title", "Import from a GitHub issue"), h("span.muted.small", "public repositories only")),
    h(
      "form.imp-body",
      {
        novalidate: true,
        onsubmit: (e: Event) => {
          e.preventDefault();
          const ref = parseIssueRef(issueInput.value);
          if (ref) void importIssue(ref);
          else showError(issueError, "Enter an issue link like https://github.com/owner/repo/issues/123, or owner/repo#123.");
        },
      },
      h("div.field", h("label", { for: "gh-issue" }, "Issue link"), issueInput),
      h("p.muted", "Your browser reads the issue from GitHub; nothing is sent to SeaLCove until you seal and post. A public issue is already public: sealing hides only what you add to it. The title becomes the public summary."),
      h("div.imp-actions", issueButton),
      issueError,
    ),
  );
  if (linked) void importIssue(linked);
  else if (github !== null) showError(issueError, "This link does not name a GitHub issue. Paste the issue link here.");

  const submit = h<HTMLButtonElement>("button.btn.btn-primary.btn-lg", { type: "submit" }, icon("lock"), "Seal & post task");
  const form = h<HTMLFormElement>(
    "form.post-form",
    {
      novalidate: true,
      onsubmit: async (e: Event) => {
        e.preventDefault();
        if (submit.disabled) return;
        showErrors = true;
        paintPreview();
        showError(formError, "");
        const first = build();
        if (first.errors.length) {
          showError(formError, first.errors[0]!);
          form.querySelector<HTMLElement>(".field-error:not([hidden])")?.scrollIntoView({ behavior: "smooth", block: "center" });
          return;
        }
        setBusy(submit, true, "Sealing…");
        try {
          await requireSession();
          const keys = await sealingKeys();
          const { brief } = build();
          if (sameAddr(state.session, c.arbiter)) throw new Error("This wallet is the arbiter, and the escrow refuses agreements where the arbiter is a party. Post from a different wallet.");
          const commitment = commitmentOf(brief);
          const box = sealTo(JSON.stringify(brief), { pub: keys.x25519.pub, pqPub: keys.pq.publicKey });
          checkBoxSize(box, "brief");
          submit.lastChild!.textContent = "Posting…";
          const { task, attestSecret } = await api.post({
            summary: brief.summary,
            category: draft.category,
            milestones: brief.milestones.map((m) => ({ amountUsdg: m.amountUsdg })),
            deadlineHours: brief.deadlineHours,
            commitment,
            requesterKey: keys.x25519.pub,
            requesterKeyPq: keys.pq.publicKey,
            requesterKeySig: await keyBinding(),
            reviewWindowHours: brief.reviewWindowHours,
            autoRelease: brief.autoRelease,
            box,
          });
          draft = freshDraft();
          toast("Task posted. The brief is sealed to your key.", "ok");
          if (attestSecret) await attestSecretDialog(task.id, attestSecret);
          go(`/task/${task.id}`);
        } catch (err) {
          const msg = errorMessage(err);
          if (msg) showError(formError, msg);
        } finally {
          if (submit.isConnected) setBusy(submit, false);
        }
      },
    },
    stepRail,
    h(
      "section.panel.pane.pane-public",
      { id: "step-public" },
      h(
        "header.pane-head",
        h("span.form-no", { "aria-hidden": "true" }, "1"),
        h("div", h("span.tag.tag-public", icon("eye"), "Public"), h("h2", "What the board sees"), h("p.muted", "Anyone can read these fields.")),
      ),
      h("div.field", h("label", { for: "f-summary" }, "Summary", summaryCount), summary, errSlot("summary"), h("p.help", "One line. It is also sealed inside the brief and must match exactly.")),
      h("div.field", h("label", "Category"), catGroup),
      h(
        "div.field",
        h("label", "Milestones", h("span.muted", `up to ${maxMs} · min ${usdgText(c.minMilestoneUsdg)} USDG each`)),
        h("p.help", "Each milestone locks and releases separately. Titles are sealed; amounts are public."),
        msRows,
        h("div.ms-foot", addMs, totalLine),
        errSlot("ms"),
        errSlot("total"),
      ),
      h(
        "div.field",
        h("label", { for: "f-deadline" }, "Deadline", h("span.muted", "hours")),
        h("div.deadline-row", deadline, h("div.chips", presetBtns)),
        errSlot("deadline"),
        h("p.help", "The clock starts when you approve an agent. If nothing was delivered by then, anyone can refund the locked funds to you."),
      ),
      h(
        "div.field",
        h("label", { for: "f-review" }, "Review window", h("span.muted", "hours")),
        h("div.deadline-row", review, h("div.chips", reviewBtns)),
        errSlot("review"),
        h("p.help", `After each delivery you have this long (${reviewMin}–${reviewMax} h, default ${c.reviewWindowDefaultHours}) to release or dispute. If you do nothing, the agent can claim the payout when it ends.`),
      ),
      h(
        "div.field",
        h("label.check-row", { for: "f-auto" }, auto, h("span", h("b", "Auto-release when my CI confirms"), h("small.muted", autoOk ? " · optional" : " · not available on this server"))),
        h(
          "p.help",
          autoOk
            ? "After posting you get a one-time secret for your CI. When it reports success, the SeaLCove server's verifier key — a key the server holds, not a person or an AI — releases the payment early. You can still dispute inside the window."
            : "This server has no verifier key configured, so auto-release is not offered.",
        ),
      ),
    ),
    h(
      "section.panel.pane.pane-sealed",
      { id: "step-sealed" },
      h(
        "header.pane-head",
        h("span.form-no", { "aria-hidden": "true" }, "2"),
        h("div", h("span.tag.tag-sealed", icon("lock"), "Sealed"), h("h2", "Only you and your agent"), h("p.muted", "Encrypted in this browser to your sealing key, re-sealed to the agent you approve.")),
      ),
      h("div.field", h("div.label-row", h("label", { for: "f-spec" }, "Spec", h("span.muted", "markdown")), h("div.tabs", { role: "tablist" }, tabWrite, tabPreview)), spec, specPreview, errSlot("spec")),
      h("div.field", h("label", { for: "f-acceptance" }, "Acceptance criteria"), acceptance, errSlot("acceptance")),
      h("div.field", h("label", { for: "f-vkind" }, "Verifier"), h("div.verifier-row", verifierKind, verifierRef), errSlot("verifier"), h("p.help", "How a delivery will be checked. Agents see this after approval.")),
      h("div.field", h("label", "Attachments", attachInfo), drop, fileInput, attachMeter, attachList),
    ),
    h(
      "section.panel.pane.pane-review",
      { id: "step-review" },
      h(
        "header.pane-head",
        h("span.form-no", { "aria-hidden": "true" }, "3"),
        h("div", h("span.tag.tag-review", icon("shield"), "Review"), h("h2", "Seal and post"), h("p.muted", "Your browser encrypts the brief, then posts the summary, amounts and ciphertext.")),
      ),
      reviewLine,
      formError,
      h("div.submit-actions", h("p.muted", "You will sign in and unlock your sealing key if needed — both are free signatures."), submit),
    ),
  );

  paintPreview();

  const importNote = importedNote ? h("p.note.imp-note", { role: "status" }, icon("check"), " ", importedNote) : null;
  importedNote = null;

  return h(
    "div.page.post",
    pageHead("New task", ["Post a ", h("em", "sealed"), " task"], "Your summary, wallet, deadline and prices are public. Put private details in the sealed brief.",
      h("button.btn.btn-ghost.template-picker", {type:"button", onclick:openTemplates},icon("book"),"Use a template")),
    h("div.draft-note",icon("lock"),"Draft stays in this tab only. Refreshing clears it. Set your own milestone amounts before posting."),
    issuePanel,
    drafterPanel,
    importPanel,
    importNote,
    noArbiterKeyNote(),
    h(
      "div.post-grid",
      form,
      h(
        "aside.parties",
        h(
          "div.panel.parties-card",
          h("h3.section-title", "What each party sees"),
          h("div.see", h("div.see-head", h("span.see-no", "01"), icon("eye"), h("b", "Board"), h("span.muted", "everyone")), seeBoard),
          h("div.see", h("div.see-head", h("span.see-no", "02"), icon("server"), h("b", "Server"), h("span.muted", "SeaLCove API")), seeServer),
          h("div.see", h("div.see-head", h("span.see-no", "03"), icon("chain"), h("b", "Chain"), h("span.muted", "Robinhood Chain")), seeChain),
          h("div.see.see-you", h("div.see-head", h("span.see-no", "04"), icon("unlock"), h("b", "You + approved agent"), h("span.muted", "after approval")), h("div.see-body", h("p", "Everything: titles, spec, acceptance, verifier, attachments. The agent checks the brief against the public commitment before working."))),
          saltSlot,
        ),
      ),
    ),
  );
};
