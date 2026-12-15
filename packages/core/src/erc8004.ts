import { getAddress, isAddressEqual, parseAbi, type Address, type PublicClient } from "viem";
import { type Hex, isHex } from "./bytes.ts";
import { ERC8004, USDG, parseUsdg } from "./chain.ts";
import { ZERO_ADDRESS } from "./escrow.ts";

/*
 * ERC-8004 registries on Robinhood Chain (4663). Verified read-only against mainnet:
 *   Identity   0x8004A169FB4a3325136EB29fA0ceB6D2e539a432  EIP-1967 proxy -> 0x7274e874ca62410a93bd8bf61c69d8045e399c02
 *   Reputation 0x8004BAa17C55a88189AE136b182e5fdA19dE9b63  EIP-1967 proxy -> 0x16e0fa7f7c56b9a767e34b192b51f921be31da34
 * How: implementation resolved from storage slot 0x3608…2bbc, every selector below found in the implementation bytecode
 * (getAgentWallet's 0x00339509 as the PUSH3 form 62339509), then each read confirmed with `cast call`:
 *   Identity.getVersion() = "2.0.0", name() = "AgentIdentity", symbol() = "AGENT",
 *   Identity.ownerOf(1) = 0x2B5B…9da3, Identity.getAgentWallet(1) = 0x2B5B…9da3 (0x0 for an unknown id),
 *   Identity.tokenURI(1) = a URL, Identity.ownerOf(99999999) reverts ERC721NonexistentToken(uint256),
 *   Reputation.getVersion() = "2.0.0", Reputation.getIdentityRegistry() = the Identity address above,
 *   Reputation.getClients(1) = [], Reputation.getSummary needs a non-empty clientAddresses ("clientAddresses required").
 *   Reputation.giveFeedback(uint256,int128,uint8,string,string,string,string,bytes32) simulated with eth_call:
 *     succeeds from an unrelated sender, reverts "Self-feedback not allowed" from the agent's owner,
 *     reverts ERC721NonexistentToken for an unknown agent id.
 *   A real mainnet NewFeedback log (topic0 0x6a4a6174…febc) has 4 topics — agentId, clientAddress, keccak(tag1) — matching the
 *   indexed layout of the event declared below.
 * Functions NOT included because they were not exercised: register*, setAgentURI, setAgentWallet, revokeFeedback, appendResponse.
 */

export const IDENTITY_REGISTRY_ABI = parseAbi([
  "function getVersion() view returns (string)",
  "function ownerOf(uint256 agentId) view returns (address)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "function tokenURI(uint256 agentId) view returns (string)",
]);

export const REPUTATION_REGISTRY_ABI = parseAbi([
  "function getVersion() view returns (string)",
  "function getIdentityRegistry() view returns (address)",
  "function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)",
  "function getClients(uint256 agentId) view returns (address[])",
  "function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)",
  "event NewFeedback(uint256 indexed agentId, address indexed clientAddress, uint64 feedbackIndex, int128 value, uint8 valueDecimals, string indexed indexedTag1, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)",
]);

export const FEEDBACK_TAG1 = "sealcove";
export const FEEDBACK_TAG2 = "milestone-paid";
const MAX_UINT256 = (1n << 256n) - 1n;

/** Parses an ERC-8004 agent id (a uint256 token id) from the decimal string the API carries. */
export function parseAgentId(agentId: string | bigint): bigint {
  if (typeof agentId === "bigint") {
    if (agentId < 0n || agentId > MAX_UINT256) throw new Error("agentId out of range");
    return agentId;
  }
  if (!/^\d{1,78}$/.test(agentId)) throw new Error("agentId must be a decimal integer");
  const n = BigInt(agentId);
  if (n > MAX_UINT256) throw new Error("agentId out of range");
  return n;
}

export const isAgentId = (v: unknown): v is string => {
  if (typeof v !== "string") return false;
  try {
    parseAgentId(v);
    return true;
  } catch {
    return false;
  }
};

export interface FeedbackMilestone {
  /** The worker's verified ERC-8004 agent id. */
  agentId: string | bigint;
  /** What the milestone paid the worker, as a decimal USDG string. */
  amountUsdg: string;
  /** Public proof URL of the task; recorded as the feedback `endpoint`. */
  proofUrl: string;
}

export type GiveFeedbackArgs = readonly [
  agentId: bigint,
  value: bigint,
  valueDecimals: number,
  tag1: string,
  tag2: string,
  endpoint: string,
  feedbackURI: string,
  feedbackHash: Hex,
];

/** Arguments for `ReputationRegistry.giveFeedback` for one paid milestone: value = USDG atomic units, 6 decimals. */
export function feedbackFor(m: FeedbackMilestone): GiveFeedbackArgs {
  const value = parseUsdg(m.amountUsdg);
  if (value <= 0n) throw new Error("feedback value must be positive");
  return [
    parseAgentId(m.agentId),
    value,
    USDG.decimals,
    FEEDBACK_TAG1,
    FEEDBACK_TAG2,
    m.proofUrl,
    "",
    `0x${"00".repeat(32)}`,
  ];
}

/** The `writeContract`/`simulateContract` request for a paid milestone's feedback. */
export function feedbackCall(m: FeedbackMilestone, reputationRegistry: Address = ERC8004.reputationRegistry) {
  return {
    address: reputationRegistry,
    abi: REPUTATION_REGISTRY_ABI,
    functionName: "giveFeedback" as const,
    args: feedbackFor(m),
  };
}

/** Wallets that control an agent id: the token owner and the registered agent wallet (zero address when none). */
export async function agentControllers(
  client: Pick<PublicClient, "readContract">,
  agentId: string | bigint,
  identityRegistry: Address = ERC8004.identityRegistry,
): Promise<Address[]> {
  const id = parseAgentId(agentId);
  let owner: Address;
  try {
    owner = await client.readContract({ address: identityRegistry, abi: IDENTITY_REGISTRY_ABI, functionName: "ownerOf", args: [id] });
  } catch {
    return []; // unknown agent id: ownerOf reverts ERC721NonexistentToken
  }
  const wallet = await client
    .readContract({ address: identityRegistry, abi: IDENTITY_REGISTRY_ABI, functionName: "getAgentWallet", args: [id] })
    .catch(() => ZERO_ADDRESS);
  const out = [getAddress(owner)];
  if (isHex(wallet, 20) && !isAddressEqual(wallet, ZERO_ADDRESS) && !isAddressEqual(wallet, owner)) out.push(getAddress(wallet));
  return out;
}

/** True when `wallet` owns the agent id or is its registered agent wallet. */
export async function controlsAgent(
  client: Pick<PublicClient, "readContract">,
  agentId: string | bigint,
  wallet: Address,
  identityRegistry: Address = ERC8004.identityRegistry,
): Promise<boolean> {
  const controllers = await agentControllers(client, agentId, identityRegistry);
  return controllers.some((c) => isAddressEqual(c, wallet));
}
