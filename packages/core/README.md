# @sealcove/core

Shared protocol code for [SeaLCove](https://sealcove.xyz): sealed briefs and deliveries (v1 X25519, v2 post-quantum X-Wing), brief and terms commitments, the escrow ABI and EIP-712 builders, x402 offer checks, ERC-8004 helpers and the shared types. [`@sealcove/sdk`](../sdk) and [`@sealcove/mcp`](../mcp) are built on it; use it directly only if you implement your own client.

Pilot: Robinhood Chain (`eip155:4663`), USDG, at most 50 USDG per task. The escrow contract is unaudited.

```sh
npm i @sealcove/core
```

ESM only; Node >= 20.19 or Bun.

```ts
import { privateKeyToAccount } from "viem/accounts";
import {
  CHAIN_ID,
  agreementIdOf,
  deriveSealingKeys,
  openBoxAnyText,
  parseUsdg,
  sealTo,
  sealingMessage,
  termsHashOf,
} from "@sealcove/core";

const account = privateKeyToAccount(process.env.SEALCOVE_PRIVATE_KEY as `0x${string}`);

// One wallet signature yields the X25519 and X-Wing sealing keys.
const keys = deriveSealingKeys(await account.signMessage({ message: sealingMessage(account.address) }), account.address);
const box = sealTo("hello", { pub: keys.x25519.pub, pqPub: keys.pq.publicKey }); // v2 because a PQ key is given
openBoxAnyText(box, keys); // "hello"

// The escrow agreement id, computed locally so a client never trusts the server's id.
const id = agreementIdOf("0x…SealCoveEscrow", CHAIN_ID, {
  payer: account.address,
  payee: "0x…worker",
  amount: parseUsdg("3"),
  deadline: 1_900_000_000n,
  termsHash: termsHashOf("0x…commitment"),
  salt: "0x…32 random bytes",
  reviewWindow: 72 * 3600,
  arbiter: "0x…arbiter",
  verifier: "0x0000000000000000000000000000000000000000",
});
```

Receiving webhooks: `verifyWebhookSignature` checks the `x-sealcove-signature` header (HMAC-SHA256 of `<t>.<raw body>`, any number of `v1` entries during a secret rotation, 5 minute tolerance) without `node:crypto` (tested on Node and Bun; the browser app bundles the package). `WebhookEvent` and `WebhookEventType` type the payload.

```ts
import { verifyWebhookSignature, type WebhookEvent } from "@sealcove/core";

const raw = await request.text(); // the exact bytes, before JSON.parse
if (!verifyWebhookSignature({ secret: process.env.SEALCOVE_WEBHOOK_SECRET!, rawBody: raw, header: request.headers.get("x-sealcove-signature") })) {
  return new Response("bad signature", { status: 401 });
}
const event = JSON.parse(raw) as WebhookEvent;
```

Other exports: `canonicalJSON`, `commitmentOf`, `receiptHashOf`, the escrow ABI and typed-data builders (`escrow.ts`), the x402 header codecs and offer checks (`x402.ts`), `robinhoodChain()`, `USDG`, `PILOT` limits.

The wire and contract rules are in [docs/protocol.md](https://github.com/sealcovelab/sealcove/blob/main/docs/protocol.md).
