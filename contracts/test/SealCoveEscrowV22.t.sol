// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {SealCoveEscrow} from "../src/SealCoveEscrow.sol";
import {SealCoveEscrowV22} from "../src/SealCoveEscrowV22.sol";
import {MockUSDG} from "../src/MockUSDG.sol";
import {MockWallet, Reenterer, TestToken} from "./Helpers.sol";
import {SealCoveEscrowTest} from "./SealCoveEscrow.t.sol";
import {EscrowHandler, SealCoveEscrowInvariantTest} from "./SealCoveEscrow.invariant.t.sol";

/// A contract payee that signs (ERC-1271) and tries to get back in while it is being paid.
contract ReentererWallet is Reenterer {
    address public immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        (uint8 v, bytes32 r, bytes32 s) = (uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64]));
        return ecrecover(hash, v, r, s) == signer ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

/// Every v2.1 case runs again here against v2.2 (cast to the v2.1 type, whose ABI it extends), then the cases for
/// mutual settlement.
contract SealCoveEscrowV22Test is SealCoveEscrowTest {
    function _version() internal pure override returns (string memory) {
        return "2.2";
    }

    function _deploy(address token, uint256 cap_, address owner_, address arbiter_, address verifier_)
        internal
        override
        returns (SealCoveEscrow)
    {
        return SealCoveEscrow(address(new SealCoveEscrowV22(token, cap_, owner_, arbiter_, verifier_)));
    }

    /// The agreement id is computed as in v2.1; only the signing domain's version differs.
    function test_vectorsMatchViem() public override {
        address at = 0x1111111111111111111111111111111111111111;
        vm.etch(at, address(escrow).code);
        assertEq(SealCoveEscrow(at).domainSeparator(), _domain(at, "2.2", 4663));
        assertTrue(SealCoveEscrow(at).domainSeparator() != _domain(at, "2.1", 4663));
    }

    // ================================================================== settlement

    function _settleDigest(address esc, bytes32 id, uint256 toPayee, bytes32 receipt, uint256 validBefore)
        internal
        view
        returns (bytes32)
    {
        return _typed(
            esc,
            keccak256(
                abi.encode(
                    keccak256("Settle(bytes32 id,uint256 toPayee,bytes32 receiptHash,uint256 validBefore)"),
                    id,
                    toPayee,
                    receipt,
                    validBefore
                )
            )
        );
    }

    /// Both signatures over what is on chain right now.
    function _offer(bytes32 id, uint256 toPayee) internal view returns (bytes memory a, bytes memory b) {
        bytes32 digest = _settleDigest(address(escrow), id, toPayee, _receiptOf(address(escrow), id), FAR);
        return (_sig(payerKey, digest), _sig(payeeKey, digest));
    }

    function _settle(bytes32 id, uint256 toPayee, uint256 validBefore, bytes memory a, bytes memory b) internal {
        vm.prank(relayer);
        SealCoveEscrowV22(address(escrow)).settle(id, toPayee, validBefore, a, b);
    }

    function _expectSettleRevert(bytes32 id, uint256 toPayee, bytes memory a, bytes memory b, bytes4 err) internal {
        vm.expectRevert(err);
        _settle(id, toPayee, FAR, a, b);
    }

    function _assertDivided(bytes32 id, uint256 toPayee, SealCoveEscrow.Status status) internal view {
        assertEq(uint8(_agreement(escrow, id).status), uint8(status));
        assertEq(usdg.balanceOf(payee), toPayee);
        assertEq(usdg.balanceOf(payer), 1000e6 - toPayee);
        assertEq(usdg.balanceOf(address(escrow)), 0);
    }

    function test_settleWhileLocked() public {
        bytes32 id = _lockDefault();
        (bytes memory a, bytes memory b) = _offer(id, 2e6);
        vm.expectEmit(true, true, true, true);
        emit SealCoveEscrowV22.Settled(id, 2e6, AMOUNT - 2e6);
        _settle(id, 2e6, FAR, a, b);
        _assertDivided(id, 2e6, SPLIT);
    }

    function test_settleWhileDelivered_evenAfterTheReviewWindow() public {
        bytes32 id = _delivered();
        vm.warp(block.timestamp + WINDOW + 1);
        (bytes memory a, bytes memory b) = _offer(id, 3e6);
        _settle(id, 3e6, FAR, a, b);
        _assertDivided(id, 3e6, SPLIT);
    }

    function test_settleADispute_withoutTheArbiter_evenARevokedOne() public {
        bytes32 id = _disputed();
        vm.prank(owner);
        escrow.setRevoked(arbiter, true);
        vm.warp(block.timestamp + 14 days + 1); // past the ruling window too
        (bytes memory a, bytes memory b) = _offer(id, 1);
        _settle(id, 1, FAR, a, b);
        _assertDivided(id, 1, SPLIT);
    }

    function test_settleEverythingToOneSide() public {
        bytes32 id = _delivered();
        (bytes memory a, bytes memory b) = _offer(id, AMOUNT);
        vm.expectEmit(true, true, true, true);
        emit SealCoveEscrow.Released(id, payee, AMOUNT, 5);
        _settle(id, AMOUNT, FAR, a, b);
        _assertDivided(id, AMOUNT, RELEASED);

        bytes32 other = _lockSalt(keccak256("other"));
        (a, b) = _offer(other, 0);
        vm.expectEmit(true, true, true, true);
        emit SealCoveEscrow.Refunded(other, payer, AMOUNT);
        _settle(other, 0, FAR, a, b);
        assertEq(uint8(_agreement(escrow, other).status), uint8(REFUNDED));
    }

    function testFuzz_settleConservesTheAmount(uint256 toPayee) public {
        toPayee = bound(toPayee, 0, AMOUNT);
        bytes32 id = _delivered();
        (bytes memory a, bytes memory b) = _offer(id, toPayee);
        _settle(id, toPayee, FAR, a, b);
        _assertDivided(id, toPayee, toPayee == AMOUNT ? RELEASED : toPayee == 0 ? REFUNDED : SPLIT);
    }

    function test_settleNeedsBothParties() public {
        bytes32 id = _delivered();
        (bytes memory a, bytes memory b) = _offer(id, 4e6);
        bytes32 digest = _settleDigest(address(escrow), id, 4e6, RECEIPT, FAR);
        bytes4 bad = SealCoveEscrow.BadSignature.selector;
        _expectSettleRevert(id, 4e6, a, a, bad); // one side twice
        _expectSettleRevert(id, 4e6, b, b, bad);
        _expectSettleRevert(id, 4e6, b, a, bad); // in each other's place
        _expectSettleRevert(id, 4e6, a, _sig(arbiterKey, digest), bad);
        _expectSettleRevert(id, 4e6, _sig(arbiterKey, digest), b, bad);
        _expectSettleRevert(id, 4e6, a, "", bad);
        _expectSettleRevert(id, AMOUNT, a, b, bad); // another share than the one signed
    }

    function test_settleRejectsMoreThanTheAmount() public {
        bytes32 id = _lockDefault();
        (bytes memory a, bytes memory b) = _offer(id, AMOUNT + 1);
        _expectSettleRevert(id, AMOUNT + 1, a, b, SealCoveEscrow.BadSplit.selector);
    }

    function test_aDeliveryVoidsAnEarlierOffer() public {
        bytes32 id = _lockDefault();
        (bytes memory a, bytes memory b) = _offer(id, 1e6); // signed while nothing was delivered
        _deliver(id, RECEIPT);
        _expectSettleRevert(id, 1e6, a, b, SealCoveEscrow.BadSignature.selector);

        (a, b) = _offer(id, 1e6);
        _deliver(id, RECEIPT2);
        _expectSettleRevert(id, 1e6, a, b, SealCoveEscrow.BadSignature.selector);
    }

    function test_anOfferExpires() public {
        bytes32 id = _delivered();
        uint256 until = block.timestamp + 1 hours;
        bytes32 digest = _settleDigest(address(escrow), id, 1e6, RECEIPT, until);
        (bytes memory a, bytes memory b) = (_sig(payerKey, digest), _sig(payeeKey, digest));
        vm.warp(until + 1);
        vm.expectRevert(SealCoveEscrow.SignatureExpired.selector);
        _settle(id, 1e6, until, a, b);
    }

    function test_settleOnlyALiveAgreement() public {
        bytes32 id = _delivered();
        (bytes memory a, bytes memory b) = _offer(id, 1e6);
        _settle(id, 1e6, FAR, a, b);
        _expectSettleRevert(id, 1e6, a, b, SealCoveEscrow.BadStatus.selector); // twice
        _expectSettleRevert(keccak256("none"), 0, a, b, SealCoveEscrow.UnknownAgreement.selector);
    }

    function test_aV21SignatureSettlesNothing() public {
        bytes32 id = _delivered();
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Settle(bytes32 id,uint256 toPayee,bytes32 receiptHash,uint256 validBefore)"),
                id,
                uint256(1e6),
                RECEIPT,
                FAR
            )
        );
        bytes32 digest =
            keccak256(abi.encodePacked(hex"1901", _domain(address(escrow), "2.1", block.chainid), structHash));
        _expectSettleRevert(id, 1e6, _sig(payerKey, digest), _sig(payeeKey, digest), SealCoveEscrow.BadSignature.selector);
    }

    function test_settleWithAContractWalletPayee() public {
        MockWallet wallet = new MockWallet(payee);
        bytes32 id = _lockP(_p(address(wallet), AMOUNT, _deadline(), keccak256("w")));
        bytes32 digest = _settleDigest(address(escrow), id, 2e6, bytes32(0), FAR);
        _settle(id, 2e6, FAR, _sig(payerKey, digest), _sig(payeeKey, digest));
        assertEq(usdg.balanceOf(address(wallet)), 2e6);
    }

    function test_settlePayoutCannotBeReentered() public {
        TestToken tok = new TestToken();
        SealCoveEscrow e = _deploy(address(tok), 50e6, owner, arbiter, verifier);
        tok.mint(payer, 100e6);
        ReentererWallet att = new ReentererWallet(payee);

        SealCoveEscrow.LockParams memory p1 = _p(address(att), AMOUNT, _deadline(), keccak256("1"));
        SealCoveEscrow.LockParams memory p2 = _p(address(att), AMOUNT, _deadline(), keccak256("2"));
        bytes32 id1 = _idOf(address(e), p1);
        bytes32 id2 = _idOf(address(e), p2);
        e.lock(p1, 0, block.timestamp + 600, 0, bytes32(0), bytes32(0));
        e.lock(p2, 0, block.timestamp + 600, 0, bytes32(0), bytes32(0));

        // while being paid for the first agreement it tries a second, fully signed settlement and a give-up
        bytes32 d2 = _settleDigest(address(e), id2, 1e6, bytes32(0), FAR);
        bytes[] memory attacks = new bytes[](2);
        attacks[0] = abi.encodeCall(SealCoveEscrowV22.settle, (id2, 1e6, FAR, _sig(payerKey, d2), _sig(payeeKey, d2)));
        attacks[1] = abi.encodeCall(e.returnToPayer, (id2));
        att.arm(address(e), attacks);

        bytes32 d1 = _settleDigest(address(e), id1, 2e6, bytes32(0), FAR);
        SealCoveEscrowV22(address(e)).settle(id1, 2e6, FAR, _sig(payerKey, d1), _sig(payeeKey, d1));
        assertEq(att.attempts(), 2);
        assertEq(att.successes(), 0);
        assertEq(uint8(_agreement(e, id1).status), uint8(SPLIT));
        assertEq(uint8(_agreement(e, id2).status), uint8(LOCKED));
        assertEq(tok.balanceOf(address(e)), AMOUNT);
    }
}

/// The v2.1 handler plus settlements, so the same invariants are checked with the new exit in the mix.
contract EscrowHandlerV22 is EscrowHandler {
    constructor(SealCoveEscrow escrow_, MockUSDG usdg_, address owner_) EscrowHandler(escrow_, usdg_, owner_) {}

    function _version() internal pure override returns (string memory) {
        return "2.2";
    }

    /// A settlement takes a live agreement straight to Split, from any of the three live states.
    function _legal(SealCoveEscrow.Status from, SealCoveEscrow.Status to) internal pure override returns (bool) {
        if (to == SealCoveEscrow.Status.Split && _isLive(from)) return true;
        return super._legal(from, to);
    }

    function _step(uint256 s) internal override {
        if (_ids.length != 0 && s % 9 == 0) settle(s >> 8, s >> 40, s >> 72);
        else super._step(s);
    }

    /// Modes: mostly a good offer; sometimes one side signs twice, or the offer names a receipt that is not on chain.
    function settle(uint256 idSeed, uint256 shareSeed, uint256 mode) public tick {
        (bool found, bytes32 id) = _pick(idSeed, _LOCKED | _DELIVERED | _DISPUTED);
        if (!found) return;
        SealCoveEscrow.Agreement memory a = _agreement(escrow, id);
        uint256 share = shareSeed % 4 == 0 ? 0 : shareSeed % 4 == 1 ? a.amount : shareSeed % (uint256(a.amount) + 1);
        uint256 kind = mode % 6;
        bytes32 receipt = kind == 0 ? keccak256("stale") : a.receiptHash;
        bytes32 digest = _typed(
            address(escrow),
            keccak256(
                abi.encode(
                    keccak256("Settle(bytes32 id,uint256 toPayee,bytes32 receiptHash,uint256 validBefore)"),
                    id,
                    share,
                    receipt,
                    FAR
                )
            )
        );
        bytes memory payerSig = _sig(PAYER_KEY, digest);
        bytes memory payeeSig = kind == 1 ? payerSig : _sig(PAYEE_KEY, digest);
        _attempt(
            kind < 2 ? "settle(bad)" : "settle",
            id,
            relayer,
            abi.encodeCall(SealCoveEscrowV22.settle, (id, share, FAR, payerSig, payeeSig)),
            kind < 2
        );
    }
}

contract SealCoveEscrowV22InvariantTest is SealCoveEscrowInvariantTest {
    function _deploy(address arbiter0, address verifier0) internal override {
        escrow = SealCoveEscrow(address(new SealCoveEscrowV22(address(usdg), 50e6, owner, arbiter0, verifier0)));
        handler = new EscrowHandlerV22(escrow, usdg, owner);
    }

    /// The fuzzed sequences really do settle, so the invariants above say something about `settle`.
    function test_theHandlerSettles() public {
        for (uint256 i; i < 40; i++) {
            handler.drive(uint256(keccak256(abi.encode("seed", i))));
        }
        assertGt(handler.ok("settle"), 0);
        assertEq(handler.violations(), 0);
    }
}
