import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { gcm } from "@noble/ciphers/aes.js";
import { ml_kem768_x25519 } from "@noble/post-quantum/hybrid.js";
import {
  type Hex,
  concat,
  fromBase64,
  fromHex,
  fromUtf8,
  random,
  sha256Hex,
  toBase64,
  toBase64Url,
  toHex,
  utf8,
  isHex,
} from "./bytes.ts";

export const SEAL_PREFIX = "sealcove-seal:v1|";
export const SEAL_ALG = "X25519-HKDF-SHA256-AES256GCM";

export interface SealingKey {
  privateKey: Uint8Array;
  publicKey: Hex;
  keyId: Hex;
}

interface BoxJson {
  v: 1;
  alg: typeof SEAL_ALG;
  to: Hex;
  epk: Hex;
  iv: Hex;
  ct: string;
}

/** The exact text every wallet signs once to unlock its sealing key. */
export function sealingMessage(address: string): string {
  return [
    "SeaLCove sealing key (v1)",
    "",
    "Sign this only inside the SeaLCove app or your own agent.",
    "It unlocks the briefs and deliveries sealed to this wallet.",
    "It does not send a transaction or cost anything.",
    "",
    `Wallet: ${address.toLowerCase()}`,
  ].join("\n");
}

export function sealingKeyFromPrivate(privateKey: Uint8Array): SealingKey {
  const publicKey = toHex(x25519.getPublicKey(privateKey));
  return { privateKey, publicKey, keyId: keyId(publicKey) };
}

export function deriveSealingKey(signature: Hex, address: string): SealingKey {
  if (!isHex(signature) || signature.length < 132) throw new Error("sealing signature must be a hex signature");
  const priv = hkdf(sha256, fromHex(signature), utf8("sealcove-sealing-key:v1"), utf8(address.toLowerCase()), 32);
  return sealingKeyFromPrivate(priv);
}

export const keyId = (publicKey: Hex): Hex => sha256Hex(fromHex(publicKey));

function deriveAeadKey(shared: Uint8Array, epk: Uint8Array, recipient: Uint8Array): Uint8Array {
  return hkdf(sha256, shared, concat(epk, recipient), utf8("sealcove-seal:v1"), 32);
}

export function seal(plaintext: string | Uint8Array, recipientPublicKey: Hex): string {
  if (!isHex(recipientPublicKey, 32)) throw new Error("recipient key must be a 32-byte X25519 public key");
  const recipient = fromHex(recipientPublicKey);
  const eph = x25519.utils.randomSecretKey();
  const epk = x25519.getPublicKey(eph);
  const shared = x25519.getSharedSecret(eph, recipient);
  const key = deriveAeadKey(shared, epk, recipient);
  const iv = random(12);
  const to = keyId(recipientPublicKey);
  const pt = typeof plaintext === "string" ? utf8(plaintext) : plaintext;
  const ct = gcm(key, iv, utf8(SEAL_PREFIX + to)).encrypt(pt);
  const json: BoxJson = { v: 1, alg: SEAL_ALG, to, epk: toHex(epk), iv: toHex(iv), ct: toBase64(ct) };
  return SEAL_PREFIX + toBase64Url(utf8(JSON.stringify(json)));
}

function parseBox(box: string): BoxJson {
  if (typeof box !== "string" || !box.startsWith(SEAL_PREFIX)) throw new Error("not a sealcove v1 box");
  let json: BoxJson;
  try {
    json = JSON.parse(fromUtf8(fromBase64(box.slice(SEAL_PREFIX.length))));
  } catch {
    throw new Error("malformed box");
  }
  if (
    json?.v !== 1 ||
    json.alg !== SEAL_ALG ||
    !isHex(json.to, 32) ||
    !isHex(json.epk, 32) ||
    !isHex(json.iv, 12) ||
    typeof json.ct !== "string"
  ) {
    throw new Error("malformed box");
  }
  return json;
}

/** Key id of the recipient a v1 or v2 box is sealed to (v2: the id of the PQ key). Throws on a malformed box. */
export function boxTo(box: string): Hex {
  return boxVersion(box) === 1 ? parseBox(box).to : parseBoxV2(box).to;
}

export const boxHash = (box: string): Hex => sha256Hex(box);

export function openBox(box: string, key: SealingKey): Uint8Array {
  const json = parseBox(box);
  if (json.to.toLowerCase() !== key.keyId.toLowerCase()) throw new Error("box is sealed to a different key");
  const epk = fromHex(json.epk);
  const shared = x25519.getSharedSecret(key.privateKey, epk);
  const aead = deriveAeadKey(shared, epk, fromHex(key.publicKey));
  try {
    return gcm(aead, fromHex(json.iv), utf8(SEAL_PREFIX + json.to)).decrypt(fromBase64(json.ct));
  } catch {
    throw new Error("box failed to decrypt");
  }
}

export const openBoxText = (box: string, key: SealingKey): string => fromUtf8(openBox(box, key));

// ---------------------------------------------------------------------------------------------
// v2: post-quantum sealing. X-Wing (ML-KEM-768 + X25519) KEM, HKDF-SHA256, AES-256-GCM.
// v1 above is untouched: existing boxes stay readable and `deriveSealingKey` keeps its derivation.
// ---------------------------------------------------------------------------------------------

export const SEAL_PREFIX_V2 = "sealcove-seal:v2|";
export const SEAL_ALG_V2 = "XWING-HKDF-SHA256-AES256GCM";

/** The X25519 half is the exact v1 key (so v1 boxes open); the PQ half is an X-Wing keypair. */
export interface SealingKeys {
  x25519: { priv: Uint8Array; pub: Hex };
  /** `secretKey` is the 32-byte X-Wing seed, `publicKey` the 1216-byte encapsulation key. */
  pq: { secretKey: Uint8Array; publicKey: Hex };
  /** With a recovery secret: the signature-only keys, kept so boxes sealed before it was turned on still open. */
  previous?: SealingKeys;
}

export interface SealRecipient {
  /** X25519 public key (v1). */
  pub: Hex;
  /** X-Wing public key (v2). When present the box is v2. */
  pqPub?: Hex;
}

interface BoxJsonV2 {
  v: 2;
  alg: typeof SEAL_ALG_V2;
  to: Hex;
  kem: string;
  iv: Hex;
  ct: string;
}

const XWING = ml_kem768_x25519;

const SECRET_BYTES = 32;

function keysFrom(x25519Key: SealingKey, pqSeed: Uint8Array): SealingKeys {
  const pq = XWING.keygen(pqSeed);
  return {
    x25519: { priv: x25519Key.privateKey, pub: x25519Key.publicKey },
    pq: { secretKey: pq.secretKey, publicKey: toHex(pq.publicKey) },
  };
}

/**
 * One wallet signature of `sealingMessage(address)` yields both the v1 X25519 key and the v2 X-Wing key.
 * `secret` (32 random bytes the owner keeps, see `formatRecoveryCode`) is mixed into both, so the signature alone no
 * longer derives them; the signature-only keys stay reachable as `previous`.
 */
export function deriveSealingKeys(signature: Hex, address: string, secret?: Uint8Array): SealingKeys {
  const who = utf8(address.toLowerCase());
  const v1 = deriveSealingKey(signature, address);
  const plain = keysFrom(v1, hkdf(sha256, fromHex(signature), utf8("sealcove-seal-v2"), who, 32));
  if (!secret) return plain;
  if (secret.length !== SECRET_BYTES) throw new Error("a recovery secret is 32 bytes");
  const mixed = concat(fromHex(signature), secret);
  const own = sealingKeyFromPrivate(hkdf(sha256, mixed, utf8("sealcove-sealing-key:v3"), who, 32));
  return { ...keysFrom(own, hkdf(sha256, mixed, utf8("sealcove-seal-v3"), who, 32)), previous: plain };
}

export const newSealingSecret = (): Uint8Array => random(SECRET_BYTES);

/** The secret as its owner writes it down: hex in groups, with a checksum so that a typo is caught, not used. */
export function formatRecoveryCode(bytes: Uint8Array): string {
  if (bytes.length !== SECRET_BYTES) throw new Error("a recovery secret is 32 bytes");
  const hex = toHex(bytes).slice(2) + sha256Hex(bytes).slice(2, 10);
  return `seal-${hex.match(/.{8}/g)!.join("-")}`;
}

export function parseRecoveryCode(code: string): Uint8Array {
  const hex = code.trim().toLowerCase().replace(/^seal/, "").replace(/[\s-]/g, "");
  if (!/^[0-9a-f]{72}$/.test(hex)) throw new Error("that is not a SeaLCove recovery code");
  const secret = fromHex(`0x${hex.slice(0, 64)}`);
  if (sha256Hex(secret).slice(2, 10) !== hex.slice(64)) throw new Error("the recovery code has a typo: its checksum does not match");
  return secret;
}

const aadV2 = (to: Hex): Uint8Array => utf8(`${SEAL_PREFIX_V2}${SEAL_ALG_V2}|${to.toLowerCase()}`);

function deriveAeadKeyV2(shared: Uint8Array, kem: Uint8Array, recipient: Uint8Array): Uint8Array {
  return hkdf(sha256, shared, concat(kem, recipient), utf8("sealcove-seal:v2"), 32);
}

function sealV2(plaintext: string | Uint8Array, pqPub: Hex): string {
  if (!isHex(pqPub, XWING.lengths.publicKey!)) throw new Error("recipient PQ key must be a 1216-byte X-Wing public key");
  const recipient = fromHex(pqPub);
  const { cipherText, sharedSecret } = XWING.encapsulate(recipient);
  const key = deriveAeadKeyV2(sharedSecret, cipherText, recipient);
  const iv = random(12);
  const to = keyId(pqPub);
  const pt = typeof plaintext === "string" ? utf8(plaintext) : plaintext;
  const ct = gcm(key, iv, aadV2(to)).encrypt(pt);
  const json: BoxJsonV2 = { v: 2, alg: SEAL_ALG_V2, to, kem: toBase64(cipherText), iv: toHex(iv), ct: toBase64(ct) };
  return SEAL_PREFIX_V2 + toBase64Url(utf8(JSON.stringify(json)));
}

/** Seals to the recipient's PQ key when it has one (v2), otherwise to its X25519 key (v1). */
export function sealTo(plaintext: string | Uint8Array, recipient: SealRecipient): string {
  return recipient.pqPub ? sealV2(plaintext, recipient.pqPub) : seal(plaintext, recipient.pub);
}

function parseBoxV2(box: string): BoxJsonV2 {
  let json: BoxJsonV2;
  try {
    json = JSON.parse(fromUtf8(fromBase64(box.slice(SEAL_PREFIX_V2.length))));
  } catch {
    throw new Error("malformed box");
  }
  if (
    json?.v !== 2 ||
    json.alg !== SEAL_ALG_V2 ||
    !isHex(json.to, 32) ||
    typeof json.kem !== "string" ||
    !isHex(json.iv, 12) ||
    typeof json.ct !== "string"
  ) {
    throw new Error("malformed box");
  }
  return json;
}

function boxVersion(box: string): 1 | 2 {
  if (typeof box === "string") {
    if (box.startsWith(SEAL_PREFIX)) return 1;
    if (box.startsWith(SEAL_PREFIX_V2)) return 2;
  }
  throw new Error("not a sealcove box");
}

/** Opens a v1 or v2 box with the matching half of `keys`, or of `keys.previous` for a box sealed before the secret. */
export function openBoxAny(box: string, keys: SealingKeys): Uint8Array {
  if (keys.previous) {
    const to = boxTo(box).toLowerCase();
    if (to !== keyId(keys.pq.publicKey) && to !== keyId(keys.x25519.pub)) return openBoxAny(box, keys.previous);
  }
  if (boxVersion(box) === 1) return openBox(box, sealingKeyFromPrivate(keys.x25519.priv));
  const json = parseBoxV2(box);
  if (json.to.toLowerCase() !== keyId(keys.pq.publicKey)) throw new Error("box is sealed to a different key");
  const kem = fromBase64(json.kem);
  if (kem.length !== XWING.lengths.cipherText) throw new Error("malformed box");
  try {
    const shared = XWING.decapsulate(kem, keys.pq.secretKey);
    const aead = deriveAeadKeyV2(shared, kem, fromHex(keys.pq.publicKey));
    return gcm(aead, fromHex(json.iv), aadV2(json.to)).decrypt(fromBase64(json.ct));
  } catch {
    throw new Error("box failed to decrypt");
  }
}

export const openBoxAnyText = (box: string, keys: SealingKeys): string => fromUtf8(openBoxAny(box, keys));
