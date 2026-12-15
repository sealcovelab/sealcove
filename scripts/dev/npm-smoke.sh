#!/usr/bin/env bash
# Proves the npm tarballs work for someone who is not in this monorepo. Idempotent; spends nothing, publishes nothing,
# and removes its temp dirs on exit.
#   1. scripts/ops/pack-npm.sh builds and packs @sealcove/core, sdk and mcp.
#   2. The three tarballs are installed with npm into a fresh temp project (the @sealcove/* packages come from the tarballs;
#      their third-party dependencies come from the npm cache or the registry).
#   3. Node: import core and sdk, construct a client, derive an agreement id, seal and open boxes (v1 and v2), then spawn the
#      installed `sealcove-mcp` bin and run an MCP initialize + tools/list handshake over stdio (tool count must equal
#      the registerTool calls in packages/mcp/src/index.ts).
#   4. Bun: the same script under Bun.
#   5. TypeScript: a NodeNext consumer type-checks against the shipped .d.ts.
# Usage: scripts/dev/npm-smoke.sh
set -Eeuo pipefail
SRC="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d -t sealcove-smoke-XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
export NPM_CONFIG_USERCONFIG="$TMP/npmrc" NPM_CONFIG_GLOBALCONFIG=/dev/null   # never the operator's ~/.npmrc
: > "$TMP/npmrc"

"$SRC/scripts/ops/pack-npm.sh" --out "$TMP/tarballs" >/dev/null
EXPECT_TOOLS="$(grep -c 'registerTool(' "$SRC/packages/mcp/src/index.ts")"
VIEM="$(jq -r .dependencies.viem "$SRC/package.json")"

P="$TMP/project"; mkdir "$P"
cat > "$P/package.json" <<'EOF'
{ "name": "sealcove-smoke", "private": true, "type": "module" }
EOF
echo "== npm install (tarballs)"
(cd "$P" && npm install --no-audit --no-fund --prefer-offline --ignore-scripts "$TMP"/tarballs/sealcove-*.tgz "viem@$VIEM")
[ -x "$P/node_modules/.bin/sealcove-mcp" ] || { echo "sealcove-mcp bin was not linked or is not executable" >&2; exit 1; }
[ ! -e "$P/node_modules/@sealcove/core/src" ] || { echo "src shipped in @sealcove/core" >&2; exit 1; }

cat > "$P/smoke.mjs" <<'EOF'
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import * as core from "@sealcove/core";
import { SealCoveClient, SealCoveError } from "@sealcove/sdk";

const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`;
const account = privateKeyToAccount(generatePrivateKey());
const ESCROW = "0x7018bD7065b7aca10eeCbef1d09e119EdD3DC36b";
const ARBITER = "0xA6C3B189987529Ca52272a4C1a76aF19319E3022";

// sdk: construct a client; the pin guard is live
const client = new SealCoveClient({
  baseUrl: "http://127.0.0.1:9",
  account,
  expect: { escrow: ESCROW, usdg: core.USDG.address, chainId: core.CHAIN_ID, arbiter: ARBITER },
});
assert.equal(client.address, account.address);
assert.throws(() => new SealCoveClient({ baseUrl: "http://127.0.0.1:9", account }), SealCoveError);

// core: agreement id is deterministic and covers every field
const params = {
  payer: account.address,
  payee: ARBITER,
  amount: core.parseUsdg("3"),
  deadline: 1_900_000_000n,
  termsHash: core.termsHashOf(core.sha256Hex("brief")),
  salt: core.randomHex(32),
  reviewWindow: 72 * 3600,
  arbiter: ARBITER,
  verifier: "0x0000000000000000000000000000000000000000",
};
const id = core.agreementIdOf(ESCROW, core.CHAIN_ID, params);
assert.match(id, /^0x[0-9a-f]{64}$/);
assert.equal(core.agreementIdOf(ESCROW, core.CHAIN_ID, params), id);
assert.notEqual(core.agreementIdOf(ESCROW, core.CHAIN_ID, { ...params, salt: core.randomHex(32) }), id);

// sdk + core: one wallet signature (local) -> sealing keys; v2 (X-Wing) and v1 boxes round-trip
const keys = await client.sealingKeys();
const box2 = core.sealTo("post-quantum hello", { pub: keys.x25519.pub, pqPub: keys.pq.publicKey });
assert.ok(box2.startsWith(core.SEAL_PREFIX_V2));
assert.equal(core.openBoxAnyText(box2, keys), "post-quantum hello");
const box1 = core.sealTo("classic hello", { pub: keys.x25519.pub });
assert.ok(box1.startsWith(core.SEAL_PREFIX));
assert.equal(core.openBoxAnyText(box1, keys), "classic hello");
console.log(`[${runtime}] core + sdk ok: agreement id ${id.slice(0, 14)}…, v1 + v2 boxes round-trip`);

// mcp: spawn the installed bin, initialize, list tools. Under Bun the bin runs on Bun, otherwise through its node shebang.
const bin = join(process.cwd(), "node_modules/.bin/sealcove-mcp");
const child = process.versions.bun
  ? spawn(process.execPath, [bin], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, SEALCOVE_PRIVATE_KEY: generatePrivateKey(), SEALCOVE_URL: "http://127.0.0.1:9" } })
  : spawn(bin, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, SEALCOVE_PRIVATE_KEY: generatePrivateKey(), SEALCOVE_URL: "http://127.0.0.1:9" } });
let stderr = "";
child.stderr.on("data", (d) => (stderr += d));
const pending = new Map();
let buf = "";
child.stdout.on("data", (d) => {
  buf += d;
  for (let nl; (nl = buf.indexOf("\n")) >= 0; ) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
  }
});
child.on("exit", (code) => { for (const f of pending.values()) f({ error: { message: `mcp exited early (${code}): ${stderr}` } }); });
let n = 0;
const rpc = (method, params) =>
  new Promise((resolve, reject) => {
    const id = ++n;
    const t = setTimeout(() => reject(new Error(`mcp ${method} timed out; stderr: ${stderr}`)), 30_000);
    pending.set(id, (m) => { clearTimeout(t); m.error ? reject(new Error(m.error.message)) : resolve(m.result); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
try {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "npm-smoke", version: "0.0.0" } });
  assert.ok(init.serverInfo?.name, "initialize returned no serverInfo");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const { tools } = await rpc("tools/list", {});
  const expected = Number(process.env.EXPECT_TOOLS);
  assert.equal(tools.length, expected, `tools/list returned ${tools.length}, expected ${expected}`);
  assert.ok(tools.every((t) => t.name.startsWith("sealcove_")));
  console.log(`[${runtime}] mcp ok: ${init.serverInfo.name} ${init.serverInfo.version ?? ""}, ${tools.length} tools`);
} finally {
  child.kill();
}
EOF

cat > "$P/consumer.ts" <<'EOF'
import { SealCoveClient, type PostTaskInput } from "@sealcove/sdk";
import { agreementIdOf, parseUsdg, robinhoodChain, type Hex } from "@sealcove/core";

const id: Hex = agreementIdOf("0x7018bD7065b7aca10eeCbef1d09e119EdD3DC36b", robinhoodChain().id, {
  payer: "0xA6C3B189987529Ca52272a4C1a76aF19319E3022",
  payee: "0xA6C3B189987529Ca52272a4C1a76aF19319E3022",
  amount: parseUsdg("1"),
  deadline: 1n,
  termsHash: "0x00",
  salt: "0x00",
  reviewWindow: 3600,
  arbiter: "0xA6C3B189987529Ca52272a4C1a76aF19319E3022",
  verifier: "0x0000000000000000000000000000000000000000",
});
export const input: Pick<PostTaskInput, "summary"> = { summary: id };
export type C = SealCoveClient;
EOF
cat > "$P/tsconfig.json" <<'EOF'
{ "compilerOptions": { "module": "NodeNext", "moduleResolution": "NodeNext", "target": "ES2022", "strict": true, "noEmit": true, "skipLibCheck": true, "types": [], "lib": ["ES2022", "DOM"] }, "files": ["consumer.ts"] }
EOF

echo "== node"
(cd "$P" && EXPECT_TOOLS="$EXPECT_TOOLS" node smoke.mjs)
echo "== bun"
(cd "$P" && EXPECT_TOOLS="$EXPECT_TOOLS" bun smoke.mjs)
echo "== tsc (NodeNext consumer against the shipped .d.ts)"
(cd "$P" && "$SRC/node_modules/.bin/tsc" -p tsconfig.json)
echo "npm smoke: OK"
