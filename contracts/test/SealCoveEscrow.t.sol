// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {SealCoveEscrow} from "../src/SealCoveEscrow.sol";
import {MockUSDG} from "../src/MockUSDG.sol";
import {
    Sigs,
    MockWallet,
    RevertingWallet,
    ShortReturnWallet,
    AlwaysInvalidWallet,
    ContractPayee,
    TestToken,
    Reenterer
} from "./Helpers.sol";

contract SealCoveEscrowTest is Sigs {
    SealCoveEscrow.Status constant NONE = SealCoveEscrow.Status.None;
    SealCoveEscrow.Status constant LOCKED = SealCoveEscrow.Status.Locked;
    SealCoveEscrow.Status constant DELIVERED = SealCoveEscrow.Status.Delivered;
    SealCoveEscrow.Status constant DISPUTED = SealCoveEscrow.Status.Disputed;
    SealCoveEscrow.Status constant RELEASED = SealCoveEscrow.Status.Released;
    SealCoveEscrow.Status constant REFUNDED = SealCoveEscrow.Status.Refunded;
    SealCoveEscrow.Status constant SPLIT = SealCoveEscrow.Status.Split;

    MockUSDG usdg;
    SealCoveEscrow escrow;

    address owner = makeAddr("owner");
    address relayer = makeAddr("relayer");
    address stranger = makeAddr("stranger");
    uint256 payerKey = 0xA11CE;
    address payer;
    uint256 payeeKey = 0xB0B;
    address payee;
    uint256 arbiterKey = 0xA2B17E2;
    address arbiter;
    uint256 verifierKey = 0xFE21F1E2;
    address verifier;

    uint256 constant AMOUNT = 5e6;
    uint32 constant WINDOW = 3 days;
    bytes32 constant TERMS = keccak256("terms");
    bytes32 constant SALT = keccak256("salt");
    bytes32 constant RECEIPT = keccak256("receipt-1");
    bytes32 constant RECEIPT2 = keccak256("receipt-2");
    bytes32 constant RECEIPT3 = keccak256("receipt-3");

    function setUp() public {
        vm.chainId(4663);
        vm.warp(1_790_000_000);
        payer = vm.addr(payerKey);
        payee = vm.addr(payeeKey);
        arbiter = vm.addr(arbiterKey);
        verifier = vm.addr(verifierKey);
        usdg = new MockUSDG();
        escrow = _deploy(address(usdg), 50e6, owner, arbiter, verifier);
        usdg.mint(payer, 1000e6);
    }

    /// The contract under test: the v2.2 suite overrides it, so every case here also runs against v2.2.
    function _deploy(address token, uint256 cap_, address owner_, address arbiter_, address verifier_)
        internal
        virtual
        returns (SealCoveEscrow)
    {
        return new SealCoveEscrow(token, cap_, owner_, arbiter_, verifier_);
    }

    // ================================================================== helpers

    function _deadline() internal view returns (uint64) {
        return uint64(block.timestamp + 7 days);
    }

    function _p(address payee_, uint256 amount, uint64 deadline, bytes32 salt)
        internal
        view
        returns (SealCoveEscrow.LockParams memory)
    {
        return SealCoveEscrow.LockParams({
            payer: payer,
            payee: payee_,
            amount: amount,
            deadline: deadline,
            termsHash: TERMS,
            salt: salt,
            reviewWindow: WINDOW,
            arbiter: arbiter,
            verifier: verifier
        });
    }

    function _authorize(uint256 key, address from, uint256 value, bytes32 nonce)
        internal
        view
        returns (uint256 validBefore, uint8 v, bytes32 r, bytes32 s)
    {
        validBefore = block.timestamp + 600;
        (v, r, s) = vm.sign(key, _receiveDigest(usdg, from, address(escrow), value, validBefore, nonce));
    }

    function _lockP(SealCoveEscrow.LockParams memory p) internal returns (bytes32 id) {
        id = _idOf(address(escrow), p);
        (uint256 vb, uint8 v, bytes32 r, bytes32 s) = _authorize(payerKey, p.payer, p.amount, id);
        vm.prank(relayer);
        bytes32 got = escrow.lock(p, 0, vb, v, r, s);
        assertEq(got, id);
    }

    function _lockDefault() internal returns (bytes32) {
        return _lockP(_p(payee, AMOUNT, _deadline(), SALT));
    }

    function _lockSalt(bytes32 salt) internal returns (bytes32) {
        return _lockP(_p(payee, AMOUNT, _deadline(), salt));
    }

    function _expectLockRevert(SealCoveEscrow.LockParams memory p, bytes4 err) internal {
        bytes32 id = _idOf(address(escrow), p);
        (uint256 vb, uint8 v, bytes32 r, bytes32 s) = _authorize(payerKey, p.payer, p.amount, id);
        vm.expectRevert(err);
        escrow.lock(p, 0, vb, v, r, s);
    }

    function _deliver(bytes32 id, bytes32 receipt) internal {
        vm.prank(payee);
        escrow.deliver(id, receipt);
    }

    function _deliverSig(bytes32 id, bytes32 receipt) internal {
        bytes memory sig = _sig(payeeKey, _deliverDigest(address(escrow), id, receipt));
        vm.prank(relayer);
        escrow.deliverWithSig(id, receipt, FAR, sig);
    }

    function _delivered() internal returns (bytes32 id) {
        id = _lockDefault();
        _deliver(id, RECEIPT);
    }

    function _disputed() internal returns (bytes32 id) {
        id = _delivered();
        vm.prank(payer);
        escrow.dispute(id);
    }

    /// 1 Locked, 2 Delivered, 3 Disputed; each state gets its own salt so they can coexist.
    function _inState(uint8 state) internal returns (bytes32 id) {
        id = _lockSalt(keccak256(abi.encode("state", state)));
        if (state >= 2) _deliver(id, RECEIPT);
        if (state >= 3) {
            vm.prank(payer);
            escrow.dispute(id);
        }
    }

    function _a(bytes32 id) internal view returns (SealCoveEscrow.Agreement memory) {
        return _agreement(escrow, id);
    }

    function _status(bytes32 id) internal view returns (SealCoveEscrow.Status) {
        return _a(id).status;
    }

    function _escrowBal() internal view returns (uint256) {
        return usdg.balanceOf(address(escrow));
    }

    /// Records escrow logs of the next calls and returns them filtered to the escrow.
    function _escrowLogs() internal view returns (Vm.Log[] memory out) {
        Vm.Log[] memory all = vm.getRecordedLogs();
        uint256 n;
        for (uint256 i; i < all.length; i++) {
            if (all[i].emitter == address(escrow)) n++;
        }
        out = new Vm.Log[](n);
        n = 0;
        for (uint256 i; i < all.length; i++) {
            if (all[i].emitter == address(escrow)) out[n++] = all[i];
        }
    }

    // ================================================================== vectors / EIP-712

    function test_constants() public view {
        assertEq(escrow.MAX_DURATION(), 90 days);
        assertEq(escrow.MIN_REVIEW(), 1 hours);
        assertEq(escrow.MAX_REVIEW(), 14 days);
        assertEq(escrow.ARBITER_TIMEOUT(), 14 days);
        assertEq(escrow.usdg(), address(usdg));
        assertEq(escrow.owner(), owner);
        assertEq(escrow.cap(), 50e6);
        assertEq(escrow.arbiter(), arbiter);
        assertEq(escrow.verifier(), verifier);
    }

    /// Vectors produced with viem (`hashTypedData`, `domainSeparator`, abi-encoded id) for escrow 0x11..11, chain 4663.
    function test_vectorsMatchViem() public virtual {
        address at = 0x1111111111111111111111111111111111111111;
        vm.etch(at, address(escrow).code);
        SealCoveEscrow esc = SealCoveEscrow(at);
        SealCoveEscrow.LockParams memory p = SealCoveEscrow.LockParams({
            payer: 0x2222222222222222222222222222222222222222,
            payee: 0x3333333333333333333333333333333333333333,
            amount: 5_000_000,
            deadline: 1_797_000_000,
            termsHash: bytes32(0xabababababababababababababababababababababababababababababababab),
            salt: bytes32(0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd),
            reviewWindow: 259_200,
            arbiter: 0x4444444444444444444444444444444444444444,
            verifier: 0x5555555555555555555555555555555555555555
        });
        bytes32 receipt = 0xefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef;

        bytes32 domain = 0x9bb90f74f7a23e4a65228fe251183479ed04bd1e5a468a5ea68fbd98c7b43b7b;
        uint256 vb = 1_797_100_000;
        bytes32 id = 0x338909494394085ac9bed63085b58b96cd6ddccb8d80d2b82a40ee405ee6da6c;
        assertEq(esc.domainSeparator(), domain);
        assertEq(_domain(at, "2.1", 4663), domain);
        assertEq(esc.agreementId(p), id);
        assertEq(_idOf(at, p), id);

        assertEq(
            _releaseDigest(at, id, p.payee, receipt, vb),
            0x6d928ca0df05911039b1f78768192cf0983b7a8793c2d4e0ef5cbd7972ef6267
        );
        assertEq(
            _deliverDigest(at, id, receipt, vb), 0xe3eb19eb097dcddcea1f433b5382ae87941b4c96aa13877535b5cbe6c23d0ffd
        );
        assertEq(
            _disputeDigest(at, id, receipt, vb), 0x01e6a682c4af30140cad784e65be8139200c02eb9a81596985235f36baa4a267
        );
        assertEq(
            _attestDigest(at, id, receipt, vb), 0xf70a72878bccffae346ae5b4b6e3adc7f09e89a252fc095783698be4fd1acbcb
        );
        assertEq(
            _resolveDigest(at, id, 3_000_000, vb), 0x2a9f8d559b34a4308e34f3556ba716da12edca77ebf263579b02b813ae029e44
        );
    }

    function test_agreementIdMatchesIndependentEncoding() public view {
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        assertEq(escrow.agreementId(p), _idOf(address(escrow), p));
        // every field is part of the id
        SealCoveEscrow.LockParams memory q = _p(payee, AMOUNT, _deadline(), SALT);
        q.reviewWindow += 1;
        assertTrue(escrow.agreementId(q) != escrow.agreementId(p));
        q = _p(payee, AMOUNT, _deadline(), SALT);
        q.arbiter = stranger;
        assertTrue(escrow.agreementId(q) != escrow.agreementId(p));
        q = _p(payee, AMOUNT, _deadline(), SALT);
        q.verifier = address(0);
        assertTrue(escrow.agreementId(q) != escrow.agreementId(p));
    }

    function test_signaturesAreBoundToDomainVersionAndChain() public {
        bytes32 id = _lockDefault();
        bytes32 structHash = keccak256(abi.encode(keccak256("Release(bytes32 id,address payee)"), id, payee));
        // v1 domain (version "1")
        bytes32 v1Digest = keccak256(abi.encodePacked(hex"1901", _domain(address(escrow), "1", 4663), structHash));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, _sig(payerKey, v1Digest));
        // other chain
        bytes32 otherChain = keccak256(abi.encodePacked(hex"1901", _domain(address(escrow), "2", 1), structHash));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, _sig(payerKey, otherChain));
        // other verifying contract
        bytes32 otherEscrow = keccak256(abi.encodePacked(hex"1901", _domain(relayer, "2", 4663), structHash));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, _sig(payerKey, otherEscrow));
        // the correct domain works
        escrow.releaseWithSig(id, FAR, _sig(payerKey, _releaseDigest(address(escrow), id, payee)));
        assertEq(uint8(_status(id)), uint8(RELEASED));
    }

    function test_signatureTypesCannotBeConfused() public {
        // Deliver(id, h) and Attest(id, h) share a field layout; a signature for one is not valid for the other.
        bytes32 id = _delivered();
        bytes memory deliverSigByVerifier = _sig(verifierKey, _deliverDigest(address(escrow), id, RECEIPT));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, deliverSigByVerifier);

        // a Release signature of the payer is not a Dispute signature, and vice versa
        bytes memory releaseSig = _sig(payerKey, _releaseDigest(address(escrow), id, payee));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.disputeWithSig(id, FAR, releaseSig);
        bytes memory disputeSig = _sig(payerKey, _disputeDigest(address(escrow), id));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, disputeSig);
        assertEq(uint8(_status(id)), uint8(DELIVERED));
    }

    // ================================================================== constructor / admin

    function test_constructorEmitsAndValidates() public {
        vm.expectEmit(true, true, true, true);
        emit SealCoveEscrow.CapChanged(7e6);
        vm.expectEmit(true, true, true, true);
        emit SealCoveEscrow.ArbiterChanged(arbiter);
        vm.expectEmit(true, true, true, true);
        emit SealCoveEscrow.VerifierChanged(address(0));
        SealCoveEscrow e = _deploy(address(usdg), 7e6, owner, arbiter, address(0));
        assertEq(e.verifier(), address(0));
        assertEq(e.arbiter(), arbiter);

        vm.expectRevert();
        _deploy(address(0), 7e6, owner, arbiter, verifier);
        vm.expectRevert();
        _deploy(address(usdg), 7e6, address(0), arbiter, verifier);
        vm.expectRevert();
        _deploy(address(usdg), 7e6, owner, address(0), verifier);
    }

    function test_setCapOnlyOwner() public {
        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.NotOwner.selector);
        escrow.setCap(1);
        vm.expectRevert(SealCoveEscrow.NotOwner.selector);
        escrow.setCap(1);

        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.CapChanged(10e6);
        vm.prank(owner);
        escrow.setCap(10e6);
        assertEq(escrow.cap(), 10e6);
        SealCoveEscrow.LockParams memory p = _p(payee, 10e6 + 1, _deadline(), SALT);
        _expectLockRevert(p, SealCoveEscrow.BadAmount.selector);
    }

    function test_setArbiterOnlyOwnerAndNonzero() public {
        address next = makeAddr("next-arbiter");
        vm.prank(arbiter);
        vm.expectRevert(SealCoveEscrow.NotOwner.selector);
        escrow.setArbiter(next);
        vm.prank(owner);
        vm.expectRevert(SealCoveEscrow.BadArbiter.selector);
        escrow.setArbiter(address(0));

        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.ArbiterChanged(next);
        vm.prank(owner);
        escrow.setArbiter(next);
        assertEq(escrow.arbiter(), next);
    }

    function test_setVerifierOnlyOwnerAndMayBeZero() public {
        address next = makeAddr("next-verifier");
        vm.prank(verifier);
        vm.expectRevert(SealCoveEscrow.NotOwner.selector);
        escrow.setVerifier(next);

        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.VerifierChanged(next);
        vm.prank(owner);
        escrow.setVerifier(next);
        assertEq(escrow.verifier(), next);

        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.VerifierChanged(address(0));
        vm.prank(owner);
        escrow.setVerifier(address(0));
        assertEq(escrow.verifier(), address(0));
    }

    function test_lowerCapDoesNotAffectExistingAgreements() public {
        bytes32 id = _lockP(_p(payee, 40e6, _deadline(), SALT));
        vm.prank(owner);
        escrow.setCap(1e6);
        vm.prank(payer);
        escrow.release(id);
        assertEq(usdg.balanceOf(payee), 40e6);
    }

    function test_ownerCanNeverMoveFunds() public {
        bytes32 locked = _inState(1);
        bytes32 delivered = _inState(2);
        bytes32 disputed = _inState(3);
        uint256 before = _escrowBal();
        vm.warp(block.timestamp + 365 days);
        bytes32[3] memory ids = [locked, delivered, disputed];
        vm.startPrank(owner);
        for (uint256 i; i < 3; i++) {
            vm.expectRevert(SealCoveEscrow.NotPayer.selector);
            escrow.release(ids[i]);
            vm.expectRevert(SealCoveEscrow.NotPayee.selector);
            escrow.returnToPayer(ids[i]);
        }
        // after 365 days the ruling window is closed for everyone; before that, the owner is not the arbiter
        vm.expectRevert(SealCoveEscrow.RulingWindowClosed.selector);
        escrow.resolve(disputed, 1);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(locked, FAR, "");
        vm.expectRevert(SealCoveEscrow.RulingWindowClosed.selector);
        escrow.resolveWithSig(disputed, 1, FAR, _sig(0xBEEF, bytes32(uint256(1))));
        vm.stopPrank();
        assertEq(_escrowBal(), before);
        // even rotating arbiter / verifier / cap / revoking keys leaves existing agreements untouched
        vm.startPrank(owner);
        escrow.setArbiter(makeAddr("rotated-arbiter"));
        escrow.setVerifier(owner);
        escrow.setCap(0);
        escrow.setRevoked(arbiter, true);
        escrow.setRevoked(verifier, true);
        vm.expectRevert(SealCoveEscrow.RulingWindowClosed.selector);
        escrow.resolve(disputed, 1);
        vm.stopPrank();
        assertEq(_escrowBal(), before);
    }

    // ================================================================== lock

    function test_lockStoresEverythingAndEmits() public {
        uint64 dl = _deadline();
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, dl, SALT);
        bytes32 id = _idOf(address(escrow), p);
        (uint256 vb, uint8 v, bytes32 r, bytes32 s) = _authorize(payerKey, payer, AMOUNT, id);

        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Locked(id, payer, payee, AMOUNT, dl, TERMS, WINDOW, arbiter, verifier);
        vm.prank(relayer);
        assertEq(escrow.lock(p, 0, vb, v, r, s), id);

        SealCoveEscrow.Agreement memory a = _a(id);
        assertEq(a.payer, payer);
        assertEq(a.payee, payee);
        assertEq(a.amount, AMOUNT);
        assertEq(a.deadline, dl);
        assertEq(uint8(a.status), uint8(LOCKED));
        assertEq(a.termsHash, TERMS);
        assertEq(a.reviewWindow, WINDOW);
        assertEq(a.reviewEnds, 0);
        assertEq(a.disputedAt, 0);
        assertEq(a.arbiter, arbiter);
        assertEq(a.verifier, verifier);
        assertEq(a.receiptHash, bytes32(0));
        assertEq(_escrowBal(), AMOUNT);
        assertEq(usdg.balanceOf(payer), 1000e6 - AMOUNT);
        assertTrue(usdg.authorizationState(payer, id));
    }

    function test_lockWithoutVerifier() public {
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        p.verifier = address(0);
        bytes32 id = _lockP(p);
        assertEq(_a(id).verifier, address(0));
    }

    function test_lockCapValidation() public {
        _expectLockRevert(_p(payee, 0, _deadline(), SALT), SealCoveEscrow.BadAmount.selector);
        _expectLockRevert(_p(payee, 50e6 + 1, _deadline(), SALT), SealCoveEscrow.BadAmount.selector);
        _lockP(_p(payee, 50e6, _deadline(), SALT));
        // above uint128 with a huge cap
        vm.prank(owner);
        escrow.setCap(type(uint256).max);
        _expectLockRevert(_p(payee, uint256(type(uint128).max) + 1, _deadline(), SALT), SealCoveEscrow.BadAmount.selector);
    }

    function test_lockDeadlineValidation() public {
        _expectLockRevert(_p(payee, AMOUNT, uint64(block.timestamp), SALT), SealCoveEscrow.BadDeadline.selector);
        _expectLockRevert(_p(payee, AMOUNT, uint64(block.timestamp - 1), SALT), SealCoveEscrow.BadDeadline.selector);
        _expectLockRevert(
            _p(payee, AMOUNT, uint64(block.timestamp + 90 days + 1), SALT), SealCoveEscrow.BadDeadline.selector
        );
        _lockP(_p(payee, AMOUNT, uint64(block.timestamp + 90 days), SALT));
        _lockP(_p(payee, AMOUNT, uint64(block.timestamp + 1), keccak256("s2")));
    }

    function test_lockReviewWindowBounds() public {
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        p.reviewWindow = 0;
        _expectLockRevert(p, SealCoveEscrow.BadReviewWindow.selector);
        p.reviewWindow = uint32(1 hours - 1);
        _expectLockRevert(p, SealCoveEscrow.BadReviewWindow.selector);
        p.reviewWindow = uint32(14 days + 1);
        _expectLockRevert(p, SealCoveEscrow.BadReviewWindow.selector);
        p.reviewWindow = type(uint32).max;
        _expectLockRevert(p, SealCoveEscrow.BadReviewWindow.selector);

        p.reviewWindow = uint32(1 hours);
        bytes32 lo = _lockP(p);
        assertEq(_a(lo).reviewWindow, 1 hours);
        p.reviewWindow = uint32(14 days);
        bytes32 hi = _lockP(p);
        assertEq(_a(hi).reviewWindow, 14 days);
    }

    function test_lockPayeeValidation() public {
        _expectLockRevert(_p(address(0), AMOUNT, _deadline(), SALT), SealCoveEscrow.BadPayee.selector);
        _expectLockRevert(_p(payer, AMOUNT, _deadline(), SALT), SealCoveEscrow.BadPayee.selector);
    }

    function test_lockRejectsNonCurrentArbiter() public {
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        p.arbiter = address(0);
        _expectLockRevert(p, SealCoveEscrow.BadArbiter.selector);
        p.arbiter = stranger;
        _expectLockRevert(p, SealCoveEscrow.BadArbiter.selector);

        // after a rotation the previous arbiter is no longer accepted, the new one is
        address next = makeAddr("next-arbiter");
        vm.prank(owner);
        escrow.setArbiter(next);
        p.arbiter = arbiter;
        _expectLockRevert(p, SealCoveEscrow.BadArbiter.selector);
        p.arbiter = next;
        bytes32 id = _lockP(p);
        assertEq(_a(id).arbiter, next);
    }

    function test_lockRejectsArbiterWhoIsAParty() public {
        vm.prank(owner);
        escrow.setArbiter(payer);
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        p.arbiter = payer;
        _expectLockRevert(p, SealCoveEscrow.BadArbiter.selector);

        vm.prank(owner);
        escrow.setArbiter(payee);
        p.arbiter = payee;
        _expectLockRevert(p, SealCoveEscrow.BadArbiter.selector);
    }

    function test_lockRejectsNonCurrentVerifier() public {
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        p.verifier = stranger;
        _expectLockRevert(p, SealCoveEscrow.BadVerifier.selector);

        // rotated verifier: the old one is rejected, the new one accepted, zero still accepted
        address next = makeAddr("next-verifier");
        vm.prank(owner);
        escrow.setVerifier(next);
        p.verifier = verifier;
        _expectLockRevert(p, SealCoveEscrow.BadVerifier.selector);
        p.verifier = next;
        assertEq(_a(_lockP(p)).verifier, next);
        p.verifier = address(0);
        p.salt = keccak256("zero");
        assertEq(_a(_lockP(p)).verifier, address(0));

        // verifier unset: any non-zero verifier is rejected
        vm.prank(owner);
        escrow.setVerifier(address(0));
        p.verifier = next;
        p.salt = keccak256("none");
        _expectLockRevert(p, SealCoveEscrow.BadVerifier.selector);
        p.verifier = verifier;
        _expectLockRevert(p, SealCoveEscrow.BadVerifier.selector);
    }

    function test_lockRejectsVerifierWhoIsThePayee() public {
        vm.prank(owner);
        escrow.setVerifier(payee);
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        p.verifier = payee;
        _expectLockRevert(p, SealCoveEscrow.BadVerifier.selector);
    }

    function test_lockDuplicateIdRejectedEvenAfterSettlement() public {
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        bytes32 id = _lockP(p);
        (uint256 vb, uint8 v, bytes32 r, bytes32 s) = _authorize(payerKey, payer, AMOUNT, id);
        vm.expectRevert(SealCoveEscrow.AgreementExists.selector);
        escrow.lock(p, 0, vb, v, r, s);
        vm.prank(payer);
        escrow.release(id);
        vm.expectRevert(SealCoveEscrow.AgreementExists.selector);
        escrow.lock(p, 0, vb, v, r, s);
    }

    function test_lockTamperedParamsInvalidateAuthorization() public {
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        bytes32 id = _idOf(address(escrow), p);
        (uint256 vb, uint8 v, bytes32 r, bytes32 s) = _authorize(payerKey, payer, AMOUNT, id);

        vm.startPrank(relayer);
        SealCoveEscrow.LockParams memory q;
        // payee
        q = _p(relayer, AMOUNT, p.deadline, SALT);
        vm.expectRevert("invalid signature");
        escrow.lock(q, 0, vb, v, r, s);
        // amount
        q = _p(payee, AMOUNT - 1, p.deadline, SALT);
        vm.expectRevert("invalid signature");
        escrow.lock(q, 0, vb, v, r, s);
        // deadline
        q = _p(payee, AMOUNT, p.deadline + 1, SALT);
        vm.expectRevert("invalid signature");
        escrow.lock(q, 0, vb, v, r, s);
        // termsHash
        q = _p(payee, AMOUNT, p.deadline, SALT);
        q.termsHash = keccak256("other");
        vm.expectRevert("invalid signature");
        escrow.lock(q, 0, vb, v, r, s);
        // salt
        q = _p(payee, AMOUNT, p.deadline, keccak256("other"));
        vm.expectRevert("invalid signature");
        escrow.lock(q, 0, vb, v, r, s);
        // review window
        q = _p(payee, AMOUNT, p.deadline, SALT);
        q.reviewWindow = WINDOW + 1;
        vm.expectRevert("invalid signature");
        escrow.lock(q, 0, vb, v, r, s);
        // verifier dropped (auto-release switched off behind the payer's back)
        q = _p(payee, AMOUNT, p.deadline, SALT);
        q.verifier = address(0);
        vm.expectRevert("invalid signature");
        escrow.lock(q, 0, vb, v, r, s);
        // validBefore
        vm.expectRevert("invalid signature");
        escrow.lock(p, 0, vb + 1, v, r, s);
        // the honest call still works afterwards
        escrow.lock(p, 0, vb, v, r, s);
        vm.stopPrank();
        assertEq(uint8(_status(id)), uint8(LOCKED));
    }

    function test_lockAuthorizationCannotBeRedeemedDirectly() public {
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        bytes32 id = _idOf(address(escrow), p);
        (uint256 vb, uint8 v, bytes32 r, bytes32 s) = _authorize(payerKey, payer, AMOUNT, id);

        address attacker = makeAddr("attacker");
        vm.prank(attacker);
        vm.expectRevert("caller must be the payee");
        usdg.receiveWithAuthorization(payer, address(escrow), AMOUNT, 0, vb, id, v, r, s);
        vm.prank(attacker);
        vm.expectRevert("invalid signature");
        usdg.receiveWithAuthorization(payer, attacker, AMOUNT, 0, vb, id, v, r, s);
        vm.prank(attacker);
        vm.expectRevert("invalid signature");
        usdg.transferWithAuthorization(payer, address(escrow), AMOUNT, 0, vb, id, v, r, s);

        assertFalse(usdg.authorizationState(payer, id));
        vm.prank(relayer);
        escrow.lock(p, 0, vb, v, r, s);
        assertEq(_escrowBal(), AMOUNT);
    }

    function test_lockExpiredAuthorization() public {
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        bytes32 id = _idOf(address(escrow), p);
        (uint256 vb, uint8 v, bytes32 r, bytes32 s) = _authorize(payerKey, payer, AMOUNT, id);
        vm.warp(vb);
        vm.expectRevert("authorization is expired");
        escrow.lock(p, 0, vb, v, r, s);
    }

    function test_lockInsufficientBalanceRevertsWholeLock() public {
        uint256 poorKey = 0xD00D;
        address poor = vm.addr(poorKey);
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        p.payer = poor;
        bytes32 id = _idOf(address(escrow), p);
        (uint256 vb, uint8 v, bytes32 r, bytes32 s) = _authorize(poorKey, poor, AMOUNT, id);
        vm.expectRevert("insufficient balance");
        escrow.lock(p, 0, vb, v, r, s);
        assertEq(uint8(_status(id)), uint8(NONE));
        assertEq(_escrowBal(), 0);
    }

    function test_lockBalanceDeltaMustMatchAmount() public {
        TestToken tok = new TestToken();
        SealCoveEscrow e = _deploy(address(tok), 50e6, owner, arbiter, verifier);
        tok.mint(payer, 100e6);
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        bytes32 id = _idOf(address(e), p);

        tok.setShortBy(1); // fee-on-transfer token delivers one unit less than authorised
        vm.expectRevert(SealCoveEscrow.BadAmount.selector);
        e.lock(p, 0, block.timestamp + 600, 0, bytes32(0), bytes32(0));
        assertEq(uint8(_agreement(e, id).status), uint8(NONE));
        assertEq(tok.balanceOf(address(e)), 0);
        assertEq(tok.balanceOf(payer), 100e6);

        tok.setShortBy(0);
        e.lock(p, 0, block.timestamp + 600, 0, bytes32(0), bytes32(0));
        assertEq(uint8(_agreement(e, id).status), uint8(LOCKED));
        assertEq(tok.balanceOf(address(e)), AMOUNT);
    }

    function test_multipleAgreementsAccountedSeparately() public {
        bytes32 a = _lockP(_p(payee, 10e6, _deadline(), keccak256("a")));
        bytes32 b = _lockP(_p(payee, 20e6, _deadline(), keccak256("b")));
        assertEq(_escrowBal(), 30e6);
        vm.prank(payer);
        escrow.release(a);
        vm.prank(payee);
        escrow.returnToPayer(b);
        assertEq(usdg.balanceOf(payee), 10e6);
        assertEq(usdg.balanceOf(payer), 1000e6 - 10e6);
        assertEq(_escrowBal(), 0);
    }

    // ================================================================== deliver

    function test_deliverByPayee() public {
        bytes32 id = _lockDefault();
        uint64 ends = uint64(block.timestamp + WINDOW);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Delivered(id, RECEIPT, ends);
        vm.prank(payee);
        escrow.deliver(id, RECEIPT);

        SealCoveEscrow.Agreement memory a = _a(id);
        assertEq(uint8(a.status), uint8(DELIVERED));
        assertEq(a.receiptHash, RECEIPT);
        assertEq(a.reviewEnds, ends);
        assertEq(a.disputedAt, 0);
        assertEq(_escrowBal(), AMOUNT);
    }

    function test_deliverOnlyPayee() public {
        bytes32 id = _lockDefault();
        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.NotPayee.selector);
        escrow.deliver(id, RECEIPT);
        vm.prank(relayer);
        vm.expectRevert(SealCoveEscrow.NotPayee.selector);
        escrow.deliver(id, RECEIPT);
        vm.prank(arbiter);
        vm.expectRevert(SealCoveEscrow.NotPayee.selector);
        escrow.deliver(id, RECEIPT);
    }

    function test_deliverBeforeDeadlineOnly() public {
        bytes32 id = _lockDefault();
        uint64 dl = _a(id).deadline;
        vm.warp(dl - 1);
        _deliver(id, RECEIPT); // last second is still fine
        assertEq(uint8(_status(id)), uint8(DELIVERED));

        bytes32 id2 = _lockSalt(keccak256("two"));
        vm.warp(_a(id2).deadline);
        vm.prank(payee);
        vm.expectRevert(SealCoveEscrow.DeadlinePassed.selector);
        escrow.deliver(id2, RECEIPT);
        vm.warp(_a(id2).deadline + 30 days);
        vm.prank(payee);
        vm.expectRevert(SealCoveEscrow.DeadlinePassed.selector);
        escrow.deliver(id2, RECEIPT);
        // a redelivery is also blocked at the deadline
        vm.warp(dl);
        vm.prank(payee);
        vm.expectRevert(SealCoveEscrow.DeadlinePassed.selector);
        escrow.deliver(id, RECEIPT2);
    }

    /// One agreement per final status: Released (payer release), Refunded (payee gave up), Split (arbiter).
    function _finals() internal returns (bytes32 released, bytes32 refunded, bytes32 split) {
        released = _inState(2);
        vm.prank(payer);
        escrow.release(released);
        refunded = _lockSalt(keccak256("refunded"));
        vm.prank(payee);
        escrow.returnToPayer(refunded);
        split = _lockSalt(keccak256("split"));
        _deliver(split, RECEIPT);
        vm.prank(payer);
        escrow.dispute(split);
        vm.prank(arbiter);
        escrow.resolve(split, 1);
    }

    function test_deliverBlockedInEveryOtherState() public {
        bytes32 disputed = _inState(3);
        vm.prank(payee);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.deliver(disputed, RECEIPT2);
        bytes memory sig = _sig(payeeKey, _deliverDigest(address(escrow), disputed, RECEIPT2));
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.deliverWithSig(disputed, RECEIPT2, FAR, sig);

        (bytes32 released, bytes32 refunded, bytes32 split) = _finals();
        bytes32[3] memory finals = [released, refunded, split];
        for (uint256 i; i < 3; i++) {
            vm.prank(payee);
            vm.expectRevert(SealCoveEscrow.BadStatus.selector);
            escrow.deliver(finals[i], RECEIPT3);
            bytes memory fsig = _sig(payeeKey, _deliverDigest(address(escrow), finals[i], RECEIPT3));
            vm.expectRevert(SealCoveEscrow.BadStatus.selector);
            escrow.deliverWithSig(finals[i], RECEIPT3, FAR, fsig);
        }
    }

    function test_deliverUnknown() public {
        vm.prank(payee);
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.deliver(keccak256("nope"), RECEIPT);
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.deliverWithSig(keccak256("nope"), RECEIPT, FAR, new bytes(65));
    }

    function test_redeliveryRestartsWindowAndReplacesReceipt() public {
        bytes32 id = _lockDefault();
        _deliver(id, RECEIPT);
        uint64 firstEnds = _a(id).reviewEnds;

        vm.warp(firstEnds - 1);
        uint64 secondEnds = uint64(block.timestamp + WINDOW);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Delivered(id, RECEIPT2, secondEnds);
        _deliver(id, RECEIPT2);
        assertEq(_a(id).receiptHash, RECEIPT2);
        assertEq(_a(id).reviewEnds, secondEnds);

        // the original window end no longer allows a claim; the payer can still dispute after it
        vm.warp(firstEnds);
        vm.expectRevert(SealCoveEscrow.ReviewNotOver.selector);
        escrow.claim(id);
        vm.prank(payer);
        escrow.dispute(id);
        assertEq(uint8(_status(id)), uint8(DISPUTED));
    }

    function test_redeliveryAfterWindowExpiredStillRestartsIt() public {
        bytes32 id = _lockDefault();
        _deliver(id, RECEIPT);
        vm.warp(_a(id).reviewEnds + 1);
        // claimable now, but the payee redelivers before anyone claims: the window restarts
        _deliver(id, RECEIPT2);
        vm.expectRevert(SealCoveEscrow.ReviewNotOver.selector);
        escrow.claim(id);
        vm.prank(payer);
        escrow.dispute(id);
    }

    function test_receiptCanOnlyBeDeliveredOncePerAgreement() public {
        bytes32 id = _lockDefault();
        _deliver(id, RECEIPT);
        vm.prank(payee);
        vm.expectRevert(SealCoveEscrow.ReceiptReused.selector);
        escrow.deliver(id, RECEIPT);
        _deliver(id, RECEIPT2);
        // rolling back to an earlier receipt is refused, on both paths
        vm.prank(payee);
        vm.expectRevert(SealCoveEscrow.ReceiptReused.selector);
        escrow.deliver(id, RECEIPT);
        bytes memory sig = _sig(payeeKey, _deliverDigest(address(escrow), id, RECEIPT));
        vm.expectRevert(SealCoveEscrow.ReceiptReused.selector);
        escrow.deliverWithSig(id, RECEIPT, FAR, sig);
        assertEq(_a(id).receiptHash, RECEIPT2);
        // the same hash on another agreement is independent
        bytes32 other = _lockSalt(keccak256("other"));
        _deliver(other, RECEIPT);
    }

    function test_deliverWithSigByRelayer() public {
        bytes32 id = _lockDefault();
        uint64 ends = uint64(block.timestamp + WINDOW);
        bytes memory sig = _sig(payeeKey, _deliverDigest(address(escrow), id, RECEIPT));
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Delivered(id, RECEIPT, ends);
        vm.prank(relayer);
        escrow.deliverWithSig(id, RECEIPT, FAR, sig);
        assertEq(uint8(_status(id)), uint8(DELIVERED));
        assertEq(_a(id).receiptHash, RECEIPT);
        assertEq(_a(id).reviewEnds, ends);

        // replaying the very same signature cannot extend the review window
        vm.warp(block.timestamp + 1 days);
        vm.expectRevert(SealCoveEscrow.ReceiptReused.selector);
        escrow.deliverWithSig(id, RECEIPT, FAR, sig);
        assertEq(_a(id).reviewEnds, ends);
    }

    function test_deliverWithSigRejections() public {
        bytes32 id = _lockDefault();
        bytes32 id2 = _lockSalt(keccak256("two"));
        // wrong signer (payer / arbiter / stranger key)
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.deliverWithSig(id, RECEIPT, FAR, _sig(payerKey, _deliverDigest(address(escrow), id, RECEIPT)));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.deliverWithSig(id, RECEIPT, FAR, _sig(arbiterKey, _deliverDigest(address(escrow), id, RECEIPT)));
        // signed for another receipt / another agreement
        bytes memory forOther = _sig(payeeKey, _deliverDigest(address(escrow), id, RECEIPT2));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.deliverWithSig(id, RECEIPT, FAR, forOther);
        bytes memory forId2 = _sig(payeeKey, _deliverDigest(address(escrow), id2, RECEIPT));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.deliverWithSig(id, RECEIPT, FAR, forId2);
        // malformed
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(payeeKey, _deliverDigest(address(escrow), id, RECEIPT));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.deliverWithSig(id, RECEIPT, FAR, abi.encodePacked(r, bytes32(N - uint256(s)), v == 27 ? uint8(28) : uint8(27)));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.deliverWithSig(id, RECEIPT, FAR, abi.encodePacked(r, s));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.deliverWithSig(id, RECEIPT, FAR, "");
        assertEq(uint8(_status(id)), uint8(LOCKED));
    }

    function test_deliverWithSigDeadline() public {
        bytes32 id = _lockDefault();
        bytes memory sig = _sig(payeeKey, _deliverDigest(address(escrow), id, RECEIPT));
        vm.warp(_a(id).deadline);
        vm.expectRevert(SealCoveEscrow.DeadlinePassed.selector);
        escrow.deliverWithSig(id, RECEIPT, FAR, sig);
        vm.warp(_a(id).deadline - 1);
        escrow.deliverWithSig(id, RECEIPT, FAR, sig);
        assertEq(uint8(_status(id)), uint8(DELIVERED));
    }

    function test_deliverWithSigERC1271Payee() public {
        uint256 walletOwnerKey = 0xC0FFEE;
        bytes32 id = _lockDefault();
        vm.etch(payee, address(new MockWallet(vm.addr(walletOwnerKey))).code);
        // a key that is neither the account's nor the wallet owner's is rejected; the wallet owner's is accepted via 1271
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.deliverWithSig(id, RECEIPT, FAR, _sig(arbiterKey, _deliverDigest(address(escrow), id, RECEIPT)));
        escrow.deliverWithSig(id, RECEIPT, FAR, _sig(walletOwnerKey, _deliverDigest(address(escrow), id, RECEIPT)));
        assertEq(uint8(_status(id)), uint8(DELIVERED));
    }

    // ================================================================== dispute

    function test_disputeByPayer() public {
        bytes32 id = _delivered();
        vm.warp(block.timestamp + 1 hours);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Disputed(id);
        vm.prank(payer);
        escrow.dispute(id);
        SealCoveEscrow.Agreement memory a = _a(id);
        assertEq(uint8(a.status), uint8(DISPUTED));
        assertEq(a.disputedAt, block.timestamp);
        assertEq(a.receiptHash, RECEIPT);
        assertEq(_escrowBal(), AMOUNT);
    }

    function test_disputeOnlyPayer() public {
        bytes32 id = _delivered();
        vm.prank(payee);
        vm.expectRevert(SealCoveEscrow.NotPayer.selector);
        escrow.dispute(id);
        vm.prank(relayer);
        vm.expectRevert(SealCoveEscrow.NotPayer.selector);
        escrow.dispute(id);
        vm.prank(arbiter);
        vm.expectRevert(SealCoveEscrow.NotPayer.selector);
        escrow.dispute(id);
    }

    function test_disputeStatusErrors() public {
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.dispute(keccak256("nope"));
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.disputeWithSig(keccak256("nope"), FAR, new bytes(65));

        bytes32 locked = _inState(1);
        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.dispute(locked);
        bytes32 disputed = _inState(3);
        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.dispute(disputed);
        bytes32 delivered = _inState(2);
        vm.warp(_a(delivered).reviewEnds);
        escrow.claim(delivered);
        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.dispute(delivered);
    }

    function test_disputeWindowBoundary() public {
        bytes32 id = _delivered();
        uint64 ends = _a(id).reviewEnds;
        vm.warp(ends);
        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.ReviewOver.selector);
        escrow.dispute(id);
        bytes memory sig = _sig(payerKey, _disputeDigest(address(escrow), id));
        vm.expectRevert(SealCoveEscrow.ReviewOver.selector);
        escrow.disputeWithSig(id, FAR, sig);
        vm.warp(ends - 1);
        vm.prank(payer);
        escrow.dispute(id);
        assertEq(uint8(_status(id)), uint8(DISPUTED));
    }

    function test_disputeWithSigByRelayer() public {
        bytes32 id = _delivered();
        bytes memory sig = _sig(payerKey, _disputeDigest(address(escrow), id));
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Disputed(id);
        vm.prank(relayer);
        escrow.disputeWithSig(id, FAR, sig);
        assertEq(uint8(_status(id)), uint8(DISPUTED));
        assertEq(_a(id).disputedAt, block.timestamp);
        // replay after the state moved on
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.disputeWithSig(id, FAR, sig);
    }

    function test_disputeWithSigRejections() public {
        bytes32 id = _delivered();
        bytes32 other = _lockSalt(keccak256("two"));
        bytes memory byPayee = _sig(payeeKey, _disputeDigest(address(escrow), id));
        bytes memory forOther = _sig(payerKey, _disputeDigest(address(escrow), other));
        bytes memory notDelivered = _sig(payerKey, _disputeDigest(address(escrow), other));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(payerKey, _disputeDigest(address(escrow), id));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.disputeWithSig(id, FAR, byPayee);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.disputeWithSig(id, FAR, forOther);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.disputeWithSig(id, FAR, abi.encodePacked(r, bytes32(N - uint256(s)), v == 27 ? uint8(28) : uint8(27)));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.disputeWithSig(id, FAR, abi.encodePacked(r, s));
        // not yet delivered
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.disputeWithSig(other, FAR, notDelivered);
    }

    function test_disputeWithSigERC1271Payer() public {
        uint256 walletOwnerKey = 0xC0FFEE;
        bytes32 id = _delivered();
        vm.etch(payer, address(new MockWallet(vm.addr(walletOwnerKey))).code);
        bytes memory wrongSig = _sig(arbiterKey, _disputeDigest(address(escrow), id));
        bytes memory ownerSig = _sig(walletOwnerKey, _disputeDigest(address(escrow), id));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.disputeWithSig(id, FAR, wrongSig);
        escrow.disputeWithSig(id, FAR, ownerSig);
        assertEq(uint8(_status(id)), uint8(DISPUTED));
    }

    // ================================================================== claim / review window race

    function test_claimByAnyoneAfterWindow() public {
        bytes32 id = _delivered();
        uint64 ends = _a(id).reviewEnds;
        vm.warp(ends - 1);
        vm.expectRevert(SealCoveEscrow.ReviewNotOver.selector);
        escrow.claim(id);

        vm.warp(ends);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Released(id, payee, AMOUNT, 2);
        vm.prank(stranger);
        escrow.claim(id);
        assertEq(usdg.balanceOf(payee), AMOUNT);
        assertEq(_escrowBal(), 0);
        assertEq(uint8(_status(id)), uint8(RELEASED));

        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.claim(id);
    }

    function test_claimStatusErrors() public {
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.claim(keccak256("nope"));
        bytes32 locked = _inState(1);
        vm.warp(block.timestamp + 30 days);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.claim(locked);
        bytes32 disputed = _inState(3);
        vm.warp(block.timestamp + 30 days);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.claim(disputed);
    }

    function test_raceDisputeBeatsClaimOneSecondBeforeBoundary() public {
        bytes32 id = _delivered();
        vm.warp(_a(id).reviewEnds - 1);
        vm.prank(payer);
        escrow.dispute(id);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.claim(id);
        assertEq(_escrowBal(), AMOUNT);
    }

    function test_raceClaimBeatsDisputeAtBoundary() public {
        bytes32 id = _delivered();
        vm.warp(_a(id).reviewEnds);
        // same block timestamp: whichever is included first decides; here the claim is first
        escrow.claim(id);
        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.dispute(id);
        assertEq(usdg.balanceOf(payee), AMOUNT);
    }

    function test_raceAtBoundaryDisputeAlreadyTooLateClaimAlreadyAllowed() public {
        bytes32 id = _delivered();
        vm.warp(_a(id).reviewEnds);
        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.ReviewOver.selector);
        escrow.dispute(id);
        escrow.claim(id);
        assertEq(uint8(_status(id)), uint8(RELEASED));
    }

    function testFuzz_reviewWindowBoundary(uint256 dt, bool tryDispute) public {
        bytes32 id = _delivered();
        uint64 ends = _a(id).reviewEnds;
        dt = bound(dt, 0, 2 * uint256(WINDOW));
        vm.warp(block.timestamp + dt);
        bool inWindow = block.timestamp < ends;
        if (tryDispute) {
            vm.prank(payer);
            if (!inWindow) vm.expectRevert(SealCoveEscrow.ReviewOver.selector);
            escrow.dispute(id);
            assertEq(uint8(_status(id)), uint8(inWindow ? DISPUTED : DELIVERED));
        } else {
            if (inWindow) vm.expectRevert(SealCoveEscrow.ReviewNotOver.selector);
            escrow.claim(id);
            assertEq(uint8(_status(id)), uint8(inWindow ? DELIVERED : RELEASED));
        }
    }

    // ================================================================== release by payer

    function _releaseByPayer(uint8 state) internal {
        bytes32 id = _inState(state);
        vm.prank(payee);
        vm.expectRevert(SealCoveEscrow.NotPayer.selector);
        escrow.release(id);
        vm.prank(relayer);
        vm.expectRevert(SealCoveEscrow.NotPayer.selector);
        escrow.release(id);

        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Released(id, payee, AMOUNT, 0);
        vm.prank(payer);
        escrow.release(id);
        assertEq(usdg.balanceOf(payee), AMOUNT);
        assertEq(_escrowBal(), 0);
        assertEq(uint8(_status(id)), uint8(RELEASED));

        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.release(id);
    }

    function test_releaseByPayerWhenLocked() public {
        _releaseByPayer(1);
    }

    function test_releaseByPayerWhenDelivered() public {
        _releaseByPayer(2);
    }

    function test_releaseByPayerWhenDisputed() public {
        _releaseByPayer(3);
    }

    function test_releaseStillPossibleAfterDeadlineAndWindow() public {
        bytes32 locked = _inState(1);
        bytes32 delivered = _inState(2);
        vm.warp(block.timestamp + 100 days);
        vm.startPrank(payer);
        escrow.release(locked);
        escrow.release(delivered);
        vm.stopPrank();
        assertEq(usdg.balanceOf(payee), 2 * AMOUNT);
    }

    function test_releaseUnknownAndAfterRefund() public {
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.release(keccak256("nope"));
        bytes32 id = _lockDefault();
        vm.warp(_a(id).deadline);
        escrow.refund(id);
        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.release(id);
    }

    function _releaseWithSig(uint8 state) internal {
        bytes32 id = _inState(state);
        bytes memory sig = _sig(payerKey, _releaseDigest(address(escrow), id, payee));

        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Released(id, payee, AMOUNT, 1);
        vm.prank(relayer);
        escrow.releaseWithSig(id, FAR, sig);
        assertEq(usdg.balanceOf(payee), AMOUNT);
        assertEq(uint8(_status(id)), uint8(RELEASED));
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.releaseWithSig(id, FAR, sig);
    }

    function test_releaseWithSigWhenLocked() public {
        _releaseWithSig(1);
    }

    function test_releaseWithSigWhenDelivered() public {
        _releaseWithSig(2);
    }

    function test_releaseWithSigWhenDisputed() public {
        _releaseWithSig(3);
    }

    function test_releaseWithSigRejections() public {
        bytes32 id = _lockDefault();
        bytes memory byPayee = _sig(payeeKey, _releaseDigest(address(escrow), id, payee));
        bytes memory forRelayer = _sig(payerKey, _releaseDigest(address(escrow), id, relayer));
        bytes memory forOther = _sig(payerKey, _releaseDigest(address(escrow), keccak256("other"), payee));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(payerKey, _releaseDigest(address(escrow), id, payee));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, byPayee);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, forRelayer);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, forOther);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, abi.encodePacked(r, bytes32(N - uint256(s)), v == 27 ? uint8(28) : uint8(27)));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, abi.encodePacked(r, s, v - 27));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, abi.encodePacked(r, s));
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.releaseWithSig(keccak256("nope"), FAR, new bytes(65));
        assertEq(uint8(_status(id)), uint8(LOCKED));
    }

    function test_releaseWithSigERC1271Payer() public {
        uint256 walletOwnerKey = 0xC0FFEE;
        bytes32 id = _lockDefault();
        // MockUSDG only verifies ECDSA for EIP-3009, so the payer locked as an EOA and now turns into a wallet
        vm.etch(payer, address(new MockWallet(vm.addr(walletOwnerKey))).code);
        bytes memory wrongSig = _sig(arbiterKey, _releaseDigest(address(escrow), id, payee));
        bytes memory ownerSig = _sig(walletOwnerKey, _releaseDigest(address(escrow), id, payee));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, wrongSig);
        escrow.releaseWithSig(id, FAR, ownerSig);
        assertEq(usdg.balanceOf(payee), AMOUNT);
        assertEq(uint8(_status(id)), uint8(RELEASED));
    }

    function test_misbehavingERC1271SignersAreRejected() public {
        bytes32 id = _lockDefault();
        bytes memory sig = _sig(arbiterKey, _releaseDigest(address(escrow), id, payee));
        vm.etch(payer, address(new RevertingWallet()).code);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, sig);
        vm.etch(payer, address(new ShortReturnWallet()).code);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, sig);
        vm.etch(payer, address(new AlwaysInvalidWallet()).code);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, sig);
        // a contract with no isValidSignature at all
        vm.etch(payer, address(usdg).code);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, sig);
        assertEq(uint8(_status(id)), uint8(LOCKED));
    }

    // ================================================================== verifier attestation

    function test_attestationReleasesInsideWindow() public {
        bytes32 id = _delivered();
        bytes memory sig = _sig(verifierKey, _attestDigest(address(escrow), id, RECEIPT));
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Released(id, payee, AMOUNT, 3);
        vm.prank(relayer);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, sig);
        assertEq(usdg.balanceOf(payee), AMOUNT);
        assertEq(_escrowBal(), 0);
        assertEq(uint8(_status(id)), uint8(RELEASED));

        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, sig);
    }

    function test_attestationAlsoAcceptedAfterWindow() public {
        bytes32 id = _delivered();
        vm.warp(_a(id).reviewEnds + 5 days);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, _sig(verifierKey, _attestDigest(address(escrow), id, RECEIPT)));
        assertEq(uint8(_status(id)), uint8(RELEASED));
    }

    function test_attestationWrongHash() public {
        bytes32 id = _delivered();
        // the verifier signed a different receipt than the one on chain
        bytes memory other = _sig(verifierKey, _attestDigest(address(escrow), id, RECEIPT2));
        vm.expectRevert(SealCoveEscrow.ReceiptMismatch.selector);
        escrow.releaseWithAttestation(id, RECEIPT2, FAR, other);
        // signature for the other receipt presented for the stored one
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, other);
        assertEq(uint8(_status(id)), uint8(DELIVERED));
    }

    function test_attestationForSupersededReceiptIsUseless() public {
        bytes32 id = _delivered();
        bytes memory forFirst = _sig(verifierKey, _attestDigest(address(escrow), id, RECEIPT));
        _deliver(id, RECEIPT2);
        vm.expectRevert(SealCoveEscrow.ReceiptMismatch.selector);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, forFirst);
        // the new receipt needs its own attestation
        escrow.releaseWithAttestation(id, RECEIPT2, FAR, _sig(verifierKey, _attestDigest(address(escrow), id, RECEIPT2)));
        assertEq(uint8(_status(id)), uint8(RELEASED));
    }

    function test_attestationWrongSigner() public {
        bytes32 id = _delivered();
        uint256[4] memory keys = [payerKey, payeeKey, arbiterKey, uint256(0xBAD)];
        for (uint256 i; i < keys.length; i++) {
            vm.expectRevert(SealCoveEscrow.BadSignature.selector);
            escrow.releaseWithAttestation(id, RECEIPT, FAR, _sig(keys[i], _attestDigest(address(escrow), id, RECEIPT)));
        }
        // attestation for another agreement
        bytes32 other = _lockSalt(keccak256("two"));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, _sig(verifierKey, _attestDigest(address(escrow), other, RECEIPT)));
        // malformed
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(verifierKey, _attestDigest(address(escrow), id, RECEIPT));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, abi.encodePacked(r, bytes32(N - uint256(s)), v == 27 ? uint8(28) : uint8(27)));
        assertEq(uint8(_status(id)), uint8(DELIVERED));
    }

    function test_attestationRequiresAgreementVerifier() public {
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        p.verifier = address(0);
        bytes32 id = _lockP(p);
        _deliver(id, RECEIPT);
        // nobody can attest this agreement, not even the currently configured verifier
        vm.expectRevert(SealCoveEscrow.NoVerifier.selector);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, _sig(verifierKey, _attestDigest(address(escrow), id, RECEIPT)));
        // an invalid signature (ecrecover -> address(0)) cannot masquerade as the unset verifier
        vm.expectRevert(SealCoveEscrow.NoVerifier.selector);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, abi.encodePacked(bytes32(0), bytes32(uint256(1)), uint8(27)));
        // and enabling a verifier afterwards does not change existing agreements
        vm.prank(owner);
        escrow.setVerifier(verifier);
        vm.expectRevert(SealCoveEscrow.NoVerifier.selector);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, _sig(verifierKey, _attestDigest(address(escrow), id, RECEIPT)));
        assertEq(uint8(_status(id)), uint8(DELIVERED));
    }

    function test_attestationRequiresDelivered() public {
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.releaseWithAttestation(keccak256("nope"), RECEIPT, FAR, new bytes(65));

        bytes32 locked = _inState(1);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.releaseWithAttestation(locked, bytes32(0), FAR, _sig(verifierKey, _attestDigest(address(escrow), locked, bytes32(0))));
        bytes32 disputed = _inState(3);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.releaseWithAttestation(disputed, RECEIPT, FAR, _sig(verifierKey, _attestDigest(address(escrow), disputed, RECEIPT)));
        bytes32 released = _inState(2);
        vm.prank(payer);
        escrow.release(released);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.releaseWithAttestation(released, RECEIPT, FAR, _sig(verifierKey, _attestDigest(address(escrow), released, RECEIPT)));
    }

    function test_attestationVerifierRotationDoesNotAffectExisting() public {
        bytes32 id = _delivered();
        uint256 newKey = 0x7777;
        vm.prank(owner);
        escrow.setVerifier(vm.addr(newKey));
        // the new verifier cannot attest the old agreement; the snapshotted one still can
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, _sig(newKey, _attestDigest(address(escrow), id, RECEIPT)));
        vm.prank(owner);
        escrow.setVerifier(address(0));
        escrow.releaseWithAttestation(id, RECEIPT, FAR, _sig(verifierKey, _attestDigest(address(escrow), id, RECEIPT)));
        assertEq(uint8(_status(id)), uint8(RELEASED));
    }

    function test_attestationERC1271Verifier() public {
        uint256 walletOwnerKey = 0xC0FFEE;
        address wallet = address(new MockWallet(vm.addr(walletOwnerKey)));
        vm.prank(owner);
        escrow.setVerifier(wallet);
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        p.verifier = wallet;
        bytes32 id = _lockP(p);
        _deliver(id, RECEIPT);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, _sig(verifierKey, _attestDigest(address(escrow), id, RECEIPT)));
        escrow.releaseWithAttestation(id, RECEIPT, FAR, _sig(walletOwnerKey, _attestDigest(address(escrow), id, RECEIPT)));
        assertEq(usdg.balanceOf(payee), AMOUNT);
    }

    // ================================================================== arbiter: resolve

    function test_resolveFullToPayee() public {
        bytes32 id = _disputed();
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Released(id, payee, AMOUNT, 4);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Resolved(id, AMOUNT, 0);
        vm.recordLogs();
        vm.prank(arbiter);
        escrow.resolve(id, AMOUNT);
        Vm.Log[] memory logs = _escrowLogs();
        assertEq(logs.length, 2); // exactly Released then Resolved
        assertEq(logs[0].topics[0], SealCoveEscrow.Released.selector);
        assertEq(logs[1].topics[0], SealCoveEscrow.Resolved.selector);
        assertEq(uint8(_status(id)), uint8(RELEASED));
        assertEq(usdg.balanceOf(payee), AMOUNT);
        assertEq(usdg.balanceOf(payer), 1000e6 - AMOUNT);
        assertEq(_escrowBal(), 0);
    }

    function test_resolveZeroToPayee() public {
        bytes32 id = _disputed();
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Refunded(id, payer, AMOUNT);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Resolved(id, 0, AMOUNT);
        vm.recordLogs();
        vm.prank(arbiter);
        escrow.resolve(id, 0);
        Vm.Log[] memory logs = _escrowLogs();
        assertEq(logs.length, 2); // exactly Refunded then Resolved
        assertEq(logs[0].topics[0], SealCoveEscrow.Refunded.selector);
        assertEq(logs[1].topics[0], SealCoveEscrow.Resolved.selector);
        assertEq(uint8(_status(id)), uint8(REFUNDED));
        assertEq(usdg.balanceOf(payee), 0);
        assertEq(usdg.balanceOf(payer), 1000e6);
        assertEq(_escrowBal(), 0);
    }

    function test_resolveSplitWithOddAmount() public {
        bytes32 id = _lockP(_p(payee, 1_000_001, _deadline(), SALT));
        _deliver(id, RECEIPT);
        vm.prank(payer);
        escrow.dispute(id);

        vm.recordLogs();
        vm.prank(arbiter);
        escrow.resolve(id, 333_333);
        Vm.Log[] memory logs = _escrowLogs();
        // only Resolved: neither Released nor Refunded describes a split
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], SealCoveEscrow.Resolved.selector);
        assertEq(logs[0].topics[1], id);
        (uint256 toPayee, uint256 toPayer) = abi.decode(logs[0].data, (uint256, uint256));
        assertEq(toPayee, 333_333);
        assertEq(toPayer, 666_668);

        assertEq(uint8(_status(id)), uint8(SPLIT));
        assertEq(usdg.balanceOf(payee), 333_333);
        assertEq(usdg.balanceOf(payer), 1000e6 - 333_333);
        assertEq(_escrowBal(), 0);
    }

    function test_resolveSplitExtremes() public {
        // one unit to either side is a split, not a release/refund
        bytes32 a = _lockP(_p(payee, 3, _deadline(), keccak256("a")));
        _deliver(a, RECEIPT);
        vm.prank(payer);
        escrow.dispute(a);
        vm.prank(arbiter);
        escrow.resolve(a, 1);
        assertEq(uint8(_status(a)), uint8(SPLIT));
        bytes32 b = _lockP(_p(payee, 3, _deadline(), keccak256("b")));
        _deliver(b, RECEIPT);
        vm.prank(payer);
        escrow.dispute(b);
        vm.prank(arbiter);
        escrow.resolve(b, 2);
        assertEq(uint8(_status(b)), uint8(SPLIT));
        assertEq(usdg.balanceOf(payee), 3);
        assertEq(usdg.balanceOf(payer), 1000e6 - 3);
        assertEq(_escrowBal(), 0);
    }

    function test_resolveRejectsOverpayment() public {
        bytes32 id = _disputed();
        vm.startPrank(arbiter);
        vm.expectRevert(SealCoveEscrow.BadSplit.selector);
        escrow.resolve(id, AMOUNT + 1);
        vm.expectRevert(SealCoveEscrow.BadSplit.selector);
        escrow.resolve(id, type(uint256).max);
        vm.stopPrank();
        bytes memory sig = _sig(arbiterKey, _resolveDigest(address(escrow), id, AMOUNT + 1));
        vm.expectRevert(SealCoveEscrow.BadSplit.selector);
        escrow.resolveWithSig(id, AMOUNT + 1, FAR, sig);
        assertEq(uint8(_status(id)), uint8(DISPUTED));
        assertEq(_escrowBal(), AMOUNT);
    }

    function test_resolveOnlyAgreementArbiter() public {
        bytes32 id = _disputed();
        address[5] memory nots = [payer, payee, owner, relayer, verifier];
        for (uint256 i; i < nots.length; i++) {
            vm.prank(nots[i]);
            vm.expectRevert(SealCoveEscrow.NotArbiter.selector);
            escrow.resolve(id, 1);
        }
        assertEq(uint8(_status(id)), uint8(DISPUTED));
    }

    function test_resolveRequiresDisputed() public {
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.resolve(keccak256("nope"), 0);
        bytes32 locked = _inState(1);
        bytes32 delivered = _inState(2);
        vm.startPrank(arbiter);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.resolve(locked, 0);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.resolve(delivered, AMOUNT);
        vm.stopPrank();
        // and not twice
        bytes32 id = _disputed();
        vm.startPrank(arbiter);
        escrow.resolve(id, 1);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.resolve(id, 1);
        vm.stopPrank();
    }

    function test_resolveArbiterRotationDoesNotAffectExisting() public {
        bytes32 id = _disputed();
        uint256 nextKey = 0x7777;
        address next = vm.addr(nextKey);
        vm.prank(owner);
        escrow.setArbiter(next);

        // the new arbiter has no power over the old agreement, by tx or by signature
        vm.prank(next);
        vm.expectRevert(SealCoveEscrow.NotArbiter.selector);
        escrow.resolve(id, 0);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.resolveWithSig(id, 0, FAR, _sig(nextKey, _resolveDigest(address(escrow), id, 0)));
        // the snapshotted one still does
        vm.prank(arbiter);
        escrow.resolve(id, 2e6);
        assertEq(uint8(_status(id)), uint8(SPLIT));
        assertEq(usdg.balanceOf(payee), 2e6);

        // new agreements use the new arbiter
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), keccak256("new"));
        p.arbiter = next;
        bytes32 id2 = _lockP(p);
        _deliver(id2, RECEIPT);
        vm.prank(payer);
        escrow.dispute(id2);
        vm.prank(arbiter);
        vm.expectRevert(SealCoveEscrow.NotArbiter.selector);
        escrow.resolve(id2, 0);
        vm.prank(next);
        escrow.resolve(id2, 0);
        assertEq(uint8(_status(id2)), uint8(REFUNDED));
    }

    function test_resolveWithSigByRelayer() public {
        bytes32 id = _disputed();
        bytes memory sig = _sig(arbiterKey, _resolveDigest(address(escrow), id, 3e6));
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Resolved(id, 3e6, 2e6);
        vm.prank(relayer);
        escrow.resolveWithSig(id, 3e6, FAR, sig);
        assertEq(uint8(_status(id)), uint8(SPLIT));
        assertEq(usdg.balanceOf(payee), 3e6);
        assertEq(usdg.balanceOf(payer), 1000e6 - 3e6);
        assertEq(_escrowBal(), 0);

        // replay after the agreement is final
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.resolveWithSig(id, 3e6, FAR, sig);
    }

    function test_resolveWithSigFullAndZero() public {
        bytes32 full = _disputed();
        escrow.resolveWithSig(full, AMOUNT, FAR, _sig(arbiterKey, _resolveDigest(address(escrow), full, AMOUNT)));
        assertEq(uint8(_status(full)), uint8(RELEASED));
        assertEq(usdg.balanceOf(payee), AMOUNT);

        bytes32 zero = _lockSalt(keccak256("zero"));
        _deliver(zero, RECEIPT);
        vm.prank(payer);
        escrow.dispute(zero);
        escrow.resolveWithSig(zero, 0, FAR, _sig(arbiterKey, _resolveDigest(address(escrow), zero, 0)));
        assertEq(uint8(_status(zero)), uint8(REFUNDED));
        assertEq(usdg.balanceOf(payee), AMOUNT);
        assertEq(usdg.balanceOf(payer), 1000e6 - AMOUNT);
    }

    function test_resolveWithSigRejections() public {
        bytes32 id = _disputed();
        // wrong signer: payer, payee, verifier, owner-less stranger
        uint256[4] memory keys = [payerKey, payeeKey, verifierKey, uint256(0xBAD)];
        for (uint256 i; i < keys.length; i++) {
            vm.expectRevert(SealCoveEscrow.BadSignature.selector);
            escrow.resolveWithSig(id, 0, FAR, _sig(keys[i], _resolveDigest(address(escrow), id, 0)));
        }
        // signed for a different split
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.resolveWithSig(id, 1, FAR, _sig(arbiterKey, _resolveDigest(address(escrow), id, 0)));
        // signed for a different agreement
        bytes32 other = _lockSalt(keccak256("two"));
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.resolveWithSig(id, 0, FAR, _sig(arbiterKey, _resolveDigest(address(escrow), other, 0)));
        // not disputed
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.resolveWithSig(other, 0, FAR, _sig(arbiterKey, _resolveDigest(address(escrow), other, 0)));
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.resolveWithSig(keccak256("nope"), 0, FAR, new bytes(65));
        assertEq(uint8(_status(id)), uint8(DISPUTED));
    }

    function test_resolveWithSigERC1271Arbiter() public {
        uint256 walletOwnerKey = 0xC0FFEE;
        address wallet = address(new MockWallet(vm.addr(walletOwnerKey)));
        vm.prank(owner);
        escrow.setArbiter(wallet);
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        p.arbiter = wallet;
        bytes32 id = _lockP(p);
        _deliver(id, RECEIPT);
        vm.prank(payer);
        escrow.dispute(id);

        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.resolveWithSig(id, 1e6, FAR, _sig(arbiterKey, _resolveDigest(address(escrow), id, 1e6)));
        escrow.resolveWithSig(id, 1e6, FAR, _sig(walletOwnerKey, _resolveDigest(address(escrow), id, 1e6)));
        assertEq(uint8(_status(id)), uint8(SPLIT));
        assertEq(usdg.balanceOf(payee), 1e6);
        // the wallet can also resolve by calling directly
        SealCoveEscrow.LockParams memory q = _p(payee, AMOUNT, _deadline(), keccak256("direct"));
        q.arbiter = wallet;
        bytes32 id2 = _lockP(q);
        _deliver(id2, RECEIPT);
        vm.prank(payer);
        escrow.dispute(id2);
        vm.prank(wallet);
        escrow.resolve(id2, 0);
        assertEq(uint8(_status(id2)), uint8(REFUNDED));
    }

    // ================================================================== expireDispute

    function test_expireDisputeAfterTimeout() public {
        bytes32 id = _disputed();
        uint64 at = _a(id).disputedAt;
        vm.expectRevert(SealCoveEscrow.TimeoutNotReached.selector);
        escrow.expireDispute(id);
        vm.warp(at + 14 days - 1);
        vm.expectRevert(SealCoveEscrow.TimeoutNotReached.selector);
        escrow.expireDispute(id);

        vm.warp(at + 14 days);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.DisputeExpired(id);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Resolved(id, AMOUNT / 2, AMOUNT - AMOUNT / 2);
        vm.prank(stranger);
        escrow.expireDispute(id);
        // a silent arbiter splits the amount: half to each side
        assertEq(uint8(_status(id)), uint8(SPLIT));
        assertEq(usdg.balanceOf(payer), 1000e6 - AMOUNT + (AMOUNT - AMOUNT / 2));
        assertEq(usdg.balanceOf(payee), AMOUNT / 2);
        assertEq(_escrowBal(), 0);

        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.expireDispute(id);
    }

    function test_expireDisputeStatusErrors() public {
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.expireDispute(keccak256("nope"));
        bytes32 locked = _inState(1);
        bytes32 delivered = _inState(2);
        vm.warp(block.timestamp + 100 days);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.expireDispute(locked);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.expireDispute(delivered);
    }

    function test_expireDisputeAfterResolveIsRejected() public {
        bytes32 id = _disputed();
        vm.prank(arbiter);
        escrow.resolve(id, AMOUNT);
        vm.warp(block.timestamp + 30 days);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.expireDispute(id);
        assertEq(usdg.balanceOf(payee), AMOUNT);
    }

    function test_timeoutClockStartsAtDisputeNotAtDelivery() public {
        bytes32 id = _delivered();
        vm.warp(_a(id).reviewEnds - 1);
        vm.prank(payer);
        escrow.dispute(id);
        uint64 at = _a(id).disputedAt;
        assertEq(at, block.timestamp);
        vm.warp(at + 14 days - 1);
        vm.expectRevert(SealCoveEscrow.TimeoutNotReached.selector);
        escrow.expireDispute(id);
    }

    /// A ruling and `expireDispute` never race: strictly before the timeout only the arbiter can act, from the timeout on
    /// only `expireDispute` can.
    function test_rulingWindowClosesExactlyAtTimeout() public {
        bytes32 id = _disputed();
        uint256 closes = uint256(_a(id).disputedAt) + 14 days;
        vm.warp(closes - 1);
        vm.expectRevert(SealCoveEscrow.TimeoutNotReached.selector);
        escrow.expireDispute(id);
        vm.prank(arbiter);
        escrow.resolve(id, 4e6);
        assertEq(usdg.balanceOf(payee), 4e6);

        bytes32 id2 = _lockSalt(keccak256("two"));
        _deliver(id2, RECEIPT);
        vm.prank(payer);
        escrow.dispute(id2);
        bytes memory sig = _sig(arbiterKey, _resolveDigest(address(escrow), id2, 1));
        vm.warp(_a(id2).disputedAt + 14 days);
        vm.prank(arbiter);
        vm.expectRevert(SealCoveEscrow.RulingWindowClosed.selector);
        escrow.resolve(id2, 1);
        vm.expectRevert(SealCoveEscrow.RulingWindowClosed.selector);
        escrow.resolveWithSig(id2, 1, FAR, sig);
        escrow.expireDispute(id2);
        assertEq(uint8(_status(id2)), uint8(SPLIT));
        vm.prank(arbiter);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.resolve(id2, 1);
    }

    // ================================================================== refund (never delivered)

    function test_refundOnlyAfterDeadlineByAnyone() public {
        bytes32 id = _lockDefault();
        vm.expectRevert(SealCoveEscrow.DeadlineNotReached.selector);
        escrow.refund(id);
        vm.warp(_a(id).deadline - 1);
        vm.expectRevert(SealCoveEscrow.DeadlineNotReached.selector);
        escrow.refund(id);

        vm.warp(_a(id).deadline);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Refunded(id, payer, AMOUNT);
        vm.prank(stranger);
        escrow.refund(id);
        assertEq(usdg.balanceOf(payer), 1000e6);
        assertEq(uint8(_status(id)), uint8(REFUNDED));

        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.refund(id);
        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.release(id);
        vm.prank(payee);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.deliver(id, RECEIPT);
    }

    function test_refundBlockedOnceDelivered() public {
        bytes32 id = _lockDefault();
        vm.warp(_a(id).deadline - 1);
        _deliver(id, RECEIPT);
        // deadline passes while the review window is still open
        vm.warp(_a(id).deadline + 1);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.refund(id);
        // and after the window as well: the payee can claim, the payer cannot be refunded by anyone
        vm.warp(_a(id).reviewEnds + 100 days);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.refund(id);
        escrow.claim(id);
        assertEq(usdg.balanceOf(payee), AMOUNT);
        assertEq(usdg.balanceOf(payer), 1000e6 - AMOUNT);
    }

    function test_refundBlockedWhenDisputed() public {
        bytes32 id = _disputed();
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.refund(id);
    }

    function test_refundUnknown() public {
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.refund(keccak256("nope"));
    }

    // ================================================================== returnToPayer

    function _returnToPayer(uint8 state) internal {
        bytes32 id = _inState(state);
        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.NotPayee.selector);
        escrow.returnToPayer(id);
        vm.prank(relayer);
        vm.expectRevert(SealCoveEscrow.NotPayee.selector);
        escrow.returnToPayer(id);
        vm.prank(arbiter);
        vm.expectRevert(SealCoveEscrow.NotPayee.selector);
        escrow.returnToPayer(id);

        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.Refunded(id, payer, AMOUNT);
        vm.prank(payee);
        escrow.returnToPayer(id);
        assertEq(usdg.balanceOf(payer), 1000e6);
        assertEq(usdg.balanceOf(payee), 0);
        assertEq(_escrowBal(), 0);
        assertEq(uint8(_status(id)), uint8(REFUNDED));

        vm.prank(payee);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.returnToPayer(id);
        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.release(id);
    }

    function test_returnToPayerWhenLocked() public {
        _returnToPayer(1);
    }

    function test_returnToPayerWhenDelivered() public {
        _returnToPayer(2);
    }

    function test_returnToPayerWhenDisputed() public {
        _returnToPayer(3);
    }

    function test_returnToPayerUnknown() public {
        vm.prank(payee);
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.returnToPayer(keccak256("nope"));
    }

    function test_returnToPayerViaContractPayee() public {
        ContractPayee c = new ContractPayee();
        bytes32 id = _lockP(_p(address(c), AMOUNT, _deadline(), SALT));
        c.set(escrow, id);
        c.giveUp();
        assertEq(usdg.balanceOf(payer), 1000e6);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        c.giveUp();
    }

    // ================================================================== finality

    function test_finalStatesNeverChange() public {
        (bytes32 released, bytes32 refunded, bytes32 split) = _finals();
        bytes32[3] memory ids = [released, refunded, split];
        vm.warp(block.timestamp + 365 days);
        for (uint256 i; i < 3; i++) {
            bytes32 id = ids[i];
            SealCoveEscrow.Agreement memory before = _a(id);
            vm.startPrank(payer);
            vm.expectRevert(SealCoveEscrow.BadStatus.selector);
            escrow.release(id);
            vm.expectRevert(SealCoveEscrow.BadStatus.selector);
            escrow.dispute(id);
            vm.stopPrank();
            vm.startPrank(payee);
            vm.expectRevert(SealCoveEscrow.BadStatus.selector);
            escrow.returnToPayer(id);
            vm.expectRevert(SealCoveEscrow.BadStatus.selector);
            escrow.deliver(id, RECEIPT3);
            vm.stopPrank();
            vm.startPrank(arbiter);
            vm.expectRevert(SealCoveEscrow.BadStatus.selector);
            escrow.resolve(id, 0);
            vm.stopPrank();
            vm.expectRevert(SealCoveEscrow.BadStatus.selector);
            escrow.claim(id);
            vm.expectRevert(SealCoveEscrow.BadStatus.selector);
            escrow.refund(id);
            vm.expectRevert(SealCoveEscrow.BadStatus.selector);
            escrow.expireDispute(id);
            SealCoveEscrow.Agreement memory after_ = _a(id);
            assertEq(uint8(after_.status), uint8(before.status));
            assertEq(after_.receiptHash, before.receiptHash);
        }
        assertEq(_escrowBal(), 0);
        assertEq(usdg.balanceOf(payee) + usdg.balanceOf(payer), 1000e6);
    }

    function test_unknownAgreementEverywhere() public {
        bytes32 id = keccak256("unknown");
        assertEq(uint8(_a(id).status), uint8(NONE));
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.claim(id);
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.releaseWithSig(id, FAR, new bytes(65));
        vm.expectRevert(SealCoveEscrow.UnknownAgreement.selector);
        escrow.resolve(id, 0);
    }

    // ================================================================== reentrancy

    function test_payoutHooksCannotReenter() public {
        TestToken tok = new TestToken();
        SealCoveEscrow e = _deploy(address(tok), 50e6, owner, arbiter, verifier);
        tok.mint(payer, 100e6);
        Reenterer att = new Reenterer();

        // att is the payee of two agreements; while the escrow pays it for the first, it tries to act on the second.
        SealCoveEscrow.LockParams memory p1 = _p(address(att), AMOUNT, _deadline(), keccak256("1"));
        SealCoveEscrow.LockParams memory p2 = _p(address(att), AMOUNT, _deadline(), keccak256("2"));
        bytes32 id1 = _idOf(address(e), p1);
        bytes32 id2 = _idOf(address(e), p2);
        e.lock(p1, 0, block.timestamp + 600, 0, bytes32(0), bytes32(0));
        e.lock(p2, 0, block.timestamp + 600, 0, bytes32(0), bytes32(0));

        bytes[] memory attacks = new bytes[](2);
        attacks[0] = abi.encodeCall(e.returnToPayer, (id2));
        attacks[1] = abi.encodeCall(e.deliver, (id2, RECEIPT));
        att.arm(address(e), attacks);

        att.call_(address(e), abi.encodeCall(e.deliver, (id1, RECEIPT)));
        vm.warp(block.timestamp + WINDOW);
        e.claim(id1); // pays att -> hook fires
        assertEq(att.attempts(), 2);
        assertEq(att.successes(), 0);
        assertEq(uint8(_agreement(e, id1).status), uint8(RELEASED));
        assertEq(uint8(_agreement(e, id2).status), uint8(LOCKED));
        assertEq(tok.balanceOf(address(att)), AMOUNT);
        assertEq(tok.balanceOf(address(e)), AMOUNT);

        // the same when the arbiter pays att out of a dispute
        SealCoveEscrow.LockParams memory p3 = _p(address(att), AMOUNT, _deadline(), keccak256("3"));
        bytes32 id3 = _idOf(address(e), p3);
        e.lock(p3, 0, block.timestamp + 600, 0, bytes32(0), bytes32(0));
        att.call_(address(e), abi.encodeCall(e.deliver, (id3, RECEIPT2)));
        vm.prank(payer);
        e.dispute(id3);
        vm.prank(arbiter);
        e.resolve(id3, AMOUNT); // pays att -> hook fires again
        assertEq(att.attempts(), 4);
        assertEq(att.successes(), 0);
        assertEq(uint8(_agreement(e, id2).status), uint8(LOCKED));
        assertEq(tok.balanceOf(address(e)), AMOUNT);
    }

    function test_payerHookCannotReenter() public {
        TestToken tok = new TestToken();
        SealCoveEscrow e = _deploy(address(tok), 50e6, owner, arbiter, verifier);
        Reenterer att = new Reenterer();
        tok.mint(address(att), 100e6);

        SealCoveEscrow.LockParams memory p1 = _p(payee, AMOUNT, _deadline(), keccak256("1"));
        SealCoveEscrow.LockParams memory p2 = _p(payee, AMOUNT, _deadline(), keccak256("2"));
        p1.payer = address(att);
        p2.payer = address(att);
        bytes32 id1 = _idOf(address(e), p1);
        bytes32 id2 = _idOf(address(e), p2);
        // the token does not check signatures, so a relayer can lock "for" the contract payer
        e.lock(p1, 0, block.timestamp + 600, 0, bytes32(0), bytes32(0));
        e.lock(p2, 0, block.timestamp + 600, 0, bytes32(0), bytes32(0));

        bytes[] memory attacks = new bytes[](2);
        attacks[0] = abi.encodeCall(e.release, (id2));
        attacks[1] = abi.encodeCall(e.dispute, (id2));
        att.arm(address(e), attacks);

        vm.prank(payee);
        e.deliver(id1, RECEIPT);
        att.call_(address(e), abi.encodeCall(e.dispute, (id1)));
        vm.warp(block.timestamp + 14 days);
        e.expireDispute(id1); // pays att its half -> hook fires
        assertEq(att.attempts(), 2);
        assertEq(att.successes(), 0);
        assertEq(uint8(_agreement(e, id1).status), uint8(SPLIT));
        assertEq(uint8(_agreement(e, id2).status), uint8(LOCKED));
        assertEq(tok.balanceOf(address(e)), AMOUNT);
    }

    // ================================================================== fuzz

    function testFuzz_lockAndSettleEveryWay(uint256 amount, uint8 path, uint256 split) public {
        amount = bound(amount, 1, 50e6);
        path = uint8(bound(path, 0, 8));
        SealCoveEscrow.LockParams memory p = _p(payee, amount, _deadline(), keccak256(abi.encode(amount, path)));
        bytes32 id = _lockP(p);
        assertEq(_escrowBal(), amount);

        if (path == 0) {
            vm.prank(payer);
            escrow.release(id);
        } else if (path == 1) {
            vm.warp(_a(id).deadline);
            escrow.refund(id);
        } else if (path == 2) {
            vm.prank(payee);
            escrow.returnToPayer(id);
        } else {
            _deliver(id, RECEIPT);
            if (path == 3) {
                vm.warp(_a(id).reviewEnds);
                escrow.claim(id);
            } else if (path == 4) {
                escrow.releaseWithAttestation(id, RECEIPT, FAR, _sig(verifierKey, _attestDigest(address(escrow), id, RECEIPT)));
            } else if (path == 5) {
                vm.prank(payer);
                escrow.dispute(id);
                vm.warp(_a(id).disputedAt + 14 days);
                escrow.expireDispute(id);
            } else {
                vm.prank(payer);
                escrow.dispute(id);
                split = path == 6 ? 0 : (path == 7 ? amount : bound(split, 0, amount));
                vm.prank(arbiter);
                escrow.resolve(id, split);
            }
        }
        // funds left exactly once, in full
        assertEq(_escrowBal(), 0);
        assertEq(usdg.balanceOf(payer) + usdg.balanceOf(payee), 1000e6);
        assertTrue(uint8(_status(id)) >= uint8(RELEASED));
        // and nothing is left to take
        vm.prank(payer);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.release(id);
        vm.prank(payee);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.returnToPayer(id);
    }

    function testFuzz_resolveSplitPaysExactlyAmount(uint256 amount, uint256 toPayee) public {
        amount = bound(amount, 1, 50e6);
        toPayee = bound(toPayee, 0, amount);
        bytes32 id = _lockP(_p(payee, amount, _deadline(), SALT));
        _deliver(id, RECEIPT);
        vm.prank(payer);
        escrow.dispute(id);
        vm.prank(arbiter);
        escrow.resolve(id, toPayee);
        assertEq(usdg.balanceOf(payee), toPayee);
        assertEq(usdg.balanceOf(payer), 1000e6 - toPayee);
        assertEq(_escrowBal(), 0);
        SealCoveEscrow.Status expected = toPayee == amount ? RELEASED : (toPayee == 0 ? REFUNDED : SPLIT);
        assertEq(uint8(_status(id)), uint8(expected));
    }

    function testFuzz_resolveRejectsAnythingAboveAmount(uint256 amount, uint256 toPayee) public {
        amount = bound(amount, 1, 50e6);
        toPayee = bound(toPayee, amount + 1, type(uint256).max);
        bytes32 id = _lockP(_p(payee, amount, _deadline(), SALT));
        _deliver(id, RECEIPT);
        vm.prank(payer);
        escrow.dispute(id);
        vm.prank(arbiter);
        vm.expectRevert(SealCoveEscrow.BadSplit.selector);
        escrow.resolve(id, toPayee);
        assertEq(_escrowBal(), amount);
    }

    function testFuzz_lockRejectsOutOfRange(uint256 amount, uint64 deadline, uint32 window) public {
        bool badAmount = amount == 0 || amount > 50e6;
        bool badDeadline = deadline <= block.timestamp || deadline > block.timestamp + 90 days;
        bool badWindow = window < 1 hours || window > 14 days;
        vm.assume(badAmount || badDeadline || badWindow);
        SealCoveEscrow.LockParams memory p = _p(payee, amount, deadline, SALT);
        p.reviewWindow = window;
        bytes4 err = badAmount
            ? SealCoveEscrow.BadAmount.selector
            : (badDeadline ? SealCoveEscrow.BadDeadline.selector : SealCoveEscrow.BadReviewWindow.selector);
        _expectLockRevert(p, err);
    }

    function testFuzz_refundBeforeDeadlineReverts(uint64 duration, uint64 elapsed) public {
        duration = uint64(bound(duration, 1, 90 days));
        uint64 dl = uint64(block.timestamp) + duration;
        bytes32 id = _lockP(_p(payee, AMOUNT, dl, SALT));
        elapsed = uint64(bound(elapsed, 0, duration - 1));
        vm.warp(block.timestamp + elapsed);
        vm.expectRevert(SealCoveEscrow.DeadlineNotReached.selector);
        escrow.refund(id);
    }

    function testFuzz_deliveryWindowFollowsLatestDelivery(uint32 window, uint256 gap) public {
        window = uint32(bound(window, 1 hours, 14 days));
        gap = bound(gap, 0, 5 days);
        SealCoveEscrow.LockParams memory p = _p(payee, AMOUNT, _deadline(), SALT);
        p.reviewWindow = window;
        bytes32 id = _lockP(p);
        _deliver(id, RECEIPT);
        assertEq(_a(id).reviewEnds, block.timestamp + window);
        vm.warp(block.timestamp + gap);
        _deliver(id, RECEIPT2);
        assertEq(_a(id).reviewEnds, block.timestamp + window);
    }

    function testFuzz_timeoutBoundary(uint256 dt) public {
        bytes32 id = _disputed();
        uint64 at = _a(id).disputedAt;
        dt = bound(dt, 0, 30 days);
        vm.warp(at + dt);
        if (dt < 14 days) vm.expectRevert(SealCoveEscrow.TimeoutNotReached.selector);
        escrow.expireDispute(id);
        assertEq(uint8(_status(id)), uint8(dt < 14 days ? DISPUTED : SPLIT));
    }

    /// Random action sequence on three agreements. The escrow balance always equals the sum of live amounts, and once
    /// an agreement is final no later action pays out anything.
    function testFuzz_randomSequenceConservesFunds(uint256 seed) public {
        bytes32[3] memory ids = [_lockSalt(keccak256("s0")), _lockSalt(keccak256("s1")), _lockSalt(keccak256("s2"))];
        uint256 supply = usdg.balanceOf(payer) + usdg.balanceOf(payee) + _escrowBal();
        for (uint256 step; step < 24; step++) {
            seed = uint256(keccak256(abi.encode(seed, step)));
            uint256 op = (seed >> 8) % 12;
            uint256 dt = (seed >> 24) % 5 days;
            if (op == 11) {
                vm.warp(block.timestamp + dt);
                continue;
            }
            bytes32 id = ids[seed % 3];
            (address caller, bytes memory data) = _action(op, id, seed, step);
            _attemptAndCheck(id, caller, data);
            assertEq(_escrowBal(), _liveSum(ids));
            assertEq(usdg.balanceOf(payer) + usdg.balanceOf(payee) + _escrowBal(), supply);
            vm.warp(block.timestamp + dt / 4);
        }
        // everything still live can be settled by the payer exactly once
        for (uint256 i; i < 3; i++) {
            if (_status(ids[i]) < RELEASED) {
                vm.prank(payer);
                escrow.release(ids[i]);
            }
        }
        assertEq(_escrowBal(), 0);
        assertEq(usdg.balanceOf(payer) + usdg.balanceOf(payee), supply);
    }

    function _action(uint256 op, bytes32 id, uint256 seed, uint256 step)
        internal
        view
        returns (address caller, bytes memory data)
    {
        bytes32 receipt = keccak256(abi.encode((seed >> 16) & 1, step));
        caller = relayer;
        if (op == 0) {
            caller = payee;
            data = abi.encodeCall(escrow.deliver, (id, receipt));
        } else if (op == 1) {
            data = abi.encodeCall(
                escrow.deliverWithSig, (id, receipt, FAR, _sig(payeeKey, _deliverDigest(address(escrow), id, receipt)))
            );
        } else if (op == 2) {
            caller = payer;
            data = abi.encodeCall(escrow.dispute, (id));
        } else if (op == 3) {
            data = abi.encodeCall(escrow.claim, (id));
        } else if (op == 4) {
            caller = payer;
            data = abi.encodeCall(escrow.release, (id));
        } else if (op == 5) {
            bytes32 stored = _a(id).receiptHash;
            data = abi.encodeCall(
                escrow.releaseWithAttestation,
                (id, stored, FAR, _sig(verifierKey, _attestDigest(address(escrow), id, stored)))
            );
        } else if (op == 6) {
            caller = arbiter;
            data = abi.encodeCall(escrow.resolve, (id, (seed >> 40) % (AMOUNT + 1)));
        } else if (op == 7) {
            data = abi.encodeCall(escrow.expireDispute, (id));
        } else if (op == 8) {
            data = abi.encodeCall(escrow.refund, (id));
        } else if (op == 9) {
            caller = payee;
            data = abi.encodeCall(escrow.returnToPayer, (id));
        } else {
            data = abi.encodeCall(escrow.releaseWithSig, (id, FAR, _sig(payerKey, _releaseDigest(address(escrow), id, payee))));
        }
    }

    /// Fires one raw call; a failed call changes nothing, a successful one either moves exactly `AMOUNT` out of the
    /// escrow (and the status to a final one) or moves nothing.
    function _attemptAndCheck(bytes32 id, address caller, bytes memory data) internal {
        SealCoveEscrow.Status stBefore = _status(id);
        uint256 balBefore = _escrowBal();
        vm.prank(caller);
        (bool ok,) = address(escrow).call(data);
        uint256 balAfter = _escrowBal();
        SealCoveEscrow.Status stAfter = _status(id);
        if (!ok) {
            assertEq(uint8(stAfter), uint8(stBefore));
            assertEq(balAfter, balBefore);
        } else if (stBefore < RELEASED && stAfter >= RELEASED) {
            assertEq(balBefore - balAfter, AMOUNT);
        } else {
            assertEq(balAfter, balBefore);
        }
        if (stBefore >= RELEASED) assertEq(uint8(stAfter), uint8(stBefore));
    }

    function _liveSum(bytes32[3] memory ids) internal view returns (uint256 sum) {
        for (uint256 i; i < 3; i++) {
            SealCoveEscrow.Agreement memory a = _a(ids[i]);
            if (a.status >= LOCKED && a.status <= DISPUTED) sum += a.amount;
        }
    }
    // ================================================================== v2.1

    // ---- timeout split (C-4)

    function test_timeoutPayeeShareConstant() public view {
        assertEq(escrow.TIMEOUT_PAYEE_BPS(), 5_000);
    }

    /// The timeout split is exact for every amount: payee gets floor(amount * 50%), payer the rest, nothing is lost.
    function testFuzz_expireDisputeSplitsExactly(uint256 amount) public {
        amount = bound(amount, 1, 50e6);
        SealCoveEscrow.LockParams memory p = _p(payee, amount, _deadline(), keccak256("fuzz-split"));
        bytes32 id = _lockP(p);
        _deliver(id, RECEIPT);
        vm.prank(payer);
        escrow.dispute(id);
        vm.warp(_a(id).disputedAt + 14 days);
        uint256 payerBefore = usdg.balanceOf(payer);
        escrow.expireDispute(id);
        uint256 toPayee = usdg.balanceOf(payee);
        assertEq(toPayee, amount / 2);
        assertEq(usdg.balanceOf(payer) - payerBefore, amount - amount / 2);
        assertEq(_escrowBal(), 0);
        // 1 unit goes entirely to the payer, so the final status is a refund, not a split
        assertEq(uint8(_status(id)), uint8(amount == 1 ? REFUNDED : SPLIT));
    }

    function test_arbiterRulingBeforeTimeoutStillDecidesEverything() public {
        bytes32 id = _disputed();
        vm.warp(_a(id).disputedAt + 14 days - 1);
        vm.prank(arbiter);
        escrow.resolve(id, 0);
        assertEq(usdg.balanceOf(payee), 0);
        assertEq(uint8(_status(id)), uint8(REFUNDED));
    }

    // ---- ownership: two steps, never the arbiter

    function test_constructorRejectsOwnerEqualsArbiter() public {
        vm.expectRevert(SealCoveEscrow.OwnerIsArbiter.selector);
        _deploy(address(usdg), 50e6, arbiter, arbiter, verifier);
    }

    function test_ownershipTransferNeedsAcceptance() public {
        address next = makeAddr("safe");
        vm.prank(stranger);
        vm.expectRevert(SealCoveEscrow.NotOwner.selector);
        escrow.transferOwnership(next);

        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.OwnershipTransferStarted(owner, next);
        vm.prank(owner);
        escrow.transferOwnership(next);
        // nothing changes until the new owner accepts
        assertEq(escrow.owner(), owner);
        assertEq(escrow.pendingOwner(), next);
        vm.prank(stranger);
        vm.expectRevert(SealCoveEscrow.NotPendingOwner.selector);
        escrow.acceptOwnership();
        vm.prank(owner);
        escrow.setCap(9e6); // the old owner is still in charge

        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.OwnershipTransferred(owner, next);
        vm.prank(next);
        escrow.acceptOwnership();
        assertEq(escrow.owner(), next);
        assertEq(escrow.pendingOwner(), address(0));
        vm.prank(owner);
        vm.expectRevert(SealCoveEscrow.NotOwner.selector);
        escrow.setCap(1);
        vm.prank(next);
        escrow.setCap(1);
        // an accepted pending slot cannot be reused
        vm.prank(next);
        vm.expectRevert(SealCoveEscrow.NotPendingOwner.selector);
        escrow.acceptOwnership();
    }

    function test_ownershipTransferCanBeCancelledAndNeverReachesTheArbiter() public {
        address next = makeAddr("safe");
        vm.startPrank(owner);
        escrow.transferOwnership(next);
        escrow.transferOwnership(address(0));
        vm.stopPrank();
        vm.prank(next);
        vm.expectRevert(SealCoveEscrow.NotPendingOwner.selector);
        escrow.acceptOwnership();

        vm.prank(owner);
        vm.expectRevert(SealCoveEscrow.OwnerIsArbiter.selector);
        escrow.transferOwnership(arbiter);
        vm.prank(owner);
        vm.expectRevert(SealCoveEscrow.OwnerIsArbiter.selector);
        escrow.setArbiter(owner);

        // the arbiter changed after the transfer was started: acceptance is refused for the new arbiter
        vm.prank(owner);
        escrow.transferOwnership(makeAddr("future-arbiter"));
        // (setArbiter cannot be called by the pending owner, so the owner makes the pending address the arbiter)
        vm.prank(owner);
        escrow.setArbiter(makeAddr("future-arbiter"));
        vm.prank(makeAddr("future-arbiter"));
        vm.expectRevert(SealCoveEscrow.OwnerIsArbiter.selector);
        escrow.acceptOwnership();
    }

    // ---- signature deadlines

    function test_everySignedMessageExpires() public {
        uint256 vb = block.timestamp + 1 hours;
        bytes32 id = _lockDefault();
        bytes memory dsig = _sig(payeeKey, _deliverDigest(address(escrow), id, RECEIPT, vb));
        vm.warp(vb + 1);
        vm.expectRevert(SealCoveEscrow.SignatureExpired.selector);
        escrow.deliverWithSig(id, RECEIPT, vb, dsig);
        vm.warp(vb);
        escrow.deliverWithSig(id, RECEIPT, vb, dsig); // valid through the second `validBefore` itself

        bytes32 id2 = _lockSalt(keccak256("two"));
        uint256 vb2 = block.timestamp + 1 hours;
        bytes memory rsig = _sig(payerKey, _releaseDigest(address(escrow), id2, payee, bytes32(0), vb2));
        vm.warp(vb2 + 1);
        vm.expectRevert(SealCoveEscrow.SignatureExpired.selector);
        escrow.releaseWithSig(id2, vb2, rsig);
    }

    function test_disputeResolveAttestSignaturesExpire() public {
        bytes32 id = _delivered();
        uint256 vb = block.timestamp + 1 hours;
        bytes memory dsig = _sig(payerKey, _disputeDigest(address(escrow), id, RECEIPT, vb));
        bytes memory asig = _sig(verifierKey, _attestDigest(address(escrow), id, RECEIPT, vb));
        vm.warp(vb + 1);
        vm.expectRevert(SealCoveEscrow.SignatureExpired.selector);
        escrow.releaseWithAttestation(id, RECEIPT, vb, asig);
        // the review window (3 days) is still open, so only the signature's own deadline stops the dispute
        vm.expectRevert(SealCoveEscrow.SignatureExpired.selector);
        escrow.disputeWithSig(id, vb, dsig);

        bytes32 id2 = _disputed();
        id2; // a second, disputed agreement exists; rule it with an expiring signature
        bytes32 id3 = _lockSalt(keccak256("three"));
        _deliver(id3, RECEIPT);
        vm.prank(payer);
        escrow.dispute(id3);
        uint256 vb3 = block.timestamp + 1 hours;
        bytes memory rsig = _sig(arbiterKey, _resolveDigest(address(escrow), id3, 1e6, vb3));
        vm.warp(vb3 + 1);
        vm.expectRevert(SealCoveEscrow.SignatureExpired.selector);
        escrow.resolveWithSig(id3, 1e6, vb3, rsig);
    }

    function test_signedValidBeforeIsPartOfTheDigest() public {
        bytes32 id = _lockDefault();
        bytes memory sig = _sig(payeeKey, _deliverDigest(address(escrow), id, RECEIPT, block.timestamp + 100));
        // a relayer cannot stretch the deadline the signer chose
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.deliverWithSig(id, RECEIPT, FAR, sig);
    }

    // ---- release / dispute signatures are bound to the receipt

    function test_releaseSignatureCannotPayForALaterDelivery() public {
        bytes32 id = _lockDefault();
        // the payer pre-approved while nothing was delivered yet
        bytes memory early = _sig(payerKey, _releaseDigest(address(escrow), id, payee));
        _deliver(id, RECEIPT);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, early);
        assertEq(uint8(_status(id)), uint8(DELIVERED));
        // signed for the delivered receipt, it works
        escrow.releaseWithSig(id, FAR, _sig(payerKey, _releaseDigest(address(escrow), id, payee)));
        assertEq(uint8(_status(id)), uint8(RELEASED));
    }

    function test_releaseSignatureForOldReceiptFailsAfterRedelivery() public {
        bytes32 id = _delivered();
        bytes memory forFirst = _sig(payerKey, _releaseDigest(address(escrow), id, payee));
        _deliver(id, RECEIPT2);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, forFirst);
        escrow.releaseWithSig(id, FAR, _sig(payerKey, _releaseDigest(address(escrow), id, payee)));
        assertEq(usdg.balanceOf(payee), AMOUNT);
    }

    function test_disputeSignatureForOldReceiptFailsAfterRedelivery() public {
        bytes32 id = _delivered();
        bytes memory forFirst = _sig(payerKey, _disputeDigest(address(escrow), id));
        _deliver(id, RECEIPT2);
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.disputeWithSig(id, FAR, forFirst);
        escrow.disputeWithSig(id, FAR, _sig(payerKey, _disputeDigest(address(escrow), id)));
        assertEq(uint8(_status(id)), uint8(DISPUTED));
    }

    // ---- revocation

    function test_revokedVerifierCannotAttest() public {
        bytes32 id = _delivered();
        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.SignerRevoked(verifier, true);
        vm.prank(owner);
        escrow.setRevoked(verifier, true);
        assertTrue(escrow.revoked(verifier));
        bytes memory sig = _sig(verifierKey, _attestDigest(address(escrow), id, RECEIPT));
        vm.expectRevert(SealCoveEscrow.SignerIsRevoked.selector);
        escrow.releaseWithAttestation(id, RECEIPT, FAR, sig);
        // the review window still ends in a payee claim
        vm.warp(block.timestamp + WINDOW);
        escrow.claim(id);
        assertEq(usdg.balanceOf(payee), AMOUNT);
    }

    function test_restoringAVerifierWorksAgain() public {
        bytes32 id = _delivered();
        vm.startPrank(owner);
        escrow.setRevoked(verifier, true);
        escrow.setRevoked(verifier, false);
        vm.stopPrank();
        escrow.releaseWithAttestation(id, RECEIPT, FAR, _sig(verifierKey, _attestDigest(address(escrow), id, RECEIPT)));
        assertEq(uint8(_status(id)), uint8(RELEASED));
    }

    function test_onlyOwnerRevokes() public {
        vm.prank(arbiter);
        vm.expectRevert(SealCoveEscrow.NotOwner.selector);
        escrow.setRevoked(verifier, true);
        vm.prank(stranger);
        vm.expectRevert(SealCoveEscrow.NotOwner.selector);
        escrow.reassignArbiter(keccak256("x"));
    }

    function test_revokedKeysCannotBeUsedForNewAgreements() public {
        vm.startPrank(owner);
        escrow.setRevoked(verifier, true);
        vm.expectRevert(SealCoveEscrow.BadVerifier.selector);
        escrow.setVerifier(verifier);
        vm.stopPrank();
        _expectLockRevert(_p(payee, AMOUNT, _deadline(), SALT), SealCoveEscrow.BadVerifier.selector);

        vm.startPrank(owner);
        escrow.setRevoked(verifier, false);
        escrow.setRevoked(arbiter, true);
        vm.expectRevert(SealCoveEscrow.BadArbiter.selector);
        escrow.setArbiter(arbiter);
        vm.stopPrank();
        _expectLockRevert(_p(payee, AMOUNT, _deadline(), SALT), SealCoveEscrow.BadArbiter.selector);
    }

    function test_revokedArbiterCannotRuleAndTheOwnerCanReassign() public {
        bytes32 id = _disputed();
        address next = makeAddr("next-arbiter");
        uint256 nextKey = 0x7777;
        next = vm.addr(nextKey);
        vm.startPrank(owner);
        escrow.setArbiter(next);
        vm.expectRevert(SealCoveEscrow.ArbiterNotRevoked.selector);
        escrow.reassignArbiter(id); // the agreement's arbiter is not revoked yet
        escrow.setRevoked(arbiter, true);
        vm.stopPrank();

        bytes memory sig = _sig(arbiterKey, _resolveDigest(address(escrow), id, 1e6));
        vm.prank(arbiter);
        vm.expectRevert(SealCoveEscrow.SignerIsRevoked.selector);
        escrow.resolve(id, 1e6);
        vm.expectRevert(SealCoveEscrow.SignerIsRevoked.selector);
        escrow.resolveWithSig(id, 1e6, FAR, sig);

        vm.expectEmit(true, true, true, true, address(escrow));
        emit SealCoveEscrow.ArbiterReassigned(id, arbiter, next);
        vm.prank(owner);
        escrow.reassignArbiter(id);
        assertEq(_a(id).arbiter, next);

        // the reassigned arbiter rules; the old one is still locked out
        vm.prank(arbiter);
        vm.expectRevert(SealCoveEscrow.NotArbiter.selector);
        escrow.resolve(id, 1e6);
        escrow.resolveWithSig(id, 1e6, FAR, _sig(nextKey, _resolveDigest(address(escrow), id, 1e6)));
        assertEq(usdg.balanceOf(payee), 1e6);
        assertEq(uint8(_status(id)), uint8(SPLIT));
    }

    function test_reassignRulesAndDeadlineAreNotExtended() public {
        bytes32 id = _disputed();
        bytes32 delivered = _inState(2); // locked while the current arbiter is still the original one
        uint256 disputedAt = _a(id).disputedAt;
        vm.startPrank(owner);
        escrow.setArbiter(makeAddr("next"));
        escrow.setRevoked(arbiter, true);
        vm.warp(disputedAt + 13 days);
        escrow.reassignArbiter(id);
        vm.stopPrank();
        assertEq(_a(id).disputedAt, disputedAt);
        // reassigning does not restart the clock
        vm.warp(disputedAt + 14 days);
        address next = _a(id).arbiter;
        vm.prank(next);
        vm.expectRevert(SealCoveEscrow.RulingWindowClosed.selector);
        escrow.resolve(id, 1);
        escrow.expireDispute(id);
        assertEq(uint8(_status(id)), uint8(SPLIT));
        // only a disputed agreement can be reassigned
        vm.prank(owner);
        vm.expectRevert(SealCoveEscrow.BadStatus.selector);
        escrow.reassignArbiter(delivered);
    }

    function test_reassignRefusesAPartyOrARevokedCurrentArbiter() public {
        bytes32 id = _disputed();
        vm.startPrank(owner);
        escrow.setRevoked(arbiter, true); // current arbiter == the agreement's arbiter, now revoked
        vm.expectRevert(SealCoveEscrow.BadArbiter.selector);
        escrow.reassignArbiter(id);
        // a fresh arbiter that is the payer of this agreement is refused
        escrow.setArbiter(payer);
        vm.expectRevert(SealCoveEscrow.BadArbiter.selector);
        escrow.reassignArbiter(id);
        vm.stopPrank();
    }

    function test_ownerIsNotTheArbiterEvenWhenRevoking() public {
        bytes32 id = _disputed();
        vm.prank(owner);
        vm.expectRevert(SealCoveEscrow.NotArbiter.selector);
        escrow.resolve(id, 1);
    }

    // ---- ERC-1271 / EIP-7702

    function test_delegatedEOAKeepsWorkingWithItsOwnKey() public {
        // EIP-7702 delegation puts code on the EOA; its key still signs for it
        bytes32 id = _lockDefault();
        bytes memory sig = _sig(payerKey, _releaseDigest(address(escrow), id, payee));
        vm.etch(payer, abi.encodePacked(hex"ef0100", address(0xdEaD)));
        escrow.releaseWithSig(id, FAR, sig);
        assertEq(uint8(_status(id)), uint8(RELEASED));
    }

    function test_oversizedReturnDataIsNotCopied() public {
        bytes32 id = _lockDefault();
        bytes memory sig = _sig(arbiterKey, _releaseDigest(address(escrow), id, payee));
        vm.etch(payer, address(new ReturnBomb()).code);
        // a wrong-key signature falls to ERC-1271; the bomb answers with ~1 MB of garbage
        uint256 gasBefore = gasleft();
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, sig);
        assertLt(gasBefore - gasleft(), 2_000_000);
    }

    function test_gasGuzzlingSignerCannotBurnTheRelayer() public {
        bytes32 id = _lockDefault();
        bytes memory sig = _sig(arbiterKey, _releaseDigest(address(escrow), id, payee));
        vm.etch(payer, address(new GasGuzzler()).code);
        uint256 gasBefore = gasleft();
        vm.expectRevert(SealCoveEscrow.BadSignature.selector);
        escrow.releaseWithSig(id, FAR, sig);
        // the staticcall is capped at 300k gas, far below what an unbounded loop would take
        assertLt(gasBefore - gasleft(), 500_000);
    }

}

/// ERC-1271 signer that returns a huge blob.
contract ReturnBomb {
    fallback() external {
        assembly {
            return(0, 1000000)
        }
    }
}

/// ERC-1271 signer that burns all the gas it is given.
contract GasGuzzler {
    fallback() external {
        assembly {
            for {} 1 {} {}
        }
    }
}
