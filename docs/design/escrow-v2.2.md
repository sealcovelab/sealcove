# Escrow v2.2: design proposal

Status: **nothing is deployed**. The live contract is v2.1 (`contracts/src/SealCoveEscrow.sol`), and it has no upgrade path: v2.2 is a new contract at a new address. Section 1 (mutual settlement) is implemented and tested in `contracts/src/SealCoveEscrowV22.sol` (`contracts/test/SealCoveEscrowV22.t.sol` runs every v2.1 case against it too). Sections 2 and 3 are still only design, and no server or client code knows about v2.2.

## What v2.1 cannot do

1. Two parties who agree on a partial payment cannot settle it. The only outcomes without the arbiter are all to the worker (`release`, `claim`, attestation) or all to the requester (`returnToPayer`, `refund`).
2. There is one arbiter at a time: `lock` requires `p.arbiter == arbiter`.
3. A review window cannot be lengthened, except by the worker delivering again (which needs a new receipt and uses one of the three deliveries the server allows).
4. Disputing is free. If the arbiter stays silent for 14 days, `expireDispute` splits 50/50, so a requester can take back half of delivered work by disputing against an absent arbiter.

## 1. Mutual settlement (recommended)

```solidity
function settle(bytes32 id, uint256 toPayee, uint256 validBefore, bytes calldata payerSig, bytes calldata payeeSig) external nonReentrant;
// EIP-712: Settle(bytes32 id,uint256 toPayee,bytes32 receiptHash,uint256 validBefore)
event Settled(bytes32 indexed id, uint256 toPayee, uint256 toPayer);
```

- Allowed while `Locked`, `Delivered` or `Disputed`. Anyone may submit; both signatures are required (EOA or ERC-1271, as elsewhere).
- Bound to `receiptHash` (zero while nothing is delivered): a redelivery voids a pending offer.
- Payout shares the arbiter's path: status becomes `Released`, `Refunded` or `Split`; when one side gets everything it also emits `Released` (with `how = 5`) or `Refunded`. It emits `Settled`, never `Resolved`.
- A signature cannot be revoked before `validBefore`, so clients sign short lifetimes (one hour, as for release).
- Off chain: the first signature is stored by the server and shown to the other side, the second submits. No money moves on one signature.

Why first: it removes the arbiter from every dispute the two sides can solve themselves, and adds no new authority.

## 2. More than one arbiter (recommended)

```solidity
mapping(address => bool) public isArbiter;
function setArbiter(address who, bool allowed) external onlyOwner;
function reassignArbiter(bytes32 id, address next) external onlyOwner; // only when the current one is revoked
```

- `lock` requires `isArbiter[p.arbiter] && !revoked[p.arbiter]`, and the arbiter is neither party.
- The arbiter stays part of the agreement id, so the requester's payment signature commits to it. The worker signs nothing at lock: clients must show the arbiter before delivery, and a worker who does not accept it calls `returnToPayer`.
- The owner is never an arbiter: `setArbiter` rejects `owner`, and `transferOwnership` / `acceptOwnership` reject any allowed arbiter.
- Server and clients pin a list instead of one address; each arbiter registers its own sealing keys.

Only useful once there is a second person willing to rule. It changes nothing for users until then.

## 3. Review extension by the worker (small, optional)

```solidity
function extendReview(bytes32 id, uint64 newEnds) external;            // msg.sender == payee
function extendReviewWithSig(bytes32 id, uint64 newEnds, uint256 validBefore, bytes calldata signature) external;
// EIP-712: ExtendReview(bytes32 id,uint64 newEnds,bytes32 receiptHash,uint256 validBefore)
```

- Only while `Delivered` and before `reviewEnds`; `newEnds > reviewEnds` and `newEnds <= block.timestamp + MAX_REVIEW`.
- Delays only the worker's own claim, so only the worker's consent matters.
- **Limit:** it helps a cooperative worker who needs more time for requested changes. It does nothing against a worker who wants the window to run out; the requester's protection stays `dispute`, plus the `review_ending` alert.

A pause the requester can trigger alone is rejected: it would let a requester freeze a worker's money.

## 4. Dispute bond (not recommended for v2.2)

A bond needs a second payment authorization at dispute time and a new rule for who keeps it in each outcome: more money paths to get wrong. The abuse only exists while the arbiter is silent, which the `ruling_due` alert addresses, and agreements are capped at 50 USDG. Revisit if disputes against delivered work actually happen.

## Unchanged

USDG only, per-agreement cap, `receiveWithAuthorization` with nonce = agreement id, the owner cannot move funds, final states never change. EIP-712 domain version becomes `"2.2"`, so no v2.1 signature is valid on v2.2.

## Migration

- Cut over only while v2.1 holds no live agreement (the v2 to v2.1 cutover did the same), so the server never drives two escrows. Old agreements stay readable on the explorer.
- The escrow address is pinned by every client: `@sealcove/core`'s shipped deployment constant, SDK and MCP environment variables, and each browser's stored pin. A new release of the packages goes out with the cutover, and web users confirm the new pin.
- Follow the order of `docs/UPGRADE-v2.1.md`: rehearsal, deploy, verify source, cut over, smoke test with small amounts.

## Tests to write before any deployment

(The settle cases and its invariant exist.)

- Settle: wrong or swapped signer, one signature only, replay after redelivery, expired, `toPayee > amount`, each of the three source states, settle on a final state.
- Arbiters: lock with a non-listed, revoked or party arbiter; owner cannot be listed; reassign only from a revoked one.
- Extension: after `reviewEnds`, shorter end, beyond `MAX_REVIEW`, non-payee, stale receipt.
- Invariants (extend `SealCoveEscrow.invariant.t.sol`): contract balance equals the sum of live agreements; every final state paid out exactly `amount`.

## Gates before deploying

1. The findings of the public contract-review bounty, fixed or answered.
2. An independent audit of the v2.2 source. Deploying a new unaudited contract only to add features resets whatever confidence v2.1 has earned.
3. A decision on the cap. It stays at 50 USDG until the audit is done.
