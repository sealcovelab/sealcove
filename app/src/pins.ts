import { getAddress, isAddressEqual } from "viem";
import { CHAIN_ID, ESCROW_ABI, USDG, ZERO_ADDRESS, addressUrl, formatUsdg, type Hex } from "@sealcove/core";
import { h } from "./dom.ts";
import { cfg, isDevRpc } from "./state.ts";
import { publicClient } from "./wallet.ts";
import { extLink, kv, modal, UserCancelled, errorMessage } from "./ui.ts";

/**
 * The server's config is untrusted. Before the first lock the user sees the escrow / USDG addresses the server
 * announces (cross-checked on chain), and pins them in this browser. Every later lock is checked against the pin,
 * never against whatever /api/config says at that moment.
 */
export interface Pins {
  chainId: number;
  escrow: Hex;
  usdg: Hex;
  /** The person-operated wallet that settles disputes. Every agreement snapshots it at lock. */
  arbiter: Hex;
  /** The SeaLCove server key that may attest CI results for auto-release tasks; null when not offered. */
  verifier: Hex | null;
  pinnedAt: number;
}

const KEY = "sealcove:pins:v2";

export function loadPins(): Pins | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<Pins>;
    if (typeof p.chainId !== "number" || typeof p.escrow !== "string" || typeof p.usdg !== "string" || typeof p.arbiter !== "string") return null;
    return {
      chainId: p.chainId,
      escrow: getAddress(p.escrow),
      usdg: getAddress(p.usdg),
      arbiter: getAddress(p.arbiter),
      verifier: typeof p.verifier === "string" ? getAddress(p.verifier) : null,
      pinnedAt: Number(p.pinnedAt) || 0,
    };
  } catch {
    return null;
  }
}

export function clearPins(): void {
  localStorage.removeItem(KEY);
}

/** Problems with the server config itself, independent of pins. Empty = consistent with core constants (or dev). */
export function configWarnings(): string[] {
  const c = cfg();
  if (isDevRpc()) return [];
  const out: string[] = [];
  if (c.chainId !== CHAIN_ID) out.push(`Server config says chain ${c.chainId}; SeaLCove runs on Robinhood Chain (${CHAIN_ID}).`);
  if (!isAddressEqual(c.usdg.address, USDG.address)) out.push(`Server config USDG ${c.usdg.address} is not mainnet USDG ${USDG.address}.`);
  if (c.usdg.name !== USDG.name || c.usdg.version !== USDG.version) out.push(`Server config USDG EIP-712 domain "${c.usdg.name}" v${c.usdg.version} differs from "${USDG.name}" v${USDG.version}.`);
  return out;
}

export function pinMismatch(p: Pins): string | null {
  const c = cfg();
  if (p.chainId !== c.chainId) return `chain ${c.chainId} (pinned ${p.chainId})`;
  if (!isAddressEqual(p.escrow, c.escrow)) return `escrow ${c.escrow} (pinned ${p.escrow})`;
  if (!isAddressEqual(p.usdg, c.usdg.address)) return `USDG ${c.usdg.address} (pinned ${p.usdg})`;
  if (!isAddressEqual(p.arbiter, c.arbiter)) return `arbiter ${c.arbiter} (pinned ${p.arbiter})`;
  if ((p.verifier === null) !== (c.verifier === null) || (p.verifier && c.verifier && !isAddressEqual(p.verifier, c.verifier)))
    return `verifier ${c.verifier ?? "none"} (pinned ${p.verifier ?? "none"})`;
  return null;
}

interface OnChainCheck {
  ok: boolean;
  lines: { ok: boolean; text: string }[];
}

async function checkOnChain(): Promise<OnChainCheck> {
  const c = cfg();
  const lines: { ok: boolean; text: string }[] = [];
  try {
    const client = publicClient();
    const [chainId, escrowUsdg, cap, code, escrowArbiter, escrowVerifier] = await Promise.all([
      client.getChainId(),
      client.readContract({ address: c.escrow, abi: ESCROW_ABI, functionName: "usdg" }),
      client.readContract({ address: c.escrow, abi: ESCROW_ABI, functionName: "cap" }),
      client.getCode({ address: c.escrow }),
      client.readContract({ address: c.escrow, abi: ESCROW_ABI, functionName: "arbiter" }),
      client.readContract({ address: c.escrow, abi: ESCROW_ABI, functionName: "verifier" }),
    ]);
    lines.push({ ok: chainId === c.chainId, text: `RPC reports chain ${chainId}` });
    lines.push({ ok: !!code && code !== "0x", text: "Escrow address holds contract code" });
    lines.push({ ok: isAddressEqual(escrowUsdg as Hex, c.usdg.address), text: `Escrow settles in ${getAddress(escrowUsdg as Hex)}` });
    lines.push({ ok: (cap as bigint) > 0n, text: `Escrow cap ${formatUsdg(cap as bigint)} USDG per agreement` });
    lines.push({ ok: isAddressEqual(escrowArbiter as Hex, c.arbiter), text: `Escrow's current arbiter is ${getAddress(escrowArbiter as Hex)}` });
    const ev = escrowVerifier as Hex;
    const evZero = isAddressEqual(ev, ZERO_ADDRESS);
    lines.push({
      ok: c.verifier ? isAddressEqual(ev, c.verifier) : true,
      text: c.verifier ? `Escrow's current verifier is ${getAddress(ev)}` : evZero ? "Escrow has no verifier: auto-release is not offered" : `Escrow has a verifier (${getAddress(ev)}) but the server does not offer auto-release`,
    });
  } catch (e) {
    lines.push({ ok: false, text: `Could not read the escrow on chain: ${errorMessage(e)}` });
  }
  return { ok: lines.every((l) => l.ok), lines };
}

/** Returns pins to use for a lock, asking the user to pin first if needed. Throws on mismatch. */
export async function ensurePins(): Promise<Pins> {
  const c = cfg();
  const warnings = configWarnings();
  if (warnings.length) throw new Error(`Refusing to lock: ${warnings.join(" ")}`);
  const existing = loadPins();
  if (existing) {
    const mm = pinMismatch(existing);
    if (mm) throw new Error(`Refusing to lock: the server now announces ${mm}. If you deliberately changed deployments, clear the pin from the wallet menu.`);
    return existing;
  }
  const status = h("ul.checklist", h("li.pending", h("span.spinner"), "Reading the escrow on chain…"));
  return new Promise<Pins>((resolve, reject) => {
    const m = modal({
      title: "Pin the escrow before your first lock",
      eyebrow: "Trust setup · once per browser",
      icon: "shield",
      wide: true,
      onDismiss: () => reject(new UserCancelled()),
      body: [
        h("p", "Locks are signed to these exact contracts and parties. SeaLCove will refuse to sign for any other address afterwards, even if the server's config changes."),
        h(
          "dl.kvs",
          kv("Chain", h("code", `eip155:${c.chainId}`)),
          kv("Escrow", h("span.hash", h("code", c.escrow), extLink(addressUrl(c.escrow, c.explorerUrl), "Escrow on explorer"))),
          kv("USDG", h("span.hash", h("code", c.usdg.address), extLink(addressUrl(c.usdg.address, c.explorerUrl), "USDG on explorer"))),
          kv("Token domain", h("code", `${c.usdg.name} · v${c.usdg.version}`)),
          kv("Arbiter", h("span.hash", h("code", c.arbiter), extLink(addressUrl(c.arbiter, c.explorerUrl), "Arbiter on explorer"))),
          kv("Verifier", c.verifier ? h("span.hash", h("code", c.verifier), extLink(addressUrl(c.verifier, c.explorerUrl), "Verifier on explorer")) : h("span.muted", "none — auto-release is not offered")),
        ),
        h(
          "p.note",
          h("b", "The arbiter is a person"),
          " operating this wallet. If a requester disputes a delivery, the arbiter reads the sealed evidence and splits the milestone between the two parties. ",
          h("b", "The verifier is a key held by the SeaLCove server"),
          ", used only for tasks that opt into auto-release: it can release a delivery once your CI confirms it. Neither can move funds anywhere but to the two parties of an agreement.",
        ),
        isDevRpc()
          ? h("p.note.note-warn", "Dev chain (local RPC): these are local test contracts, not mainnet USDG.")
          : h("p.note", "USDG matches the mainnet address built into this app."),
        status,
      ],
    });
    const pin = h<HTMLButtonElement>("button.btn.btn-primary", { type: "button", disabled: true }, "Pin & continue");
    const cancel = h("button.btn.btn-ghost", { type: "button", onclick: () => { m.close(); reject(new UserCancelled()); } }, "Cancel");
    m.actions.append(cancel, pin);
    void checkOnChain().then((r) => {
      status.replaceChildren(...r.lines.map((l) => h(`li.${l.ok ? "ok" : "bad"}`, l.ok ? "✓ " : "✗ ", l.text)));
      pin.disabled = false;
      if (!r.ok) {
        pin.className = "btn btn-danger";
        pin.textContent = "Pin anyway";
      }
    });
    pin.addEventListener("click", () => {
      const p: Pins = {
        chainId: c.chainId,
        escrow: getAddress(c.escrow),
        usdg: getAddress(c.usdg.address),
        arbiter: getAddress(c.arbiter),
        verifier: c.verifier ? getAddress(c.verifier) : null,
        pinnedAt: Math.floor(Date.now() / 1000),
      };
      localStorage.setItem(KEY, JSON.stringify(p));
      m.close();
      resolve(p);
    });
  });
}
