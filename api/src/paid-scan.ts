/**
 * The contract scan as a plain x402 v2 resource: `exact` scheme, EIP-3009 `TransferWithAuthorization`, so any x402
 * client can buy it with no account. The order is verify, scan, settle: a scan that does not finish is not charged.
 */
import { getAddress, isAddressEqual } from "viem";
import {
  NETWORK,
  PAYMENT_HEADER,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  X402_VERSION,
  decodePaymentHeader,
  encodePaymentRequired,
  encodePaymentResponse,
  type DecodedPayment,
  type PaymentRequired,
  type PaymentRequirements,
} from "@sealcove/core";
import { ChainCheckError, type TransferParams } from "./chain.ts";
import { HttpError, json } from "./http.ts";
import type { Deps } from "./model.ts";
import { withRelayBudget } from "./relay-budget.ts";
import type { createScanner } from "./scanner.ts";

type ExactRequirements = PaymentRequirements<{ name: string; version: string }>;

const MAX_HEADER_CHARS = 8 * 1024;
/** An authorization must outlive the slowest scan and the transaction after it. */
const MIN_REMAINING_SECONDS = 150;
const DESCRIPTION = "Static analysis of a contract verified on Sourcify: proxy, owner, privileged functions and Slither findings. Not an audit.";

export function createPaidScan(d: Deps, scanner: ReturnType<typeof createScanner>, x402: { payTo: `0x${string}`; scanPrice: bigint }) {
  const inFlight = new Set<string>();

  return async (req: Request, value: string): Promise<Response> => {
    const address = scanner.parse(value);
    const offer: ExactRequirements = {
      scheme: "exact",
      network: NETWORK,
      amount: x402.scanPrice.toString(),
      asset: d.config.usdg.address,
      payTo: x402.payTo,
      maxTimeoutSeconds: 300,
      extra: { name: d.config.usdg.name, version: d.config.usdg.version },
    };
    const refuse = (error: string): never => {
      const required: PaymentRequired<ExactRequirements["extra"]> = {
        x402Version: X402_VERSION,
        error,
        resource: { url: `${d.config.publicUrl}/api/x402/scan/${address}`, description: DESCRIPTION, mimeType: "application/json" },
        accepts: [offer],
      };
      throw new HttpError(402, error, { [PAYMENT_REQUIRED_HEADER]: encodePaymentRequired(required) }, required);
    };

    const header = req.headers.get(PAYMENT_HEADER);
    if (!header) return refuse("payment required");
    if (header.length > MAX_HEADER_CHARS) throw new HttpError(413, "payment header too large");
    let payment: DecodedPayment;
    try {
      payment = decodePaymentHeader(header);
    } catch (e) {
      return refuse((e as Error).message);
    }
    const a = payment.payload.authorization;
    const now = BigInt(d.now());
    if (payment.scheme !== "exact") refuse("payment scheme must be exact");
    if (!isAddressEqual(a.to, offer.payTo)) refuse(`payment to must be ${offer.payTo}`);
    if (BigInt(a.value) !== x402.scanPrice) refuse(`payment value must be ${offer.amount}`);
    if (BigInt(a.validBefore) < now + BigInt(MIN_REMAINING_SECONDS)) refuse(`payment validBefore must be at least ${MIN_REMAINING_SECONDS} s from now`);
    if (!/^0x[0-9a-fA-F]{130}$/.test(payment.payload.signature)) refuse("payment signature must be a 65-byte ECDSA signature");

    const transfer: TransferParams = { ...a, signature: payment.payload.signature };
    const payer = getAddress(a.from);
    // One authorization buys one scan: a second request with it waits for nothing and is turned away.
    const key = `${payer}:${a.nonce.toLowerCase()}`;
    if (inFlight.has(key)) throw new HttpError(409, "this payment is already being processed");
    inFlight.add(key);
    try {
      const usdg = async <T>(send: () => Promise<T>): Promise<T> => {
        try {
          return await send();
        } catch (e) {
          if (e instanceof ChainCheckError) return refuse(e.message);
          throw e;
        }
      };
      await usdg(() => d.chain.checkTransfer(transfer));
      const scan = await scanner.report(address);
      if (scan.status === "unverified") throw new HttpError(422, "this contract's source is not verified on Sourcify; nothing was charged");
      if (scan.status !== "done" || scan.report.analyzerError) throw new HttpError(503, "the scan did not finish; nothing was charged");
      // A client that gave up gets no report, so it is not charged for one.
      if (req.signal.aborted) throw new HttpError(503, "the request was cancelled; nothing was charged");
      const tx = await usdg(() => withRelayBudget(d, payer, () => d.chain.transfer(transfer)));
      return json(scan, 200, {
        "cache-control": "no-store",
        [PAYMENT_RESPONSE_HEADER]: encodePaymentResponse({ success: true, transaction: tx, network: NETWORK, payer }),
      });
    } finally {
      inFlight.delete(key);
    }
  };
}
