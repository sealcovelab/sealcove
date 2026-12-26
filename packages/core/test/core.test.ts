import { expect, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import {
  concat as concatBytes, encodeAbiParameters, encodePacked, getAddress, hashTypedData, keccak256, recoverTypedDataAddress, toBytes,
  type Address,
} from "viem";
import {
  type Brief, type PaymentRequirements, type LockExpectation, type SealingKeys,
  ESCROW_ABI, ERC8004, IDENTITY_REGISTRY_ABI, REPUTATION_REGISTRY_ABI, Status, USDG, ZERO_ADDRESS,
  agentControllers, agreementIdOf, attestTypedData, boxHash, boxTo, canonicalJSON, checkBriefAgainstTask, checkLockOffer,
  commitmentOf, controlsAgent, decodePaymentHeader, deliverTypedData, deriveSealingKey, deriveSealingKeys, disputeTypedData,
  encodePaymentHeader, feedbackFor, fromBase64, fromHex, keyId, newSalt, openBox, openBoxAny, openBoxAnyText, openBoxText,
  parseAgentId, parseUsdg, receiptHashOf, receiveAuthorizationTypedData, releaseTypedData, resolveTypedData, seal, sealTo,
  sealingMessage, termsHashOf, toHex, utf8,
} from "../src/index.ts";

const requester = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const worker = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const arbiter = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const verifier = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
const escrow = "0x5FbDB2315678afecb367f032d93F642f64180aa3" as const;
const attacker = "0x000000000000000000000000000000000000dEaD" as const;
const CHAIN = 4663;

const sealSig = (acct: typeof worker) => acct.signMessage({ message: sealingMessage(acct.address) });
const flip = (s: string, at: number) => s.slice(0, at) + (s[at] === "A" ? "B" : "A") + s.slice(at + 1);

// --- sealing v1 -------------------------------------------------------------------------------

test("v1 sealing: deterministic key, byte-identical derivation, box opens only for its recipient", async () => {
  const sig = await sealSig(worker);
  const k1 = deriveSealingKey(sig, worker.address);
  const k2 = deriveSealingKey(await sealSig(worker), worker.address);
  expect(k1.publicKey).toBe(k2.publicKey);
  // Vector: this wallet's sealing key must never change, or every existing v1 box becomes unreadable.
  expect(sig).toBe("0x5a6bd49c93dae3a0c4cb6283a65ad9d46deb837cb779f5d20789853848c5b77d04748819081e1ec09816c1d0fe269c9f04df03baa562a0194a7f9e9383231ca81b");
  expect(k1.publicKey).toBe("0x40fe5d7502de566d7ee8ad8ab6904053304f2483d74af5e60a61ce684ca8ce0f");
  // A box produced by the pre-v2 code (git HEAD~ seal.ts) must still open, through the v1 and the v2 surface.
  const frozen =
    "sealcove-seal:v1|eyJ2IjoxLCJhbGciOiJYMjU1MTktSEtERi1TSEEyNTYtQUVTMjU2R0NNIiwidG8iOiIweDVmZmUzN2RiOGZhN2I2YzIxNDdkYmEzYWMzOTQ3YzVhZjRhZGU2YThkMzY4OThhNDg1NzEyMDQ2NjQ3MDViMzAiLCJlcGsiOiIweDE3NzdiY2FhZjZlMjRkMjdjNzU3Nzc1YTgwOWE4ZTNiODlhMjE5ZWM0N2E2ZjZjOWM3MTUxYjA2OTE2NWE5NmYiLCJpdiI6IjB4YWQzNWRhZDdmZmMxZDA3MmMyNmRhMTc5IiwiY3QiOiJ6MEh4Rnh0R2cyOFFkd0dWaWRXNW12dzU1aFcrWEJoRUE2b25KSGs9In0";
  expect(openBoxText(frozen, k1)).toBe("v1 vector ✓");
  expect(openBoxAnyText(frozen, deriveSealingKeys(sig, worker.address))).toBe("v1 vector ✓");
  const other = deriveSealingKey(await sealSig(requester), requester.address);
  const box = seal("the real spec ✓", k1.publicKey);
  expect(boxTo(box)).toBe(k1.keyId);
  expect(openBoxText(box, k2)).toBe("the real spec ✓");
  expect(() => openBoxText(box, other)).toThrow("different key");
  expect(() => openBoxText(flip(box, box.length - 6), k1)).toThrow();
}, 30_000);

// --- sealing v2 -------------------------------------------------------------------------------

test("v2 keys: one signature derives both, deterministically; v1 half equals deriveSealingKey", async () => {
  const sig = await sealSig(worker);
  const a = deriveSealingKeys(sig, worker.address);
  const b = deriveSealingKeys(await sealSig(worker), worker.address);
  expect(a.pq.publicKey).toBe(b.pq.publicKey);
  expect(toHex(a.pq.secretKey)).toBe(toHex(b.pq.secretKey));
  expect(a.x25519.pub).toBe(deriveSealingKey(sig, worker.address).publicKey);
  expect(toHex(a.x25519.priv)).toBe(toHex(deriveSealingKey(sig, worker.address).privateKey));
  // address case must not matter, a different wallet must differ
  expect(deriveSealingKeys(sig, worker.address.toUpperCase().replace("0X", "0x")).pq.publicKey).toBe(a.pq.publicKey);
  const c = deriveSealingKeys(await sealSig(requester), requester.address);
  expect(c.pq.publicKey).not.toBe(a.pq.publicKey);
  // sizes (reported to the integrator)
  expect(fromHex(a.pq.publicKey).length).toBe(1216);
  expect(a.pq.secretKey.length).toBe(32);
  expect(fromHex(a.x25519.pub).length).toBe(32);
}, 30_000);

test("v2 round trip: right key opens, wrong key / tampered to, kem, iv, ct fail", async () => {
  const keys = deriveSealingKeys(await sealSig(worker), worker.address);
  const other = deriveSealingKeys(await sealSig(requester), requester.address);
  const box = sealTo("post-quantum ✓", { pub: keys.x25519.pub, pqPub: keys.pq.publicKey });
  expect(box.startsWith("sealcove-seal:v2|")).toBe(true);
  expect(openBoxAnyText(box, keys)).toBe("post-quantum ✓");
  expect(boxTo(box)).toBe(keyId(keys.pq.publicKey));
  expect(boxHash(box)).toMatch(/^0x[0-9a-f]{64}$/);
  expect(() => openBoxAny(box, other)).toThrow("different key");
  // a different wallet's PQ secret under the right key id still cannot open it
  const forged: SealingKeys = { x25519: keys.x25519, pq: { secretKey: other.pq.secretKey, publicKey: keys.pq.publicKey } };
  expect(() => openBoxAny(box, forged)).toThrow("failed to decrypt");

  const json = JSON.parse(new TextDecoder().decode(fromBase64(box.slice("sealcove-seal:v2|".length))));
  expect(json.v).toBe(2);
  expect(json.alg).toBe("XWING-HKDF-SHA256-AES256GCM");
  const repack = (j: object) => "sealcove-seal:v2|" + Buffer.from(JSON.stringify(j)).toString("base64url");
  const ctBytes = fromBase64(json.ct);
  const kemBytes = fromBase64(json.kem);
  const flipByte = (b: Uint8Array, i: number) => Buffer.from(b.map((x, n) => (n === i ? x ^ 1 : x))).toString("base64");
  expect(() => openBoxAny(repack({ ...json, to: keyId(other.pq.publicKey) }), keys)).toThrow();
  expect(() => openBoxAny(repack({ ...json, ct: flipByte(ctBytes, 0) }), keys)).toThrow("failed to decrypt");
  expect(() => openBoxAny(repack({ ...json, ct: flipByte(ctBytes, ctBytes.length - 1) }), keys)).toThrow("failed to decrypt");
  expect(() => openBoxAny(repack({ ...json, kem: flipByte(kemBytes, 5) }), keys)).toThrow("failed to decrypt");
  expect(() => openBoxAny(repack({ ...json, iv: "0x" + "00".repeat(12) }), keys)).toThrow("failed to decrypt");
  expect(() => openBoxAny(repack({ ...json, alg: "X25519-HKDF-SHA256-AES256GCM" }), keys)).toThrow("malformed");
  expect(() => openBoxAny(repack({ ...json, v: 1 }), keys)).toThrow("malformed");
  expect(() => openBoxAny("sealcove-seal:v3|abc", keys)).toThrow("not a sealcove box");
}, 30_000);

test("v2 AAD binds version, alg and recipient id", async () => {
  const keys = deriveSealingKeys(await sealSig(worker), worker.address);
  const box = sealTo("aad", { pub: keys.x25519.pub, pqPub: keys.pq.publicKey });
  const json = JSON.parse(new TextDecoder().decode(fromBase64(box.slice("sealcove-seal:v2|".length))));
  // Re-encrypt under the same AEAD key but a different `to` in the AAD: must not open even though `to` is untouched.
  const { gcm } = await import("@noble/ciphers/aes.js");
  const { hkdf } = await import("@noble/hashes/hkdf.js");
  const { sha256 } = await import("@noble/hashes/sha2.js");
  const { ml_kem768_x25519 } = await import("@noble/post-quantum/hybrid.js");
  const kem = fromBase64(json.kem);
  const ss = ml_kem768_x25519.decapsulate(kem, keys.pq.secretKey);
  const aead = hkdf(sha256, ss, concatBytes([kem, fromHex(keys.pq.publicKey)]) as Uint8Array, utf8("sealcove-seal:v2"), 32);
  const aad = (to: string) => utf8(`sealcove-seal:v2|XWING-HKDF-SHA256-AES256GCM|${to}`);
  const good = gcm(aead, fromHex(json.iv), aad(json.to)).decrypt(fromBase64(json.ct));
  expect(new TextDecoder().decode(good)).toBe("aad");
  expect(() => gcm(aead, fromHex(json.iv), aad(keyId(keys.x25519.pub))).decrypt(fromBase64(json.ct))).toThrow();
  expect(() => gcm(aead, fromHex(json.iv), utf8("sealcove-seal:v1|XWING-HKDF-SHA256-AES256GCM|" + json.to)).decrypt(fromBase64(json.ct))).toThrow();
}, 30_000);

test("sealTo falls back to v1 without pqPub; openBoxAny opens both versions; boxes are fresh each time", async () => {
  const keys = deriveSealingKeys(await sealSig(worker), worker.address);
  const v1 = sealTo(new Uint8Array([1, 2, 3]), { pub: keys.x25519.pub });
  expect(v1.startsWith("sealcove-seal:v1|")).toBe(true);
  expect(Array.from(openBoxAny(v1, keys))).toEqual([1, 2, 3]);
  expect(boxTo(v1)).toBe(keyId(keys.x25519.pub));
  // v1 boxes made by the untouched v1 API open through the v2 surface and vice versa for v1 keys
  const legacy = seal("legacy", keys.x25519.pub);
  expect(openBoxAnyText(legacy, keys)).toBe("legacy");
  expect(openBox(v1, deriveSealingKey(await sealSig(worker), worker.address))).toEqual(new Uint8Array([1, 2, 3]));
  const a = sealTo("x", { pub: keys.x25519.pub, pqPub: keys.pq.publicKey });
  const b = sealTo("x", { pub: keys.x25519.pub, pqPub: keys.pq.publicKey });
  expect(a).not.toBe(b);
  expect(boxHash(a)).not.toBe(boxHash(b));
  expect(() => sealTo("x", { pub: keys.x25519.pub, pqPub: "0x1234" })).toThrow("X-Wing");
  const big = "z".repeat(10_000);
  expect(openBoxAnyText(sealTo(big, { pub: keys.x25519.pub, pqPub: keys.pq.publicKey }), keys)).toBe(big);
}, 30_000);

test("sizes: v2 public key and box overhead", async () => {
  const keys = deriveSealingKeys(await sealSig(worker), worker.address);
  const pt = "";
  const v1 = sealTo(pt, { pub: keys.x25519.pub });
  const v2 = sealTo(pt, { pub: keys.x25519.pub, pqPub: keys.pq.publicKey });
  const pubHexChars = keys.pq.publicKey.length; // incl 0x
  console.log(`v2 pq public key: 1216 bytes (${pubHexChars} hex chars); empty-plaintext box v1=${v1.length} chars, v2=${v2.length} chars`);
  expect(pubHexChars).toBe(2 + 1216 * 2);
  expect(v2.length).toBeGreaterThan(v1.length);
  expect(v2.length).toBeLessThan(2400);
}, 30_000);

// --- terms ------------------------------------------------------------------------------------

const briefOf = (over: Partial<Brief> = {}): Brief => ({
  v: 1, summary: "Migrate 40 SQL views to dbt", spec: "secret", acceptance: "dbt build passes",
  verifier: { kind: "ci", ref: "github actions" }, milestones: [{ title: "A", amountUsdg: "5" }],
  deadlineHours: 48, reviewWindowHours: 72, autoRelease: false, attachments: [], salt: newSalt(), ...over,
});

test("commitment binds every brief field incl. review window and auto-release; the brief check catches drift", () => {
  const brief = briefOf();
  const commitment = commitmentOf(brief);
  const task = { summary: brief.summary, deadlineHours: 48, reviewWindowHours: 72, autoRelease: false, commitment, milestones: [{ amountUsdg: "5.0" }] } as any;
  checkBriefAgainstTask(brief, task);
  expect(() => checkBriefAgainstTask({ ...brief, spec: "other" }, task)).toThrow("commitment");
  expect(() => checkBriefAgainstTask(brief, { ...task, milestones: [{ amountUsdg: "6" }] })).toThrow("amount");
  expect(() => checkBriefAgainstTask(brief, { ...task, reviewWindowHours: 24 })).toThrow("review window");
  expect(() => checkBriefAgainstTask(brief, { ...task, autoRelease: true })).toThrow("auto-release");
  expect(commitmentOf({ ...brief, reviewWindowHours: 24 })).not.toBe(commitment);
  expect(commitmentOf({ ...brief, autoRelease: true })).not.toBe(commitment);
  expect(termsHashOf(commitment)).toMatch(/^0x[0-9a-f]{64}$/);
}, 30_000);

test("receiptHashOf is stable, key-order independent, and binds every field", () => {
  const artifactHash = ("0x" + "ab".repeat(32)) as `0x${string}`;
  const r = { artifactHash, note: "done", verifier: { kind: "test", ref: "bun test" } as const };
  const expected = keccak256(toBytes(`sealcove-receipt:v1:{"artifactHash":"${artifactHash}","note":"done","verifier":{"kind":"test","ref":"bun test"}}`));
  expect(receiptHashOf(r)).toBe(expected);
  expect(receiptHashOf({ verifier: { ref: "bun test", kind: "test" }, note: "done", artifactHash, deliveredAt: 99 } as any)).toBe(expected);
  expect(receiptHashOf({ ...r, note: "done!" })).not.toBe(expected);
  expect(receiptHashOf({ ...r, verifier: null })).not.toBe(expected);
  expect(receiptHashOf({ ...r, artifactHash: ("0x" + "cd".repeat(32)) as `0x${string}` })).not.toBe(expected);
  expect(receiptHashOf({ ...r, verifier: null })).toBe(keccak256(toBytes(`sealcove-receipt:v1:${canonicalJSON({ artifactHash, note: "done", verifier: null })}`)));
}, 30_000);

// --- escrow ids and typed data ---------------------------------------------------------------

const termsHash = termsHashOf(commitmentOf(briefOf({ salt: ("0x" + "11".repeat(32)) as `0x${string}` })));
const salt = ("0x" + "22".repeat(32)) as `0x${string}`;
const deadline = 1_900_000_000;
const lockParams = {
  payer: requester.address, payee: worker.address, amount: 5_000_000n, deadline, termsHash, salt,
  reviewWindow: 72 * 3600, arbiter: arbiter.address, verifier: ZERO_ADDRESS as Address,
};

test("agreementIdOf equals an independently computed keccak of the abi.encode preimage", () => {
  const word = (hexNoPrefix: string) => hexNoPrefix.padStart(64, "0");
  const addr = (a: string) => word(a.slice(2).toLowerCase());
  const num = (n: bigint | number) => word(BigInt(n).toString(16));
  const preimage = ("0x" + [
    num(CHAIN), addr(escrow), addr(lockParams.payer), addr(lockParams.payee), num(lockParams.amount), num(deadline),
    termsHash.slice(2), salt.slice(2), num(lockParams.reviewWindow), addr(lockParams.arbiter), addr(lockParams.verifier),
  ].join("")) as `0x${string}`;
  expect(agreementIdOf(escrow, CHAIN, lockParams)).toBe(keccak256(preimage));
  // every field matters
  const id = agreementIdOf(escrow, CHAIN, lockParams);
  for (const [k, v] of Object.entries({
    payer: attacker, payee: attacker, amount: 5_000_001n, deadline: deadline + 1, termsHash: salt, salt: termsHash,
    reviewWindow: 3600, arbiter: attacker, verifier: attacker,
  })) {
    expect(agreementIdOf(escrow, CHAIN, { ...lockParams, [k]: v })).not.toBe(id);
  }
  expect(agreementIdOf(attacker, CHAIN, lockParams)).not.toBe(id);
  expect(agreementIdOf(escrow, CHAIN + 1, lockParams)).not.toBe(id);
}, 30_000);

test("ESCROW_ABI exposes the v2 surface the spec fixes", () => {
  const fn = (n: string) => ESCROW_ABI.find((x) => x.type === "function" && x.name === n) as any;
  expect(fn("agreements").outputs.map((o: any) => o.name)).toEqual([
    "payer", "payee", "amount", "deadline", "status", "termsHash", "reviewWindow", "reviewEnds", "disputedAt", "arbiter", "verifier", "receiptHash",
  ]);
  expect(fn("lock").inputs[0].components.map((c: any) => c.type)).toEqual([
    "address", "address", "uint256", "uint64", "bytes32", "bytes32", "uint32", "address", "address",
  ]);
  for (const n of ["deliver", "deliverWithSig", "dispute", "disputeWithSig", "claim", "release", "releaseWithSig", "releaseWithAttestation", "resolve", "resolveWithSig", "expireDispute", "refund", "returnToPayer"]) {
    expect(fn(n)).toBeDefined();
  }
  expect(Status).toEqual({ None: 0, Locked: 1, Delivered: 2, Disputed: 3, Released: 4, Refunded: 5, Split: 6 });
}, 30_000);

/** EIP-712 digest computed by hand from the typehash strings in the contract spec, independent of viem's typed-data encoder. */
function manualDigest(typeString: string, encodedFields: `0x${string}`, escrowAddr: Address, chainId: number): `0x${string}` {
  const domainSeparator = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }],
      [
        keccak256(toBytes("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")),
        keccak256(toBytes("SeaLCove Escrow")),
        keccak256(toBytes("2.1")),
        BigInt(chainId),
        escrowAddr,
      ],
    ),
  );
  const structHash = keccak256(concatBytes([keccak256(toBytes(typeString)), encodedFields]));
  return keccak256(encodePacked(["bytes2", "bytes32", "bytes32"], ["0x1901", domainSeparator, structHash]));
}

test("typed-data builders hash to independently computed EIP-712 digests and recover the signer", async () => {
  const id = agreementIdOf(escrow, CHAIN, lockParams);
  const receiptHash = receiptHashOf({ artifactHash: ("0x" + "ab".repeat(32)) as `0x${string}`, note: "n", verifier: null });
  const enc = (types: string[], values: unknown[]) =>
    encodeAbiParameters(types.map((type) => ({ type })), values as any);
  const vb = 1_797_100_000n;
  const cases = [
    { td: releaseTypedData(CHAIN, escrow, id, worker.address, receiptHash, vb), typeString: "Release(bytes32 id,address payee,bytes32 receiptHash,uint256 validBefore)", fields: enc(["bytes32", "address", "bytes32", "uint256"], [id, worker.address, receiptHash, vb]), signer: requester },
    { td: deliverTypedData(CHAIN, escrow, id, receiptHash, vb), typeString: "Deliver(bytes32 id,bytes32 receiptHash,uint256 validBefore)", fields: enc(["bytes32", "bytes32", "uint256"], [id, receiptHash, vb]), signer: worker },
    { td: disputeTypedData(CHAIN, escrow, id, receiptHash, vb), typeString: "Dispute(bytes32 id,bytes32 receiptHash,uint256 validBefore)", fields: enc(["bytes32", "bytes32", "uint256"], [id, receiptHash, vb]), signer: requester },
    { td: attestTypedData(CHAIN, escrow, id, receiptHash, vb), typeString: "Attest(bytes32 id,bytes32 receiptHash,uint256 validBefore)", fields: enc(["bytes32", "bytes32", "uint256"], [id, receiptHash, vb]), signer: verifier },
    { td: resolveTypedData(CHAIN, escrow, id, 2_500_000n, vb), typeString: "Resolve(bytes32 id,uint256 toPayee,uint256 validBefore)", fields: enc(["bytes32", "uint256", "uint256"], [id, 2_500_000n, vb]), signer: arbiter },
  ];
  for (const c of cases) {
    const want = manualDigest(c.typeString, c.fields, escrow, CHAIN);
    expect(hashTypedData(c.td as any)).toBe(want);
    expect(c.td.domain).toEqual({ name: "SeaLCove Escrow", version: "2.1", chainId: CHAIN, verifyingContract: escrow });
    const signature = await c.signer.signTypedData(c.td as any);
    expect(await recoverTypedDataAddress({ ...(c.td as any), signature })).toBe(c.signer.address);
  }
  // different escrow / chain / amount / deadline / receipt must change the digest
  expect(hashTypedData(resolveTypedData(CHAIN, escrow, id, 1n, vb) as any)).not.toBe(hashTypedData(resolveTypedData(CHAIN, escrow, id, 2n, vb) as any));
  expect(hashTypedData(disputeTypedData(CHAIN, attacker, id, receiptHash, vb) as any)).not.toBe(hashTypedData(disputeTypedData(CHAIN, escrow, id, receiptHash, vb) as any));
  expect(hashTypedData(disputeTypedData(1, escrow, id, receiptHash, vb) as any)).not.toBe(hashTypedData(disputeTypedData(CHAIN, escrow, id, receiptHash, vb) as any));
  expect(hashTypedData(disputeTypedData(CHAIN, escrow, id, receiptHash, vb + 1n) as any)).not.toBe(hashTypedData(disputeTypedData(CHAIN, escrow, id, receiptHash, vb) as any));
  expect(hashTypedData(releaseTypedData(CHAIN, escrow, id, worker.address, ("0x" + "00".repeat(32)) as `0x${string}`, vb) as any)).not.toBe(hashTypedData(releaseTypedData(CHAIN, escrow, id, worker.address, receiptHash, vb) as any));
}, 30_000);

// --- x402 lock offer --------------------------------------------------------------------------

function buildOffer(autoRelease: boolean) {
  const params = { ...lockParams, verifier: (autoRelease ? verifier.address : ZERO_ADDRESS) as Address };
  const id = agreementIdOf(escrow, CHAIN, params);
  const offer: PaymentRequirements = {
    scheme: "sealcove-escrow", network: "eip155:4663", amount: "5000000", asset: USDG.address, payTo: escrow, maxTimeoutSeconds: 600,
    extra: {
      name: USDG.name, version: USDG.version, primaryType: "ReceiveWithAuthorization",
      agreement: { id, payer: params.payer, payee: params.payee, amount: "5000000", deadline, termsHash, salt, reviewWindow: params.reviewWindow, arbiter: params.arbiter, verifier: params.verifier },
    },
  };
  const expect_: LockExpectation = {
    chainId: CHAIN, escrow, usdg: USDG, payer: requester.address, payee: worker.address, amountAtomic: 5_000_000n, termsHash,
    capAtomic: 50_000_000n, minDeadline: deadline - 10, maxDeadline: deadline + 10, reviewWindowHours: 72, autoRelease,
    arbiter: arbiter.address, verifier: autoRelease ? verifier.address : null,
  };
  return { offer, expect_, id };
}
/** Offer whose agreement fields are mutated and whose id is recomputed, so only the field guard (not the id check) can catch it. */
function mutate(offer: PaymentRequirements, patch: Partial<PaymentRequirements["extra"]["agreement"]>, rest: Partial<PaymentRequirements> = {}): PaymentRequirements {
  const agreement = { ...offer.extra.agreement, ...patch };
  const id = agreementIdOf(escrow, CHAIN, {
    payer: agreement.payer, payee: agreement.payee, amount: BigInt(agreement.amount), deadline: agreement.deadline,
    termsHash: agreement.termsHash, salt: agreement.salt, reviewWindow: agreement.reviewWindow, arbiter: agreement.arbiter, verifier: agreement.verifier,
  });
  return { ...offer, ...rest, extra: { ...offer.extra, agreement: { ...agreement, id } } };
}

test("lock offer guard accepts the exact offer (plain and auto-release) and returns the id", () => {
  for (const auto of [false, true]) {
    const { offer, expect_, id } = buildOffer(auto);
    expect(checkLockOffer(offer, expect_).id).toBe(id);
  }
}, 30_000);

test("lock offer guard rejects every mutated field, even when the offer's id is recomputed to match", () => {
  const { offer, expect_ } = buildOffer(false);
  const rejects = (o: PaymentRequirements, msg: string, e = expect_) => expect(() => checkLockOffer(o, e)).toThrow(msg);
  rejects(mutate(offer, { arbiter: attacker }), "arbiter");
  rejects(mutate(offer, { verifier: verifier.address }), "verifier");
  rejects(mutate(offer, { verifier: attacker }), "verifier");
  rejects(mutate(offer, { reviewWindow: 71 * 3600 }), "reviewWindow");
  rejects(mutate(offer, { reviewWindow: 72 * 3600 + 1 }), "reviewWindow");
  rejects(mutate(offer, { reviewWindow: 3600 }), "reviewWindow");
  rejects(mutate(offer, { payer: attacker }), "payer");
  rejects(mutate(offer, { payee: attacker }), "payee");
  rejects(mutate(offer, { amount: "6000000" }, { amount: "6000000" }), "amount");
  rejects(mutate(offer, { amount: "6000000" }), "agreement amount");
  rejects(mutate(offer, {}, { amount: "6000000" }), "amount");
  rejects(mutate(offer, { termsHash: salt }), "termsHash");
  rejects(mutate(offer, { deadline: deadline + 11 }), "deadline");
  rejects(mutate(offer, { deadline: deadline - 11 }), "deadline");
  rejects(mutate(offer, {}, { payTo: attacker }), "payTo");
  rejects(mutate(offer, {}, { asset: attacker }), "asset");
  rejects(mutate(offer, {}, { network: "eip155:1" as any }), "network");
  rejects(mutate(offer, {}, { scheme: "upto" as any }), "scheme");
  rejects({ ...offer, extra: { ...offer.extra, agreement: { ...offer.extra.agreement, salt: newSalt() } } }, "agreement id");
  rejects({ ...offer, extra: { ...offer.extra, name: "Other" } }, "token name");
  // expectation side: the pilot's arbiter / the task's window are what the offer is judged against
  rejects(offer, "arbiter", { ...expect_, arbiter: attacker });
  rejects(offer, "reviewWindow", { ...expect_, reviewWindowHours: 24 });
  rejects(offer, "expected review window", { ...expect_, reviewWindowHours: 0 });
  rejects(offer, "verifier", { ...expect_, autoRelease: true, verifier: null });
  rejects(offer, "verifier", { ...expect_, autoRelease: true, verifier: verifier.address });
}, 30_000);

test("lock offer guard: auto-release needs exactly the configured verifier", () => {
  const { offer, expect_ } = buildOffer(true);
  const rejects = (o: PaymentRequirements, msg: string, e = expect_) => expect(() => checkLockOffer(o, e)).toThrow(msg);
  rejects(mutate(offer, { verifier: ZERO_ADDRESS }), "verifier");
  rejects(mutate(offer, { verifier: attacker }), "verifier");
  rejects(offer, "verifier", { ...expect_, verifier: attacker });
  rejects(offer, "verifier", { ...expect_, verifier: null });
  rejects(offer, "verifier", { ...expect_, verifier: ZERO_ADDRESS });
  // task without auto-release must not accept an offer that names a verifier
  rejects(offer, "verifier", { ...expect_, autoRelease: false });
}, 30_000);

test("payment payload round trip still recovers the lock signer", async () => {
  const { offer, expect_, id } = buildOffer(false);
  checkLockOffer(offer, expect_);
  const auth = { from: requester.address, to: escrow, value: "5000000", validAfter: "0", validBefore: "1900000600", nonce: id };
  const td = receiveAuthorizationTypedData(USDG, CHAIN, auth);
  const signature = await requester.signTypedData(td);
  const decoded = decodePaymentHeader(encodePaymentHeader({ x402Version: 2, accepted: offer, payload: { signature, authorization: auth } }));
  expect([decoded.scheme, decoded.network]).toEqual(["sealcove-escrow", "eip155:4663"]);
  expect(await recoverTypedDataAddress({ ...receiveAuthorizationTypedData(USDG, CHAIN, decoded.payload.authorization), signature })).toBe(requester.address);
}, 30_000);

// --- ERC-8004 ---------------------------------------------------------------------------------

test("feedbackFor builds giveFeedback args: sealcove / milestone-paid, atomic USDG value, 6 decimals, proof URL", () => {
  const args = feedbackFor({ agentId: "23001", amountUsdg: "12.5", proofUrl: "https://sealcove.example/#/proof/abc" });
  expect(args).toEqual([23001n, 12_500_000n, 6, "sealcove", "milestone-paid", "https://sealcove.example/#/proof/abc", "", `0x${"00".repeat(32)}`]);
  expect(() => feedbackFor({ agentId: "1", amountUsdg: "0", proofUrl: "" })).toThrow("positive");
  expect(() => feedbackFor({ agentId: "-1", amountUsdg: "1", proofUrl: "" })).toThrow("agentId");
  expect(() => feedbackFor({ agentId: "1.5", amountUsdg: "1", proofUrl: "" })).toThrow("agentId");
  expect(parseAgentId((1n << 256n) - 1n)).toBe((1n << 256n) - 1n);
  expect(() => parseAgentId(1n << 256n)).toThrow("range");
  expect(REPUTATION_REGISTRY_ABI.some((x) => x.type === "function" && x.name === "giveFeedback")).toBe(true);
  expect(ERC8004.reputationRegistry).toBe("0x8004BAa17C55a88189AE136b182e5fdA19dE9b63");
}, 30_000);

test("agent control check: owner or agent wallet; unknown ids and zero wallets control nothing", async () => {
  const owner = getAddress("0x2B5B35AC5A2d5c1224337BA86bf3816AbEe69da3");
  const wallet = getAddress("0x966e04B0CD0131AEDC59c53B3f8A3B826434CE92");
  const client = (agents: Record<string, { owner: Address; wallet: Address }>) => ({
    readContract: async (a: any) => {
      expect(a.address).toBe(ERC8004.identityRegistry);
      expect(a.abi).toBe(IDENTITY_REGISTRY_ABI);
      const row = agents[String(a.args[0])];
      if (a.functionName === "ownerOf") {
        if (!row) throw new Error("ERC721NonexistentToken");
        return row.owner;
      }
      if (a.functionName === "getAgentWallet") return row ? row.wallet : ZERO_ADDRESS;
      throw new Error("unexpected " + a.functionName);
    },
  }) as any;
  const c = client({ "7": { owner, wallet }, "8": { owner, wallet: ZERO_ADDRESS } });
  expect(await agentControllers(c, "7")).toEqual([owner, wallet]);
  expect(await agentControllers(c, "8")).toEqual([owner]);
  expect(await agentControllers(c, "9")).toEqual([]);
  expect(await controlsAgent(c, "7", wallet)).toBe(true);
  expect(await controlsAgent(c, "7", owner)).toBe(true);
  expect(await controlsAgent(c, "7", attacker)).toBe(false);
  expect(await controlsAgent(c, "8", ZERO_ADDRESS)).toBe(false);
  expect(await controlsAgent(c, "9", owner)).toBe(false);
}, 30_000);

test("vectors cross-checked with the Solidity suite (test_vectorsMatchViem) and the contract ABI", async () => {
  const at = "0x1111111111111111111111111111111111111111" as const;
  const p = {
    payer: "0x2222222222222222222222222222222222222222", payee: "0x3333333333333333333333333333333333333333",
    amount: 5_000_000n, deadline: 1_797_000_000,
    termsHash: ("0x" + "ab".repeat(32)) as `0x${string}`, salt: ("0x" + "cd".repeat(32)) as `0x${string}`,
    reviewWindow: 259_200, arbiter: "0x4444444444444444444444444444444444444444", verifier: "0x5555555555555555555555555555555555555555",
  } as const;
  const receipt = ("0x" + "ef".repeat(32)) as `0x${string}`;
  const id = agreementIdOf(at, 4663, p);
  expect(id).toBe("0x338909494394085ac9bed63085b58b96cd6ddccb8d80d2b82a40ee405ee6da6c");
  const vb = 1_797_100_000n;
  expect(hashTypedData(releaseTypedData(4663, at, id, p.payee, receipt, vb) as any)).toBe("0x6d928ca0df05911039b1f78768192cf0983b7a8793c2d4e0ef5cbd7972ef6267");
  expect(hashTypedData(deliverTypedData(4663, at, id, receipt, vb) as any)).toBe("0xe3eb19eb097dcddcea1f433b5382ae87941b4c96aa13877535b5cbe6c23d0ffd");
  expect(hashTypedData(disputeTypedData(4663, at, id, receipt, vb) as any)).toBe("0x01e6a682c4af30140cad784e65be8139200c02eb9a81596985235f36baa4a267");
  expect(hashTypedData(attestTypedData(4663, at, id, receipt, vb) as any)).toBe("0xf70a72878bccffae346ae5b4b6e3adc7f09e89a252fc095783698be4fd1acbcb");
  expect(hashTypedData(resolveTypedData(4663, at, id, 3_000_000n, vb) as any)).toBe("0x2a9f8d559b34a4308e34f3556ba716da12edca77ebf263579b02b813ae029e44");

  const { toFunctionSelector, toEventSelector } = await import("viem");
  const json = JSON.parse(await Bun.file(new URL("../../../contracts/abi/SealCoveEscrow.json", import.meta.url).pathname).text());
  const contract: any[] = Array.isArray(json) ? json : json.abi;
  const key = (i: any) => (i.type === "function" ? toFunctionSelector(i) : i.type === "event" ? toEventSelector(i) : `error:${i.name}(${i.inputs.map((x: any) => x.type).join(",")})`);
  const sel = (items: readonly any[]) => new Set(items.filter((i) => ["function", "event", "error"].includes(i.type)).map((i) => i.type + key(i)));
  const a = sel(contract);
  const b = sel(ESCROW_ABI);
  expect([...a].filter((x) => !b.has(x))).toEqual([]);
  expect([...b].filter((x) => !a.has(x))).toEqual([]);
}, 30_000);

test("lock offer guard rejects arbiter == payer/payee and verifier == payee (the escrow reverts these)", () => {
  const { offer, expect_ } = buildOffer(true);
  expect(() => checkLockOffer(mutate(offer, { arbiter: requester.address }), { ...expect_, arbiter: requester.address })).toThrow("arbiter");
  expect(() => checkLockOffer(mutate(offer, { arbiter: worker.address }), { ...expect_, arbiter: worker.address })).toThrow("arbiter");
  expect(() => checkLockOffer(mutate(offer, { verifier: worker.address }), { ...expect_, verifier: worker.address })).toThrow("verifier");
}, 30_000);
