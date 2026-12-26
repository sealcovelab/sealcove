// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SealCoveEscrow} from "../src/SealCoveEscrow.sol";
import {MockUSDG} from "../src/MockUSDG.sol";
import {Sigs} from "./Helpers.sol";

/// Drives the escrow with arbitrary sequences of legitimate and illegitimate actions on a growing set of agreements
/// and records every rule violation in `violations` (a revert inside a handler would be silently discarded by the
/// invariant runner, so nothing here asserts).
///
/// Rules checked after every single action:
///  - a call that reverts changes neither statuses nor balances;
///  - a status never leaves a final status, and only moves along Locked -> Delivered -> Disputed -> final;
///  - funds leave the escrow exactly when an agreement becomes final, exactly `amount`, split between the two
///    parties of that agreement and nobody else;
///  - the fixed terms of an agreement (parties, amount, deadline, termsHash, window, arbiter, verifier) never change;
///  - calls by non-parties or with signatures of the wrong key never succeed.
contract EscrowHandler is Sigs {
    SealCoveEscrow public immutable escrow;
    MockUSDG public immutable usdg;

    address public immutable owner;
    address public immutable relayer;
    address public immutable stranger;
    uint256 public constant PAYER_KEY = 0xA11CE;
    uint256 public constant PAYEE_KEY = 0xB0B;
    address public immutable payer;
    address public immutable payee;
    uint256[2] public arbiterKeys = [uint256(0xA2B17E21), uint256(0xA2B17E22)];
    uint256[2] public verifierKeys = [uint256(0xFE21F1E21), uint256(0xFE21F1E22)];
    address[2] public arbiters;
    address[2] public verifiers;
    uint256 public constant MAX_AGREEMENTS = 10;

    bytes32[] internal _ids;
    mapping(bytes32 => uint256) public ghostPaid; // total that left the escrow for this agreement
    mapping(bytes32 => uint256) public finalizations; // times it became final
    mapping(bytes32 => bytes32) internal _terms; // hash of the fixed terms at lock time
    uint256 public violations;
    uint256 public minted;
    uint256 public clock;
    mapping(string => uint256) public ok; // successful calls per action, for coverage reporting

    constructor(SealCoveEscrow escrow_, MockUSDG usdg_, address owner_) {
        escrow = escrow_;
        usdg = usdg_;
        owner = owner_;
        relayer = makeAddr("relayer");
        stranger = makeAddr("stranger");
        payer = vm.addr(PAYER_KEY);
        payee = vm.addr(PAYEE_KEY);
        for (uint256 i; i < 2; i++) {
            arbiters[i] = vm.addr(arbiterKeys[i]);
            verifiers[i] = vm.addr(verifierKeys[i]);
        }
        minted = 10_000e6;
        usdg_.mint(payer, minted);
        clock = block.timestamp;
    }

    // ------------------------------------------------------------------ views for the invariants

    function count() external view returns (uint256) {
        return _ids.length;
    }

    function idAt(uint256 i) external view returns (bytes32) {
        return _ids[i];
    }

    // ------------------------------------------------------------------ plumbing

    modifier tick() {
        vm.warp(clock);
        _;
    }

    uint256 internal constant _LOCKED = 1 << uint8(SealCoveEscrow.Status.Locked);
    uint256 internal constant _DELIVERED = 1 << uint8(SealCoveEscrow.Status.Delivered);
    uint256 internal constant _DISPUTED = 1 << uint8(SealCoveEscrow.Status.Disputed);

    /// Picks an agreement whose status is in `mask` (so most calls are meaningful); one call in five takes any
    /// agreement, which exercises the wrong-state reverts.
    function _pick(uint256 seed, uint256 mask) internal view returns (bool found, bytes32 id) {
        uint256 n = _ids.length;
        if (n == 0) return (false, 0);
        uint256 start = seed % n;
        if ((seed >> 128) % 5 != 0) {
            for (uint256 k; k < n; k++) {
                bytes32 cand = _ids[(start + k) % n];
                if (mask & (1 << uint8(_agreement(escrow, cand).status)) != 0) return (true, cand);
            }
        }
        return (true, _ids[start]);
    }

    /// 0 = acts directly as the right party, 1 = relays a valid signature, 2 = wrong caller / wrong key.
    function _kind(uint256 mode) internal pure returns (uint256) {
        uint256 m = mode % 8;
        return m < 3 ? 0 : (m < 6 ? 1 : 2);
    }

    function _fixedTerms(SealCoveEscrow.Agreement memory a) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(a.payer, a.payee, a.amount, a.deadline, a.termsHash, a.reviewWindow, a.arbiter, a.verifier)
        );
    }

    function _isLive(SealCoveEscrow.Status s) internal pure returns (bool) {
        return s >= SealCoveEscrow.Status.Locked && s <= SealCoveEscrow.Status.Disputed;
    }

    function _legal(SealCoveEscrow.Status from, SealCoveEscrow.Status to) internal pure virtual returns (bool) {
        if (from == to) return from == SealCoveEscrow.Status.Delivered; // only a redelivery is a no-change success
        if (from == SealCoveEscrow.Status.Locked) {
            return to == SealCoveEscrow.Status.Delivered || to == SealCoveEscrow.Status.Released
                || to == SealCoveEscrow.Status.Refunded;
        }
        if (from == SealCoveEscrow.Status.Delivered) {
            return to == SealCoveEscrow.Status.Disputed || to == SealCoveEscrow.Status.Released
                || to == SealCoveEscrow.Status.Refunded;
        }
        if (from == SealCoveEscrow.Status.Disputed) {
            return to == SealCoveEscrow.Status.Released || to == SealCoveEscrow.Status.Refunded
                || to == SealCoveEscrow.Status.Split;
        }
        return false;
    }

    function _flag(bool bad) internal {
        if (bad) violations++;
    }

    struct Snap {
        SealCoveEscrow.Agreement a;
        uint256 escrowBal;
        uint256 payerBal;
        uint256 payeeBal;
    }

    function _snap(bytes32 id) internal view returns (Snap memory s) {
        s.a = _agreement(escrow, id);
        s.escrowBal = usdg.balanceOf(address(escrow));
        s.payerBal = usdg.balanceOf(payer);
        s.payeeBal = usdg.balanceOf(payee);
    }

    /// Fires one call and checks every rule against the before/after snapshot.
    function _attempt(string memory name, bytes32 id, address caller, bytes memory data, bool mustFail) internal {
        Snap memory s0 = _snap(id);
        vm.prank(caller);
        (bool success,) = address(escrow).call(data);
        _check(name, id, s0, _snap(id), success, mustFail);
    }

    function _check(string memory name, bytes32 id, Snap memory s0, Snap memory s1, bool success, bool mustFail)
        internal
    {
        // nothing is created or lost
        _flag(s1.escrowBal + s1.payerBal + s1.payeeBal != s0.escrowBal + s0.payerBal + s0.payeeBal);
        if (s0.a.status != SealCoveEscrow.Status.None) {
            _flag(_fixedTerms(s0.a) != _fixedTerms(s1.a));
            _flag(_terms[id] != _fixedTerms(s1.a));
        }
        bool moved = s1.escrowBal != s0.escrowBal || s1.payerBal != s0.payerBal || s1.payeeBal != s0.payeeBal;

        if (!success) {
            _flag(s1.a.status != s0.a.status || moved);
            return;
        }
        _flag(mustFail);
        if (!_legal(s0.a.status, s1.a.status)) {
            _flag(true);
            return;
        }
        ok[name]++;
        if (_isLive(s0.a.status) && s1.a.status >= SealCoveEscrow.Status.Released) {
            _checkPayout(id, s0, s1);
        } else {
            _flag(moved);
        }
    }

    function _checkPayout(bytes32 id, Snap memory s0, Snap memory s1) internal {
        uint256 amount = s0.a.amount;
        _flag(s1.escrowBal + amount != s0.escrowBal);
        if (s1.payerBal < s0.payerBal || s1.payeeBal < s0.payeeBal) {
            _flag(true); // a party lost money on a payout; a plain subtraction would revert and hide it
            return;
        }
        uint256 toPayer = s1.payerBal - s0.payerBal;
        uint256 toPayee = s1.payeeBal - s0.payeeBal;
        _flag(toPayer + toPayee != amount);
        SealCoveEscrow.Status st = s1.a.status;
        if (st == SealCoveEscrow.Status.Released) _flag(toPayee != amount);
        if (st == SealCoveEscrow.Status.Refunded) _flag(toPayer != amount);
        if (st == SealCoveEscrow.Status.Split) _flag(toPayer == 0 || toPayee == 0);
        ghostPaid[id] += amount;
        finalizations[id]++;
    }

    // ------------------------------------------------------------------ actions

    function lock(uint256 amountSeed, uint256 windowSeed, uint256 deadlineSeed, uint256 verifierMode) public tick {
        if (_ids.length >= MAX_AGREEMENTS) return;
        SealCoveEscrow.LockParams memory p = SealCoveEscrow.LockParams({
            payer: payer,
            payee: payee,
            amount: bound(amountSeed, 1, 50e6),
            deadline: uint64(block.timestamp + bound(deadlineSeed, 1 hours, 20 days)),
            termsHash: keccak256("terms"),
            salt: bytes32(_ids.length + 1),
            reviewWindow: uint32(bound(windowSeed, 1 hours, 14 days)),
            arbiter: escrow.arbiter(),
            verifier: verifierMode % 2 == 0 ? address(0) : escrow.verifier()
        });
        bytes32 id = _idOf(address(escrow), p);
        uint256 validBefore = block.timestamp + 600;
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(PAYER_KEY, _receiveDigest(usdg, payer, address(escrow), p.amount, validBefore, id));
        uint256 esc0 = usdg.balanceOf(address(escrow));
        uint256 payer0 = usdg.balanceOf(payer);
        vm.prank(relayer);
        try escrow.lock(p, 0, validBefore, v, r, s) returns (bytes32 got) {
            _flag(got != id);
            _flag(usdg.balanceOf(address(escrow)) != esc0 + p.amount);
            _flag(usdg.balanceOf(payer) != payer0 - p.amount);
            _ids.push(id);
            SealCoveEscrow.Agreement memory a = _agreement(escrow, id);
            _terms[id] = _fixedTerms(a);
            _flag(a.status != SealCoveEscrow.Status.Locked);
            ok["lock"]++;
        } catch {
            // every parameter above is valid, so a failing lock is a bug
            _flag(true);
        }
    }

    function deliver(uint256 idSeed, uint256 receiptSeed, uint256 mode) public tick {
        (bool found, bytes32 id) = _pick(idSeed, _LOCKED | _DELIVERED);
        if (!found) return;
        bytes32 receipt = keccak256(abi.encode(id, receiptSeed % 3)); // few distinct receipts: replays are exercised
        uint256 kind = _kind(mode);
        if (kind == 0) {
            _attempt("deliver", id, payee, abi.encodeCall(escrow.deliver, (id, receipt)), false);
        } else if (kind == 1) {
            bytes memory sig = _sig(PAYEE_KEY, _deliverDigest(address(escrow), id, receipt));
            _attempt("deliverWithSig", id, relayer, abi.encodeCall(escrow.deliverWithSig, (id, receipt, FAR, sig)), false);
        } else if (mode % 2 == 0) {
            _attempt("deliver(stranger)", id, stranger, abi.encodeCall(escrow.deliver, (id, receipt)), true);
        } else {
            bytes memory sig = _sig(PAYER_KEY, _deliverDigest(address(escrow), id, receipt));
            _attempt(
                "deliverWithSig(wrong key)", id, relayer, abi.encodeCall(escrow.deliverWithSig, (id, receipt, FAR, sig)), true
            );
        }
    }

    function dispute(uint256 idSeed, uint256 mode) public tick {
        (bool found, bytes32 id) = _pick(idSeed, _DELIVERED);
        if (!found) return;
        uint256 kind = _kind(mode);
        if (kind == 0) {
            _attempt("dispute", id, payer, abi.encodeCall(escrow.dispute, (id)), false);
        } else if (kind == 1) {
            bytes memory sig = _sig(PAYER_KEY, _disputeDigest(address(escrow), id));
            _attempt("disputeWithSig", id, relayer, abi.encodeCall(escrow.disputeWithSig, (id, FAR, sig)), false);
        } else if (mode % 2 == 0) {
            _attempt("dispute(payee)", id, payee, abi.encodeCall(escrow.dispute, (id)), true);
        } else {
            bytes memory sig = _sig(PAYEE_KEY, _disputeDigest(address(escrow), id));
            _attempt("disputeWithSig(wrong key)", id, relayer, abi.encodeCall(escrow.disputeWithSig, (id, FAR, sig)), true);
        }
    }

    function claim(uint256 idSeed, uint256 callerSeed) public tick {
        (bool found, bytes32 id) = _pick(idSeed, _DELIVERED);
        if (!found) return;
        address caller = callerSeed % 3 == 0 ? payee : (callerSeed % 3 == 1 ? stranger : payer);
        _attempt("claim", id, caller, abi.encodeCall(escrow.claim, (id)), false);
    }

    function release(uint256 idSeed, uint256 mode) public tick {
        (bool found, bytes32 id) = _pick(idSeed, _LOCKED | _DELIVERED | _DISPUTED);
        if (!found) return;
        uint256 kind = _kind(mode);
        if (kind == 0) {
            _attempt("release", id, payer, abi.encodeCall(escrow.release, (id)), false);
        } else if (kind == 1) {
            bytes memory sig = _sig(PAYER_KEY, _releaseDigest(address(escrow), id, payee));
            _attempt("releaseWithSig", id, relayer, abi.encodeCall(escrow.releaseWithSig, (id, FAR, sig)), false);
        } else if (mode % 2 == 0) {
            _attempt("release(payee)", id, payee, abi.encodeCall(escrow.release, (id)), true);
        } else {
            bytes memory sig = _sig(PAYEE_KEY, _releaseDigest(address(escrow), id, payee));
            _attempt("releaseWithSig(wrong key)", id, relayer, abi.encodeCall(escrow.releaseWithSig, (id, FAR, sig)), true);
        }
    }

    function attest(uint256 idSeed, uint256 mode) public tick {
        (bool found, bytes32 id) = _pick(idSeed, _DELIVERED);
        if (!found) return;
        SealCoveEscrow.Agreement memory a = _agreement(escrow, id);
        uint256 kind = _kind(mode);
        uint256 key = _keyOf(a.verifier);
        if (key == 0) key = verifierKeys[0]; // agreement without a verifier: any signature must fail
        bool noVerifier = a.verifier == address(0);
        if (kind != 2) {
            bytes memory sig = _sig(key, _attestDigest(address(escrow), id, a.receiptHash));
            bytes memory data = abi.encodeCall(escrow.releaseWithAttestation, (id, a.receiptHash, FAR, sig));
            _attempt("attest", id, relayer, data, noVerifier);
        } else if (mode % 2 == 0) {
            // a receipt that is not the stored one
            bytes32 other = keccak256(abi.encode(a.receiptHash, "other"));
            bytes memory sig = _sig(key, _attestDigest(address(escrow), id, other));
            bytes memory data = abi.encodeCall(escrow.releaseWithAttestation, (id, other, FAR, sig));
            _attempt("attest(other receipt)", id, relayer, data, true);
        } else {
            bytes memory sig = _sig(PAYEE_KEY, _attestDigest(address(escrow), id, a.receiptHash));
            bytes memory data = abi.encodeCall(escrow.releaseWithAttestation, (id, a.receiptHash, FAR, sig));
            _attempt("attest(wrong key)", id, relayer, data, true);
        }
    }

    function resolve(uint256 idSeed, uint256 splitSeed, uint256 mode) public tick {
        (bool found, bytes32 id) = _pick(idSeed, _DISPUTED);
        if (!found) return;
        SealCoveEscrow.Agreement memory a = _agreement(escrow, id);
        uint256 toPayee = _split(a.amount, splitSeed);
        bool over = toPayee > a.amount;
        uint256 kind = _kind(mode);
        if (kind == 0) {
            _attempt("resolve", id, a.arbiter, abi.encodeCall(escrow.resolve, (id, toPayee)), over);
        } else if (kind == 1) {
            bytes memory sig = _sig(_keyOf(a.arbiter), _resolveDigest(address(escrow), id, toPayee));
            _attempt("resolveWithSig", id, relayer, abi.encodeCall(escrow.resolveWithSig, (id, toPayee, FAR, sig)), over);
        } else if (mode % 3 == 0) {
            // the arbiter currently on duty may differ from the agreement's snapshot
            address current = escrow.arbiter();
            bytes memory data = abi.encodeCall(escrow.resolve, (id, toPayee));
            _attempt("resolve(current arbiter)", id, current, data, current != a.arbiter || over);
        } else if (mode % 3 == 1) {
            _attempt("resolve(payer)", id, payer, abi.encodeCall(escrow.resolve, (id, toPayee)), true);
        } else {
            bytes memory sig = _sig(PAYER_KEY, _resolveDigest(address(escrow), id, toPayee));
            bytes memory data = abi.encodeCall(escrow.resolveWithSig, (id, toPayee, FAR, sig));
            _attempt("resolveWithSig(wrong key)", id, relayer, data, true);
        }
    }

    function expire(uint256 idSeed) public tick {
        (bool found, bytes32 id) = _pick(idSeed, _DISPUTED);
        if (!found) return;
        _attempt("expireDispute", id, stranger, abi.encodeCall(escrow.expireDispute, (id)), false);
    }

    function refund(uint256 idSeed) public tick {
        (bool found, bytes32 id) = _pick(idSeed, _LOCKED);
        if (!found) return;
        _attempt("refund", id, stranger, abi.encodeCall(escrow.refund, (id)), false);
    }

    function returnToPayer(uint256 idSeed, uint256 mode) public tick {
        (bool found, bytes32 id) = _pick(idSeed, _LOCKED | _DELIVERED | _DISPUTED);
        if (!found) return;
        if (mode % 8 == 0) {
            _attempt("returnToPayer(payer)", id, payer, abi.encodeCall(escrow.returnToPayer, (id)), true);
        } else {
            _attempt("returnToPayer", id, payee, abi.encodeCall(escrow.returnToPayer, (id)), false);
        }
    }

    /// Mostly valid splits, with the extremes over-represented and an occasional overpayment.
    function _split(uint256 amount, uint256 seed) internal pure returns (uint256) {
        uint256 pick = seed % 8;
        if (pick == 0) return 0;
        if (pick == 1) return amount;
        if (pick == 2) return amount + 1;
        return (seed >> 8) % (amount + 1);
    }

    // ------------------------------------------------------------------ environment

    function warp(uint256 seed) public {
        // mostly small steps so deadlines and windows stay in play; now and then a long jump
        uint256 kind = seed % 8;
        uint256 dt = kind < 4 ? (seed >> 8) % 2 hours : (kind < 7 ? (seed >> 8) % 1 days : (seed >> 8) % 9 days);
        clock += dt;
    }

    /// Jumps exactly onto (or one second before) a boundary of one agreement.
    function warpToBoundary(uint256 idSeed, uint256 kind) public {
        kind = kind % 6;
        // review-window ends matter for Delivered, deadlines for Locked/Delivered, the arbiter timeout for Disputed
        (bool found, bytes32 id) = _pick(idSeed, kind < 2 ? _DELIVERED : (kind < 4 ? _LOCKED | _DELIVERED : _DISPUTED));
        if (!found) return;
        SealCoveEscrow.Agreement memory a = _agreement(escrow, id);
        uint256 base;
        if (kind < 2) base = a.reviewEnds;
        else if (kind < 4) base = a.deadline;
        else if (a.disputedAt != 0) base = uint256(a.disputedAt) + 14 days;
        if (base == 0) return;
        uint256 target = kind % 2 == 0 ? base - 1 : base;
        if (target > clock) clock = target;
    }

    function rotateArbiter(uint256 i) public tick {
        vm.prank(owner);
        escrow.setArbiter(arbiters[i % 2]);
    }

    function rotateVerifier(uint256 mode) public tick {
        vm.prank(owner);
        escrow.setVerifier(mode % 3 == 0 ? address(0) : verifiers[mode % 2]);
    }

    // ------------------------------------------------------------------ driver

    uint256 public constant STEPS_PER_CALL = 8;

    /// One fuzzer call runs a short random program: mostly the action that fits the status of a random agreement
    /// (so agreements actually travel Locked -> Delivered -> Disputed -> final), plus time moves, rotations,
    /// new locks and now and then a completely arbitrary (usually illegal) action.
    function drive(uint256 seed) external {
        for (uint256 i; i < STEPS_PER_CALL; i++) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            _step(seed);
        }
    }

    function _step(uint256 s) internal virtual {
        uint256 r = s % 100;
        uint256 n = _ids.length;
        if (n == 0 || r < 12) {
            lock(s >> 8, s >> 24, s >> 40, s >> 56);
        } else if (r < 22) {
            warp(s >> 8);
        } else if (r < 31) {
            warpToBoundary(s >> 8, s >> 40);
        } else if (r < 33) {
            rotateArbiter(s >> 8);
        } else if (r < 35) {
            rotateVerifier(s >> 8);
        } else {
            uint256 idx = (s >> 8) % n;
            uint256 action = _choose(_agreement(escrow, _ids[idx]).status, s >> 24);
            _dispatch(action, idx, s >> 48, s >> 100);
        }
    }

    /// Actions: 0 deliver, 1 dispute, 2 claim, 3 release, 4 attest, 5 resolve, 6 expire, 7 refund, 8 returnToPayer.
    function _choose(SealCoveEscrow.Status st, uint256 r) internal pure returns (uint256) {
        if (r % 6 == 0) return (r >> 8) % 9; // anything at all
        r >>= 16;
        if (st == SealCoveEscrow.Status.Locked) {
            uint8[6] memory t = [0, 0, 0, 3, 8, 7];
            return t[r % 6];
        }
        if (st == SealCoveEscrow.Status.Delivered) {
            uint8[10] memory t = [1, 1, 2, 2, 3, 4, 4, 0, 8, 1];
            return t[r % 10];
        }
        if (st == SealCoveEscrow.Status.Disputed) {
            uint8[6] memory t = [5, 5, 5, 6, 3, 8];
            return t[r % 6];
        }
        return r % 9;
    }

    function _dispatch(uint256 action, uint256 idx, uint256 mode, uint256 seed2) internal {
        if (action == 0) deliver(idx, seed2, mode);
        else if (action == 1) dispute(idx, mode);
        else if (action == 2) claim(idx, seed2);
        else if (action == 3) release(idx, mode);
        else if (action == 4) attest(idx, mode);
        else if (action == 5) resolve(idx, seed2, mode);
        else if (action == 6) expire(idx);
        else if (action == 7) refund(idx);
        else returnToPayer(idx, mode);
    }

    function _keyOf(address who) internal view returns (uint256) {
        for (uint256 i; i < 2; i++) {
            if (who == arbiters[i]) return arbiterKeys[i];
            if (who == verifiers[i]) return verifierKeys[i];
        }
        return 0;
    }
}

contract SealCoveEscrowInvariantTest is Test {
    MockUSDG usdg;
    SealCoveEscrow escrow;
    EscrowHandler handler;
    address owner = makeAddr("owner");

    /// The contract and the handler under test: the v2.2 suite overrides it.
    function _deploy(address arbiter0, address verifier0) internal virtual {
        escrow = new SealCoveEscrow(address(usdg), 50e6, owner, arbiter0, verifier0);
        handler = new EscrowHandler(escrow, usdg, owner);
    }

    function setUp() public {
        vm.chainId(4663);
        vm.warp(1_790_000_000);
        usdg = new MockUSDG();
        _deploy(vm.addr(0xA2B17E21), vm.addr(0xFE21F1E21));

        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = handler.drive.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// The escrow holds exactly the sum of the amounts that are still locked, delivered or disputed.
    function invariant_balanceEqualsLiveAmounts() public view {
        uint256 live;
        uint256 n = handler.count();
        for (uint256 i; i < n; i++) {
            (,, uint128 amount,, SealCoveEscrow.Status st,,,,,,,) = escrow.agreements(handler.idAt(i));
            if (st >= SealCoveEscrow.Status.Locked && st <= SealCoveEscrow.Status.Disputed) live += amount;
        }
        assertEq(usdg.balanceOf(address(escrow)), live);
    }

    /// Every final agreement paid out exactly its amount, once; live ones paid nothing.
    function invariant_everyAgreementPaysOutExactlyOnce() public view {
        uint256 n = handler.count();
        for (uint256 i; i < n; i++) {
            bytes32 id = handler.idAt(i);
            (,, uint128 amount,, SealCoveEscrow.Status st,,,,,,,) = escrow.agreements(id);
            if (st >= SealCoveEscrow.Status.Released) {
                assertEq(handler.ghostPaid(id), amount);
                assertEq(handler.finalizations(id), 1);
            } else {
                assertEq(handler.ghostPaid(id), 0);
                assertEq(handler.finalizations(id), 0);
            }
        }
    }

    /// Payer + payee + escrow always hold the whole minted supply; nobody else ever receives anything.
    function invariant_onlyThePartiesAreEverPaid() public view {
        assertEq(
            usdg.balanceOf(handler.payer()) + usdg.balanceOf(handler.payee()) + usdg.balanceOf(address(escrow)),
            handler.minted()
        );
        assertEq(usdg.totalSupply(), handler.minted());
        assertEq(usdg.balanceOf(owner), 0);
        assertEq(usdg.balanceOf(handler.relayer()), 0);
        assertEq(usdg.balanceOf(handler.stranger()), 0);
        assertEq(usdg.balanceOf(handler.arbiters(0)) + usdg.balanceOf(handler.arbiters(1)), 0);
        assertEq(usdg.balanceOf(handler.verifiers(0)) + usdg.balanceOf(handler.verifiers(1)), 0);
    }

    /// No rule violation was recorded by the handler (see EscrowHandler).
    function invariant_noRuleViolations() public view {
        assertEq(handler.violations(), 0);
    }
}
