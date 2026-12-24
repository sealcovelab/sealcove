/**
 * Mainnet smoke test with real USDG: one task, one 0.5 USDG milestone, from post to payout.
 * Requester needs >= 0.5 USDG and no ETH (the server relays and pays gas); the worker needs nothing.
 *
 * Targets escrow v2.1 (EIP-712 domain version "2.1"; the SDK signs validBefore and receipt-bound release/dispute); it cannot
 * talk to the v2 contract. The escrow and the arbiter are PINS you must give: the script never takes them from the server it is testing.
 *
 *   SMOKE_ESCROW=0x… SMOKE_ARBITER=0x… bun scripts/ops/smoke-mainnet.ts          # post → lock → deliver → release
 *   SMOKE_CLAIM=1 SMOKE_ESCROW=0x… SMOKE_ARBITER=0x… bun scripts/ops/smoke-mainnet.ts   # … → wait out the 1 h review window → claim
 *
 * Environment: SMOKE_BASE (default http://127.0.0.1:8793; against production use https://sealcove.xyz, because sign-in is only
 *   accepted for the public host), SMOKE_ESCROW, SMOKE_ARBITER (required),
 *   SMOKE_VERIFIER (optional pin of the server's verifier key, only echoed against /api/config), SMOKE_CLAIM=1.
 * Keys: ~/.sealcove/smoke-requester.key, ~/.sealcove/smoke-worker.key (the paid 0.5 USDG lands on the worker).
 * Both wallets must differ from the arbiter wallet (the escrow refuses an arbiter that is a party).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, getAddress, http, isAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CHAIN_ID, ESCROW_ABI, USDG_ABI, formatUsdg, robinhoodChain, type Hex } from "@sealcove/core";
import { SealCoveClient } from "@sealcove/sdk";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:8793";
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const RPC = "https://rpc.mainnet.chain.robinhood.com";
const AMOUNT = "0.5";
const CLAIM = process.env.SMOKE_CLAIM === "1";

const pin = (name: string): `0x${string}` => {
  const v = process.env[name]?.trim();
  if (!v || !isAddress(v, { strict: false })) {
    console.error(`${name} is required: the 0x address of the v2.1 escrow / the arbiter wallet (pins are never taken from the server under test)`);
    process.exit(2);
  }
  return getAddress(v);
};
const ESCROW = pin("SMOKE_ESCROW");
const ARBITER = pin("SMOKE_ARBITER");
const VERIFIER = process.env.SMOKE_VERIFIER ? pin("SMOKE_VERIFIER") : null;

const key = (n: string) => readFileSync(join(homedir(), ".sealcove", `smoke-${n}.key`), "utf8").trim() as Hex;
const expect = { escrow: ESCROW, usdg: USDG, chainId: CHAIN_ID, arbiter: ARBITER, verifier: VERIFIER } as const;
const mk = (n: string) =>
  new SealCoveClient({ baseUrl: BASE, account: privateKeyToAccount(key(n)), rpcUrl: RPC, expect, maxLockUsdg: AMOUNT });
const step = (s: string) => console.log(`\n▸ ${s}`);
function must(c: unknown, what: string): asserts c {
  if (!c) throw new Error(`FAIL: ${what}`);
  console.log(`  ok  ${what}`);
}

const pub = createPublicClient({ chain: robinhoodChain(RPC), transport: http(RPC) });
const bal = (a: `0x${string}`) => pub.readContract({ address: USDG, abi: USDG_ABI, functionName: "balanceOf", args: [a] });

const requester = mk("requester");
const worker = mk("worker");
must(requester.address !== ARBITER && worker.address !== ARBITER, "smoke wallets are not the arbiter");

step("preflight");
const cfg = await requester.config();
must(cfg.chainId === 4663 && cfg.escrow.toLowerCase() === ESCROW.toLowerCase(), "server config matches the pinned mainnet escrow");
must(cfg.arbiter.toLowerCase() === ARBITER.toLowerCase(), "server config names the pinned arbiter");
if (VERIFIER) must(cfg.verifier?.toLowerCase() === VERIFIER.toLowerCase(), "server config names the pinned verifier");
must((await pub.readContract({ address: ESCROW, abi: ESCROW_ABI, functionName: "arbiter" })).toLowerCase() === ARBITER.toLowerCase(), "the escrow contract's arbiter is the pinned arbiter");
const owner = await pub.readContract({ address: ESCROW, abi: ESCROW_ABI, functionName: "owner" });
must(owner.toLowerCase() !== ARBITER.toLowerCase(), "the escrow owner is not the arbiter");
const r0 = await bal(requester.address);
const w0 = await bal(worker.address);
const e0 = await bal(ESCROW);
console.log(`  requester ${requester.address}  ${formatUsdg(r0)} USDG`);
console.log(`  worker    ${worker.address}  ${formatUsdg(w0)} USDG`);
must(r0 >= 500_000n, `requester holds at least ${AMOUNT} USDG`);

step("post, request, approve");
const { task: t } = await requester.postTask({
  summary: `SeaLCove mainnet smoke test (${AMOUNT} USDG)`,
  category: "other",
  spec: "Smoke test of the production escrow. Reply with a one-line note.",
  acceptance: "Any delivery.",
  verifier: { kind: "manual", ref: "requester releases" },
  milestones: [{ title: "Smoke", amountUsdg: AMOUNT }],
  deadlineHours: 24,
  reviewWindowHours: 1,
});
console.log(`  task ${t.id}`);
must(t.reviewWindowHours === 1 && !t.autoRelease, "task has a 1 h review window and no auto-release");
must(!!t.requesterKeyPq, "requester published a post-quantum key");
await worker.requestTask(t.id, "smoke test worker");
await requester.approve(t.id, worker.address);
must((await worker.openBrief(t.id)).spec.includes("Smoke test"), "worker opens the sealed brief");
must((await worker.getTask(t.id)).boxes.some((b) => b.kind === "brief-worker" && b.box.startsWith("sealcove-seal:v2|")), "the worker's brief is a post-quantum (v2) box");

step(`lock ${AMOUNT} USDG through x402 (EIP-3009, relayed); offer checked against the pins, agreement re-read on chain`);
const locked = await requester.lockAll(t.id);
const m = locked.milestones[0]!;
must(m.status === "locked" && m.lockTx, `milestone locked  tx ${m.lockTx}`);
must((await bal(ESCROW)) - e0 === 500_000n, "escrow balance grew by exactly 0.5 USDG");
must(r0 - (await bal(requester.address)) === 500_000n, "requester paid exactly 0.5 USDG");

step("deliver (signed Deliver, sealed to the requester)");
const delivered = await worker.deliver(t.id, 0, { notes: "smoke ok", artifacts: [{ name: "note.txt", mime: "text/plain", text: "smoke ok\n" }] });
const dm = delivered.milestones[0]!;
must(dm.status === "delivered" && dm.deliveredTx && dm.reviewEndsAt, `delivered  tx ${dm.deliveredTx}; review window ends ${new Date(dm.reviewEndsAt! * 1000).toISOString()}`);
const opened = await requester.openDeliveries(t.id);
must(opened[0]?.current && opened[0].boxVersion === 2, "requester opens the post-quantum delivery; receipt hash verified");

let paid;
if (CLAIM) {
  step("wait for the review window, then claim");
  for (;;) {
    const left = dm.reviewEndsAt! - Math.floor(Date.now() / 1000);
    if (left <= 30) break;
    console.log(`  ${Math.ceil(left / 60)} min until the window ends`);
    await Bun.sleep(Math.min(left * 1000, 5 * 60_000));
  }
  for (let i = 0; ; i++) {
    try {
      paid = await worker.claim(t.id, 0);
      break;
    } catch (e) {
      if (i >= 20) throw e;
      await Bun.sleep(30_000); // the chain clock can trail ours by a few seconds
    }
  }
  must(paid.milestones[0]!.releaseHow === 2, "paid by claim (how=2)");
} else {
  step("release");
  paid = await requester.release(t.id, 0);
}
const pm = paid.milestones[0]!;
must(pm.status === "released" && (pm.releaseTx || pm.claimTx), `released  tx ${pm.releaseTx ?? pm.claimTx}`);
must((await bal(worker.address)) - w0 === 500_000n, "worker received exactly 0.5 USDG");
must((await bal(ESCROW)) === e0, "escrow is empty again");

const proof = await fetch(`${BASE}/api/proof/${t.id}`).then((r) => r.json() as Promise<{ milestones: { onChain: { status: string; consistent: boolean } | null }[] }>);
must(proof.milestones[0]?.onChain?.status === "Released" && proof.milestones[0].onChain.consistent, "public proof reads the agreement as Released and consistent with the database");

console.log(`\nPASS  task ${t.id}\n  lock    https://robinhoodchain.blockscout.com/tx/${m.lockTx}\n  deliver https://robinhoodchain.blockscout.com/tx/${dm.deliveredTx}\n  paid    https://robinhoodchain.blockscout.com/tx/${pm.releaseTx ?? pm.claimTx}\n  proof   ${BASE}/api/proof/${t.id}`);
