/**
 * Fallback chain for scripts/ops/rehearse-cutover.sh when the mainnet fork is unreachable: anvil (chain id 4663) with the
 * dev MockUSDG ("Global Dollar") from scripts/dev/dev-chain.ts. Prints nothing but writes the addresses to the JSON file
 * given as the second argument, then stays up until SIGTERM/SIGINT.
 *
 *   bun scripts/ops/rehearse-mock-chain.ts <port> <out.json>
 */
import { startDevChain } from "../dev/dev-chain.ts";

const port = Number(process.argv[2]);
const out = process.argv[3];
if (!Number.isInteger(port) || port <= 0 || !out) {
  console.error("usage: bun scripts/ops/rehearse-mock-chain.ts <port> <out.json>");
  process.exit(2);
}

const chain = await startDevChain({ port });
await Bun.write(
  out,
  JSON.stringify({
    rpcUrl: chain.rpcUrl,
    usdg: chain.usdg,
    identityRegistry: chain.identityRegistry,
    reputationRegistry: chain.reputationRegistry,
  }),
);
const stop = async () => {
  await chain.stop();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
await chain.exited;
