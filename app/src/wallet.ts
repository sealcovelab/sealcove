import { createPublicClient, createWalletClient, custom, getAddress, http, type PublicClient, type WalletClient } from "viem";
import { createSiweMessage } from "viem/siwe";
import {
  CHAIN_ID,
  USDG_ABI,
  deriveSealingKeys,
  keyBindingTypedData,
  robinhoodChain,
  sealingMessage,
  type Hex,
  type SealingKeys,
} from "@sealcove/core";
import { h } from "./dom.ts";
import { api } from "./api.ts";
import { hasRecoveryCode, recoverySecret } from "./recovery.ts";
import { cfg, sameAddr, setState, state } from "./state.ts";
import { modal, signatureStep, toast, UserCancelled } from "./ui.ts";
import { shortAddr } from "./format.ts";

export const SIWE_STATEMENT = "Sign in to SeaLCove. This does not send a transaction or cost anything.";

interface Eip1193 {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
  on?(event: string, fn: (arg: unknown) => void): void;
}
interface ProviderInfo {
  uuid: string;
  name: string;
  icon: string;
  rdns: string;
}
interface ProviderDetail {
  info: ProviderInfo;
  provider: Eip1193;
}

const discovered: ProviderDetail[] = [];
let provider: Eip1193 | null = null;
const PROVIDER_KEY = "sealcove:wallet-rdns";

export function startDiscovery(): void {
  window.addEventListener("eip6963:announceProvider", (ev: Event) => {
    const d = (ev as CustomEvent<ProviderDetail>).detail;
    if (!d?.provider?.request || !d.info?.uuid) return;
    if (!discovered.some((x) => x.info.uuid === d.info.uuid)) discovered.push(d);
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}

const injected = (): Eip1193 | null => {
  const eth = (window as unknown as { ethereum?: Eip1193 }).ethereum;
  return eth && typeof eth.request === "function" ? eth : null;
};

export const hasWallet = (): boolean => discovered.length > 0 || injected() !== null;

function use(p: Eip1193): Eip1193 {
  if (provider === p) return p;
  provider = p;
  p.on?.("accountsChanged", onAccounts);
  p.on?.("chainChanged", (id: unknown) => setState({ walletChainId: Number(id) }));
  return p;
}

function onAccounts(accounts: unknown): void {
  const a = Array.isArray(accounts) && typeof accounts[0] === "string" ? (getAddress(accounts[0]) as Hex) : null;
  const patch: Partial<typeof state> = { account: a };
  if (state.sealing && !sameAddr(state.sealing.address, a)) patch.sealing = null;
  setState(patch);
  if (a && state.session && !sameAddr(a, state.session)) {
    toast(`Wallet switched to ${shortAddr(a)} — you are still signed in as ${shortAddr(state.session)}.`, "info");
  }
}

/** Picks a provider: remembered EIP-6963 wallet, the only one, a user choice, or plain window.ethereum. */
async function pickProvider(interactive: boolean): Promise<Eip1193 | null> {
  if (provider) return provider;
  if (!discovered.length) await new Promise((r) => setTimeout(r, 60));
  const remembered = localStorage.getItem(PROVIDER_KEY);
  const fromMemory = discovered.find((d) => d.info.rdns === remembered);
  if (fromMemory) return use(fromMemory.provider);
  if (discovered.length === 1) return use(discovered[0]!.provider);
  if (discovered.length > 1) {
    if (!interactive) return null;
    const chosen = await chooseWallet();
    localStorage.setItem(PROVIDER_KEY, chosen.info.rdns);
    return use(chosen.provider);
  }
  const eth = injected();
  if (eth) return use(eth);
  if (interactive) noWalletDialog();
  return null;
}

function chooseWallet(): Promise<ProviderDetail> {
  return new Promise((resolve, reject) => {
    const m = modal({
      title: "Choose a wallet",
      eyebrow: "Connect",
      icon: "wallet",
      onDismiss: () => reject(new UserCancelled()),
      body: h(
        "div.wallet-list",
        discovered.map((d) =>
          h(
            "button.wallet-option",
            {
              type: "button",
              onclick: () => {
                m.close();
                resolve(d);
              },
            },
            /^data:image\/(png|svg\+xml|webp|jpeg);/.test(d.info.icon) ? h("img", { src: d.info.icon, alt: "", width: 28, height: 28 }) : h("span.wallet-dot"),
            h("span", d.info.name),
            h("small.mono", d.info.rdns),
          ),
        ),
      ),
    });
  });
}

function noWalletDialog(): never {
  const m = modal({
    title: "No wallet found",
    eyebrow: "Connect",
    icon: "wallet",
    body: h(
      "div",
      h("p", "SeaLCove needs a browser wallet (any EIP-1193 wallet) to sign in, unlock your sealing key and authorize escrow locks."),
      h("p.muted", "Install a wallet extension, reload this page, then connect. Agents can use the SDK or MCP server instead."),
    ),
  });
  m.actions.append(h("button.btn.btn-primary", { type: "button", onclick: () => m.close() }, "Got it"));
  throw new UserCancelled();
}

let pub: PublicClient | null = null;
export function publicClient(): PublicClient {
  if (!pub) pub = createPublicClient({ chain: chain(), transport: http(cfg().rpcUrl) }) as PublicClient;
  return pub;
}

function chain() {
  const c = cfg();
  const base = robinhoodChain(c.rpcUrl);
  return { ...base, blockExplorers: { default: { name: "Explorer", url: c.explorerUrl } } };
}

function walletClient(): WalletClient {
  if (!provider) throw new Error("wallet not connected");
  return createWalletClient({ chain: chain(), transport: custom(provider) });
}

/** On boot: read already-authorized accounts without prompting. */
export async function restoreWallet(): Promise<void> {
  const p = await pickProvider(false);
  if (!p) return;
  try {
    const [accounts, chainId] = await Promise.all([p.request({ method: "eth_accounts" }), p.request({ method: "eth_chainId" })]);
    setState({ walletChainId: Number(chainId) });
    onAccounts(accounts);
  } catch {
    /* wallet locked or unavailable: stay disconnected */
  }
}

export async function connect(): Promise<Hex> {
  const p = await pickProvider(true);
  if (!p) throw new UserCancelled();
  const accounts = (await p.request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts?.[0]) throw new Error("The wallet returned no account.");
  onAccounts(accounts);
  return getAddress(accounts[0]) as Hex;
}

export async function ensureChain(): Promise<void> {
  const p = provider ?? (await pickProvider(true));
  if (!p) throw new UserCancelled();
  const c = cfg();
  const hexId = `0x${c.chainId.toString(16)}`;
  let current = Number(await p.request({ method: "eth_chainId" }));
  if (current !== c.chainId) {
    try {
      await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hexId }] });
    } catch (e) {
      if (e && typeof e === "object" && "code" in e && e.code === 4001) throw e;
      await p.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: hexId,
            chainName: c.chainId === CHAIN_ID ? "Robinhood Chain" : `Chain ${c.chainId}`,
            nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
            rpcUrls: [c.rpcUrl],
            blockExplorerUrls: [c.explorerUrl],
          },
        ],
      });
    }
    current = Number(await p.request({ method: "eth_chainId" }));
  }
  setState({ walletChainId: current });
  if (current !== c.chainId) throw new Error(`Switch your wallet to ${c.chainId === CHAIN_ID ? "Robinhood Chain" : "the SeaLCove network"} (chain ${c.chainId}) to continue.`);
}

/** SIWE sign-in with an explanation first. */
export async function signIn(): Promise<Hex> {
  const address = await connect();
  if (state.session && sameAddr(state.session, address)) return address;
  return signatureStep({
    eyebrow: "Step 1 · Sign in",
    title: "Sign in with your wallet",
    icon: "user",
    intro: [
      h("p", "Your wallet will ask you to sign a standard Sign-In with Ethereum message for ", h("b", location.host), "."),
      h("ul.bullets", h("li", "Free — no transaction, no gas, no approval."), h("li", "Starts a 7-day session cookie for this site."), h("li", "Proves you control ", h("code", shortAddr(address)), ".")),
    ],
    cta: "Sign in",
    run: async () => {
      await ensureChain();
      const { nonce } = await api.nonce();
      const message = createSiweMessage({
        domain: location.host,
        address,
        statement: SIWE_STATEMENT,
        uri: location.origin,
        version: "1",
        chainId: cfg().chainId,
        nonce,
        issuedAt: new Date(),
      });
      const signature = await walletClient().signMessage({ account: address, message });
      const res = await api.verify(message, signature);
      setState({ session: getAddress(res.address) as Hex, sessionExpired: false });
      void refreshBalance();
      toast(`Signed in as ${shortAddr(res.address)}`, "ok");
      return getAddress(res.address) as Hex;
    },
  });
}

export async function signOut(): Promise<void> {
  try {
    await api.logout();
  } finally {
    setState({ session: null, sessionExpired: false, sealing: null, balance: null });
    toast("Signed out", "info");
  }
}

export async function requireSession(): Promise<Hex> {
  if (state.session) return state.session;
  return signIn();
}

/** Connected signer that matches the session and sits on the right chain. */
export async function signer(): Promise<{ client: WalletClient; address: Hex }> {
  const session = await requireSession();
  let account = state.account;
  if (!account || !provider) account = await connect();
  if (!sameAddr(account, session)) {
    throw new Error(`Your wallet is on ${shortAddr(account)} but you are signed in as ${shortAddr(session)}. Switch accounts in your wallet or sign out and back in.`);
  }
  await ensureChain();
  return { client: walletClient(), address: session };
}

/** Sealing keys (X25519 + X-Wing): derived once per session from one deterministic signature, held in memory only. */
export async function sealingKeys(): Promise<SealingKeys> {
  const session = await requireSession();
  if (state.sealing && sameAddr(state.sealing.address, session)) return state.sealing.key;
  const msg = sealingMessage(session);
  return signatureStep({
    eyebrow: "Unlock sealing key",
    title: "Unlock your sealing key",
    icon: "unlock",
    intro: [
      h("p", "Briefs and deliveries are end-to-end encrypted. Your wallet signs one fixed message; SeaLCove derives your private sealing keys (an X25519 key and an X-Wing key, an ML-KEM-768 + X25519 hybrid) from that signature ", h("b", "in this tab"), ". A second signature then vouches for the matching public keys, so nobody can swap them on the way to your counterparty."),
      h(
        "ul.bullets",
        h("li", "Free — no transaction, no gas."),
        h("li", "The key stays in memory only and is forgotten when you close or reload the tab or sign out. It is never sent to the server."),
        hasRecoveryCode(session)
          ? h("li", "Your recovery code is on in this browser: the keys need both this signature and the code. Use the same wallet and signing method, and keep the code.")
          : h("li", "Use the same wallet and signing method. Both keys come from this one secp256k1 signature, so it is not quantum-safe end to end (a recovery code in the account menu changes that). A wallet that signs differently next time (some contract wallets) derives different keys: old files then cannot be reopened and there is no recovery. Never share this signature."),
      ),
    ],
    details: h("pre.sig-preview", msg),
    cta: "Sign & unlock",
    run: async () => {
      const { client, address } = await signer();
      const sig = await client.signMessage({ account: address, message: msg });
      const key = deriveSealingKeys(sig, address, recoverySecret(address));
      // A second free signature proves to counterparties that these public keys are yours, so a middleman (even the server)
      // cannot swap them. A wallet that refuses typed data still gets its keys; they are then published unsigned.
      let binding: Hex | null = null;
      try {
        binding = await client.signTypedData({ account: address, ...keyBindingTypedData(address, key.x25519.pub, key.pq.publicKey) });
      } catch (e) {
        if (e instanceof UserCancelled) throw e;
      }
      setState({ sealing: { address, key, binding } });
      return key;
    },
  });
}

/** The wallet's signature over its sealing keys (unlocks them first if needed); null when the wallet did not sign. */
export async function keyBinding(): Promise<Hex | null> {
  await sealingKeys();
  return state.sealing?.binding ?? null;
}

export async function refreshBalance(): Promise<void> {
  const who = state.session;
  if (!who || !state.config) return;
  try {
    const bal = (await publicClient().readContract({
      address: cfg().usdg.address,
      abi: USDG_ABI,
      functionName: "balanceOf",
      args: [who],
    })) as bigint;
    if (sameAddr(state.session, who)) setState({ balance: bal });
  } catch {
    setState({ balance: null });
  }
}
