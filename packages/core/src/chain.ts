import { defineChain, formatUnits, parseUnits, type Chain } from "viem";
import type { Hex } from "./bytes.ts";

export const CHAIN_ID = 4663;
export const NETWORK = "eip155:4663" as const;
export const DEFAULT_RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
export const EXPLORER_URL = "https://robinhoodchain.blockscout.com";

export const USDG: { address: Hex; name: string; version: string; decimals: number } = {
  address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  name: "Global Dollar",
  version: "1",
  decimals: 6,
};

export const ERC8004 = {
  identityRegistry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" as Hex,
  reputationRegistry: "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63" as Hex,
};

export const PILOT = {
  capUsdg: "50",
  minMilestoneUsdg: "0.5",
  maxMilestones: 5,
  minDeadlineHours: 1,
  maxDeadlineHours: 720,
  reviewWindowDefaultHours: 72,
  reviewWindowMinHours: 1,
  reviewWindowMaxHours: 336,
  arbiterTimeoutDays: 14,
  maxOpenTasksPerWallet: 5,
  maxDeliveriesPerMilestone: 3,
  lockAuthorizationSeconds: 600,
};

export function robinhoodChain(rpcUrl: string = DEFAULT_RPC_URL): Chain {
  return defineChain({
    id: CHAIN_ID,
    name: "Robinhood Chain",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    blockExplorers: { default: { name: "Blockscout", url: EXPLORER_URL } },
  });
}

export const parseUsdg = (v: string): bigint => parseUnits(v, USDG.decimals);
export const formatUsdg = (v: bigint): string => formatUnits(v, USDG.decimals);
export const txUrl = (tx: string, explorer: string = EXPLORER_URL): string => `${explorer}/tx/${tx}`;
export const addressUrl = (a: string, explorer: string = EXPLORER_URL): string => `${explorer}/address/${a}`;
