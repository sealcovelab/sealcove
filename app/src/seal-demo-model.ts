/** The landing page's sealing demo: the same sealing and commitment code as the app, with throwaway keys. */
import {
  SEAL_PREFIX_V2,
  commitmentOf,
  deriveSealingKeys,
  fromBase64,
  fromUtf8,
  keyId,
  newSalt,
  openBoxAnyText,
  randomHex,
  sealTo,
  termsHashOf,
  toBase64,
  toBase64Url,
  utf8,
  type Hex,
  type SealingKeys,
} from "@sealcove/core";

/** The app derives keys from a wallet signature; the demo feeds the same derivation random bytes. */
export const throwawayKeys = (): SealingKeys => deriveSealingKeys(randomHex(65), `0x${"0".repeat(40)}`);

export function sealDemo(summary: string, details: string, agent: SealingKeys, salt: Hex = newSalt()): { commitment: Hex; termsHash: Hex; box: string; opened: string } {
  const brief = {
    v: 1 as const,
    summary,
    spec: details,
    acceptance: "",
    verifier: null,
    milestones: [{ title: "Report", amountUsdg: "12" }],
    deadlineHours: 48,
    reviewWindowHours: 72,
    autoRelease: false,
    attachments: [],
    salt,
  };
  const box = sealTo(JSON.stringify(brief), { pub: agent.x25519.pub, pqPub: agent.pq.publicKey });
  const commitment = commitmentOf(brief);
  return { commitment, termsHash: termsHashOf(commitment), box, opened: (JSON.parse(openBoxAnyText(box, agent)) as typeof brief).spec };
}

interface BoxFields {
  to: Hex;
  ct: string;
}
const unpack = (box: string): BoxFields => JSON.parse(fromUtf8(fromBase64(box.slice(SEAL_PREFIX_V2.length)))) as BoxFields;
const pack = (fields: BoxFields): string => SEAL_PREFIX_V2 + toBase64Url(utf8(JSON.stringify(fields)));

function failure(box: string, keys: SealingKeys): string | null {
  try {
    openBoxAnyText(box, keys);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Someone else relabels the box as theirs and tries their own key. Returns why it failed, or null if it opened. */
export const openAsStranger = (box: string, stranger: SealingKeys): string | null => failure(pack({ ...unpack(box), to: keyId(stranger.pq.publicKey) }), stranger);

/** The rightful agent opens a box in which one bit of the ciphertext was changed on the way. */
export function openTampered(box: string, agent: SealingKeys): string | null {
  const fields = unpack(box);
  const ct = fromBase64(fields.ct);
  ct[0] = ct[0]! ^ 1;
  return failure(pack({ ...fields, ct: toBase64(ct) }), agent);
}
