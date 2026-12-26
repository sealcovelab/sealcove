// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC3009, IERC1271} from "./SealCoveEscrow.sol";

/// @title SeaLCove escrow v2.2 (NOT DEPLOYED, unaudited). The live contract is v2.1 in SealCoveEscrow.sol.
/// @notice v2.1 plus mutual settlement: payer and payee can divide a live agreement between them without the
///         arbiter, each signing `Settle(id, toPayee, receiptHash, validBefore)`. See docs/design/escrow-v2.2.md.
///
/// @notice Holds USDG per milestone.
///
///         Lifecycle: Locked -> Delivered -> (Disputed) -> Released | Refunded | Split.
///         - The payee delivers a receipt hash before the deadline; every delivery opens (or restarts) a
///           review window during which the payer may release, or dispute.
///         - After the window, anyone may `claim` for the payee. A verifier key chosen at lock time may
///           release early by attesting the exact receipt hash.
///         - A dispute is settled by the arbiter fixed at lock time (any split of the amount between the two
///           parties) strictly before ARBITER_TIMEOUT has passed; from that moment only `expireDispute` is possible
///           (it splits the amount TIMEOUT_PAYEE_BPS to the payee, the rest to the payer), so a late ruling can never
///           race it and a silent arbiter favours neither side.
///         - Never-delivered work is refunded to the payer after the deadline; the payee can always give up
///           (`returnToPayer`).
///         The owner can only change the cap and the arbiter / verifier used by FUTURE agreements, revoke a
///         compromised arbiter / verifier key (`setRevoked`) and hand a disputed agreement whose arbiter was revoked
///         to the current arbiter (`reassignArbiter`); it can never move funds. The owner is a two-step transferable
///         role and is never the arbiter. Every agreement snapshots its arbiter and verifier.
///         Every signed relay message (deliver, dispute, release, attest, resolve) carries a `validBefore` deadline;
///         release and dispute are also bound to the receipt hash they were signed for.
contract SealCoveEscrowV22 {
    enum Status {
        None,
        Locked,
        Delivered,
        Disputed,
        Released,
        Refunded,
        Split
    }

    struct Agreement {
        address payer;
        address payee;
        uint128 amount;
        uint64 deadline;
        Status status;
        bytes32 termsHash;
        uint32 reviewWindow;
        uint64 reviewEnds;
        uint64 disputedAt;
        address arbiter;
        address verifier;
        bytes32 receiptHash;
    }

    struct LockParams {
        address payer;
        address payee;
        uint256 amount;
        uint64 deadline;
        bytes32 termsHash;
        bytes32 salt;
        uint32 reviewWindow;
        address arbiter;
        address verifier;
    }

    uint256 public constant MAX_DURATION = 90 days;
    uint256 public constant MIN_REVIEW = 1 hours;
    uint256 public constant MAX_REVIEW = 14 days;
    uint256 public constant ARBITER_TIMEOUT = 14 days;
    /// @notice Share (basis points) the payee receives when the arbiter does not rule in time; the payer gets the rest.
    ///         A free dispute against a silent arbiter therefore costs the payer half instead of winning everything,
    ///         and the payee still recovers half of delivered work.
    uint256 public constant TIMEOUT_PAYEE_BPS = 5_000;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant RELEASE_TYPEHASH =
        keccak256("Release(bytes32 id,address payee,bytes32 receiptHash,uint256 validBefore)");
    bytes32 private constant DELIVER_TYPEHASH = keccak256("Deliver(bytes32 id,bytes32 receiptHash,uint256 validBefore)");
    bytes32 private constant DISPUTE_TYPEHASH = keccak256("Dispute(bytes32 id,bytes32 receiptHash,uint256 validBefore)");
    bytes32 private constant ATTEST_TYPEHASH = keccak256("Attest(bytes32 id,bytes32 receiptHash,uint256 validBefore)");
    bytes32 private constant RESOLVE_TYPEHASH = keccak256("Resolve(bytes32 id,uint256 toPayee,uint256 validBefore)");
    bytes32 private constant NAME_HASH = keccak256("SeaLCove Escrow");
    bytes32 private constant VERSION_HASH = keccak256("2.2");
    bytes32 private constant SETTLE_TYPEHASH =
        keccak256("Settle(bytes32 id,uint256 toPayee,bytes32 receiptHash,uint256 validBefore)");
    /// @dev Gas given to an ERC-1271 `isValidSignature` call; the answer is read as one 32-byte word.
    uint256 private constant ERC1271_GAS = 300_000;
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    // `how` codes of the Released event.
    uint8 private constant HOW_PAYER = 0;
    uint8 private constant HOW_PAYER_SIG = 1;
    uint8 private constant HOW_CLAIM = 2;
    uint8 private constant HOW_ATTESTATION = 3;
    uint8 private constant HOW_ARBITER = 4;
    uint8 private constant HOW_SETTLEMENT = 5;

    address public immutable usdg;
    address public owner;
    address public pendingOwner;
    uint256 public cap;
    address public arbiter;
    address public verifier;

    /// @notice Keys the owner has revoked: a revoked verifier can no longer attest and a revoked arbiter can no longer
    ///         rule (on agreements that already snapshotted it); neither can be used for new agreements.
    mapping(address => bool) public revoked;

    mapping(bytes32 => Agreement) public agreements;
    /// @dev A receipt hash can be delivered once per agreement, so a payee signature cannot be replayed
    ///      (by anyone) to roll the receipt back or to keep restarting the review window.
    mapping(bytes32 => mapping(bytes32 => bool)) private _delivered;

    uint256 private _entered = 1;

    event Locked(
        bytes32 indexed id,
        address indexed payer,
        address indexed payee,
        uint256 amount,
        uint64 deadline,
        bytes32 termsHash,
        uint32 reviewWindow,
        address arbiter,
        address verifier
    );
    event Delivered(bytes32 indexed id, bytes32 receiptHash, uint64 reviewEnds);
    event Disputed(bytes32 indexed id);
    /// @dev how: 0 payer, 1 payer signature, 2 claim after the review window, 3 verifier attestation, 4 arbiter (full),
    ///      5 settlement between the parties (full)
    event Released(bytes32 indexed id, address indexed payee, uint256 amount, uint8 how);
    event Refunded(bytes32 indexed id, address indexed payer, uint256 amount);
    event Resolved(bytes32 indexed id, uint256 toPayee, uint256 toPayer);
    /// @dev A division both parties signed. Like a ruling, it also emits Released or Refunded when one side gets all.
    event Settled(bytes32 indexed id, uint256 toPayee, uint256 toPayer);
    /// @dev Emitted by `expireDispute` just before the `Resolved` event of the timeout split.
    event DisputeExpired(bytes32 indexed id);
    event CapChanged(uint256 cap);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event SignerRevoked(address indexed signer, bool revoked);
    event ArbiterReassigned(bytes32 indexed id, address indexed previousArbiter, address indexed newArbiter);
    event ArbiterChanged(address arbiter);
    event VerifierChanged(address verifier);

    error AgreementExists();
    error UnknownAgreement();
    error BadStatus();
    error BadPayee();
    error BadAmount();
    error BadDeadline();
    error BadReviewWindow();
    error BadArbiter();
    error BadVerifier();
    error BadSplit();
    error BadSignature();
    error NotPayer();
    error NotPayee();
    error NotArbiter();
    error NotOwner();
    error NotPendingOwner();
    error OwnerIsArbiter();
    error SignerIsRevoked();
    error SignatureExpired();
    error RulingWindowClosed();
    error ArbiterNotRevoked();
    error NoVerifier();
    error ReceiptMismatch();
    error ReceiptReused();
    error DeadlinePassed();
    error DeadlineNotReached();
    error ReviewOver();
    error ReviewNotOver();
    error TimeoutNotReached();

    modifier nonReentrant() {
        require(_entered == 1);
        _entered = 2;
        _;
        _entered = 1;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @param verifier_ may be address(0): no agreement can then use verifier attestation until the owner sets one.
    constructor(address usdg_, uint256 cap_, address owner_, address arbiter_, address verifier_) {
        require(usdg_ != address(0) && owner_ != address(0) && arbiter_ != address(0));
        if (owner_ == arbiter_) revert OwnerIsArbiter();
        usdg = usdg_;
        owner = owner_;
        cap = cap_;
        arbiter = arbiter_;
        verifier = verifier_;
        emit CapChanged(cap_);
        emit ArbiterChanged(arbiter_);
        emit VerifierChanged(verifier_);
    }

    // ------------------------------------------------------------------ ownership (two steps)

    /// @notice Starts a transfer; the new owner must call `acceptOwnership`. `address(0)` cancels a pending transfer.
    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == arbiter) revert OwnerIsArbiter();
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        if (msg.sender == arbiter) revert OwnerIsArbiter();
        address previous = owner;
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnershipTransferred(previous, msg.sender);
    }

    // ------------------------------------------------------------------ owner (future agreements, revocation)

    function setCap(uint256 newCap) external onlyOwner {
        cap = newCap;
        emit CapChanged(newCap);
    }

    function setArbiter(address newArbiter) external onlyOwner {
        if (newArbiter == address(0) || revoked[newArbiter]) revert BadArbiter();
        if (newArbiter == owner) revert OwnerIsArbiter();
        arbiter = newArbiter;
        emit ArbiterChanged(newArbiter);
    }

    function setVerifier(address newVerifier) external onlyOwner {
        if (revoked[newVerifier]) revert BadVerifier();
        verifier = newVerifier;
        emit VerifierChanged(newVerifier);
    }

    /// @notice Revokes (or restores) a key that already sits in agreements as arbiter or verifier. A revoked verifier
    ///         can no longer release by attestation; a revoked arbiter can no longer rule, so its disputed
    ///         agreements move on with `reassignArbiter` (or expire to a payer refund). Funds are never touched.
    function setRevoked(address signer, bool value) external onlyOwner {
        revoked[signer] = value;
        emit SignerRevoked(signer, value);
    }

    /// @notice Hands a disputed agreement whose arbiter was revoked to the current arbiter. The ruling deadline
    ///         (disputedAt + ARBITER_TIMEOUT) is not extended.
    function reassignArbiter(bytes32 id) external onlyOwner {
        Agreement storage a = _exact(id, Status.Disputed);
        address previous = a.arbiter;
        if (!revoked[previous]) revert ArbiterNotRevoked();
        address next = arbiter;
        if (revoked[next] || next == a.payer || next == a.payee) revert BadArbiter();
        a.arbiter = next;
        emit ArbiterReassigned(id, previous, next);
    }

    // ------------------------------------------------------------------ lock

    function agreementId(LockParams calldata p) external view returns (bytes32) {
        return _agreementId(p);
    }

    /// @notice Anyone may submit (the protocol relayer pays gas). The EIP-3009 nonce is the agreement id, so the
    ///         payer's authorization binds payee, amount, deadline, termsHash, review window, arbiter and verifier.
    function lock(
        LockParams calldata p,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant returns (bytes32 id) {
        id = _agreementId(p);
        if (agreements[id].status != Status.None) revert AgreementExists();
        if (p.payee == address(0) || p.payee == p.payer) revert BadPayee();
        if (p.amount == 0 || p.amount > cap || p.amount > type(uint128).max) revert BadAmount();
        if (p.deadline <= block.timestamp || p.deadline > block.timestamp + MAX_DURATION) revert BadDeadline();
        if (p.reviewWindow < MIN_REVIEW || p.reviewWindow > MAX_REVIEW) revert BadReviewWindow();
        // The arbiter must be the current one and neither party; the verifier (if any) the current one and not the payee.
        if (p.arbiter != arbiter || p.arbiter == p.payer || p.arbiter == p.payee) revert BadArbiter();
        if (p.verifier != address(0) && (p.verifier != verifier || p.verifier == p.payee)) revert BadVerifier();
        if (revoked[p.arbiter]) revert BadArbiter();
        if (p.verifier != address(0) && revoked[p.verifier]) revert BadVerifier();

        agreements[id] = Agreement({
            payer: p.payer,
            payee: p.payee,
            amount: uint128(p.amount),
            deadline: p.deadline,
            status: Status.Locked,
            termsHash: p.termsHash,
            reviewWindow: p.reviewWindow,
            reviewEnds: 0,
            disputedAt: 0,
            arbiter: p.arbiter,
            verifier: p.verifier,
            receiptHash: bytes32(0)
        });

        IERC3009 token = IERC3009(usdg);
        uint256 before = token.balanceOf(address(this));
        token.receiveWithAuthorization(p.payer, address(this), p.amount, validAfter, validBefore, id, v, r, s);
        if (token.balanceOf(address(this)) != before + p.amount) revert BadAmount();

        _emitLocked(id, p);
    }

    // ------------------------------------------------------------------ deliver / dispute

    function deliver(bytes32 id, bytes32 receiptHash) external nonReentrant {
        Agreement storage a = _deliverable(id);
        if (msg.sender != a.payee) revert NotPayee();
        _deliver(id, a, receiptHash);
    }

    function deliverWithSig(bytes32 id, bytes32 receiptHash, uint256 validBefore, bytes calldata signature)
        external
        nonReentrant
    {
        Agreement storage a = _deliverable(id);
        _notExpired(validBefore);
        bytes32 digest = _digest(keccak256(abi.encode(DELIVER_TYPEHASH, id, receiptHash, validBefore)));
        if (!_validSignature(a.payee, digest, signature)) revert BadSignature();
        _deliver(id, a, receiptHash);
    }

    function dispute(bytes32 id) external nonReentrant {
        Agreement storage a = _inReview(id);
        if (msg.sender != a.payer) revert NotPayer();
        _dispute(id, a);
    }

    /// @dev Bound to the receipt on chain when it was signed: a signature for an earlier delivery cannot dispute a
    ///      redelivery.
    function disputeWithSig(bytes32 id, uint256 validBefore, bytes calldata signature) external nonReentrant {
        Agreement storage a = _inReview(id);
        _notExpired(validBefore);
        bytes32 digest = _digest(keccak256(abi.encode(DISPUTE_TYPEHASH, id, a.receiptHash, validBefore)));
        if (!_validSignature(a.payer, digest, signature)) revert BadSignature();
        _dispute(id, a);
    }

    // ------------------------------------------------------------------ payouts to the payee

    /// @notice Anyone, once the review window of the latest delivery has passed without a dispute.
    function claim(bytes32 id) external nonReentrant {
        Agreement storage a = _exact(id, Status.Delivered);
        if (block.timestamp < a.reviewEnds) revert ReviewNotOver();
        _release(id, a, HOW_CLAIM);
    }

    function release(bytes32 id) external nonReentrant {
        Agreement storage a = _live(id);
        if (msg.sender != a.payer) revert NotPayer();
        _release(id, a, HOW_PAYER);
    }

    /// @dev Bound to the receipt hash on chain when it was signed (zero before any delivery), so a signature given
    ///      before a (re)delivery cannot pay for it.
    function releaseWithSig(bytes32 id, uint256 validBefore, bytes calldata signature) external nonReentrant {
        Agreement storage a = _live(id);
        _notExpired(validBefore);
        bytes32 digest = _digest(keccak256(abi.encode(RELEASE_TYPEHASH, id, a.payee, a.receiptHash, validBefore)));
        if (!_validSignature(a.payer, digest, signature)) revert BadSignature();
        _release(id, a, HOW_PAYER_SIG);
    }

    /// @notice The verifier snapshotted at lock time vouches for the exact receipt currently on chain.
    function releaseWithAttestation(bytes32 id, bytes32 receiptHash, uint256 validBefore, bytes calldata signature)
        external
        nonReentrant
    {
        Agreement storage a = _exact(id, Status.Delivered);
        address attestor = a.verifier;
        if (attestor == address(0)) revert NoVerifier();
        if (revoked[attestor]) revert SignerIsRevoked();
        if (receiptHash != a.receiptHash) revert ReceiptMismatch();
        _notExpired(validBefore);
        bytes32 digest = _digest(keccak256(abi.encode(ATTEST_TYPEHASH, id, receiptHash, validBefore)));
        if (!_validSignature(attestor, digest, signature)) revert BadSignature();
        _release(id, a, HOW_ATTESTATION);
    }

    // ------------------------------------------------------------------ arbiter

    /// @notice Rulings are possible only strictly before `disputedAt + ARBITER_TIMEOUT`; from then on only
    ///         `expireDispute` applies, so the two can never race.
    function resolve(bytes32 id, uint256 toPayee) external nonReentrant {
        Agreement storage a = _rulable(id);
        if (msg.sender != a.arbiter) revert NotArbiter();
        _resolve(id, a, toPayee);
    }

    function resolveWithSig(bytes32 id, uint256 toPayee, uint256 validBefore, bytes calldata signature)
        external
        nonReentrant
    {
        Agreement storage a = _rulable(id);
        _notExpired(validBefore);
        bytes32 digest = _digest(keccak256(abi.encode(RESOLVE_TYPEHASH, id, toPayee, validBefore)));
        if (!_validSignature(a.arbiter, digest, signature)) revert BadSignature();
        _resolve(id, a, toPayee);
    }

    /// @notice Anyone: the arbiter did not rule within ARBITER_TIMEOUT of the dispute, so the amount is split
    ///         TIMEOUT_PAYEE_BPS to the payee and the rest to the payer (a 1-unit amount goes to the payer).
    function expireDispute(bytes32 id) external nonReentrant {
        Agreement storage a = _exact(id, Status.Disputed);
        if (block.timestamp < uint256(a.disputedAt) + ARBITER_TIMEOUT) revert TimeoutNotReached();
        emit DisputeExpired(id);
        _resolve(id, a, (uint256(a.amount) * TIMEOUT_PAYEE_BPS) / 10_000);
    }

    // ------------------------------------------------------------------ settlement

    /// @notice Both parties agree how to divide a live agreement, so no arbiter is involved. Anyone may submit the two
    ///         signatures. The message names the receipt on chain (zero while nothing is delivered), so a delivery made
    ///         after signing voids it. A signature cannot be withdrawn before `validBefore`: sign short lifetimes.
    function settle(
        bytes32 id,
        uint256 toPayee,
        uint256 validBefore,
        bytes calldata payerSignature,
        bytes calldata payeeSignature
    ) external nonReentrant {
        Agreement storage a = _live(id);
        _notExpired(validBefore);
        bytes32 digest = _digest(keccak256(abi.encode(SETTLE_TYPEHASH, id, toPayee, a.receiptHash, validBefore)));
        if (!_validSignature(a.payer, digest, payerSignature)) revert BadSignature();
        if (!_validSignature(a.payee, digest, payeeSignature)) revert BadSignature();
        uint256 toPayer = _divide(id, a, toPayee, HOW_SETTLEMENT);
        emit Settled(id, toPayee, toPayer);
    }

    // ------------------------------------------------------------------ refunds

    /// @notice Anyone, after the deadline, for work that was never delivered.
    function refund(bytes32 id) external nonReentrant {
        Agreement storage a = _exact(id, Status.Locked);
        if (block.timestamp < a.deadline) revert DeadlineNotReached();
        _refund(id, a);
    }

    /// @notice The payee gives the job up (Locked, Delivered or Disputed).
    function returnToPayer(bytes32 id) external nonReentrant {
        Agreement storage a = _live(id);
        if (msg.sender != a.payee) revert NotPayee();
        _refund(id, a);
    }

    // ------------------------------------------------------------------ views

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    // ------------------------------------------------------------------ internals

    function _agreementId(LockParams calldata p) private view returns (bytes32) {
        return keccak256(
            abi.encode(
                block.chainid,
                address(this),
                p.payer,
                p.payee,
                p.amount,
                p.deadline,
                p.termsHash,
                p.salt,
                p.reviewWindow,
                p.arbiter,
                p.verifier
            )
        );
    }

    function _emitLocked(bytes32 id, LockParams calldata p) private {
        emit Locked(id, p.payer, p.payee, p.amount, p.deadline, p.termsHash, p.reviewWindow, p.arbiter, p.verifier);
    }

    function _digest(bytes32 structHash) private view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// @dev Agreement that still holds funds (Locked, Delivered or Disputed).
    function _live(bytes32 id) private view returns (Agreement storage a) {
        a = agreements[id];
        Status st = a.status;
        if (st == Status.None) revert UnknownAgreement();
        if (st >= Status.Released) revert BadStatus();
    }

    function _exact(bytes32 id, Status want) private view returns (Agreement storage a) {
        a = agreements[id];
        Status st = a.status;
        if (st == Status.None) revert UnknownAgreement();
        if (st != want) revert BadStatus();
    }

    /// @dev Locked or Delivered, before the deadline.
    function _deliverable(bytes32 id) private view returns (Agreement storage a) {
        a = agreements[id];
        Status st = a.status;
        if (st == Status.None) revert UnknownAgreement();
        if (st != Status.Locked && st != Status.Delivered) revert BadStatus();
        if (block.timestamp >= a.deadline) revert DeadlinePassed();
    }

    /// @dev Disputed, inside the ruling window, and the snapshotted arbiter has not been revoked.
    function _rulable(bytes32 id) private view returns (Agreement storage a) {
        a = _exact(id, Status.Disputed);
        if (block.timestamp >= uint256(a.disputedAt) + ARBITER_TIMEOUT) revert RulingWindowClosed();
        if (revoked[a.arbiter]) revert SignerIsRevoked();
    }

    function _notExpired(uint256 validBefore) private view {
        if (block.timestamp > validBefore) revert SignatureExpired();
    }

    /// @dev Delivered and still inside the review window.
    function _inReview(bytes32 id) private view returns (Agreement storage a) {
        a = _exact(id, Status.Delivered);
        if (block.timestamp >= a.reviewEnds) revert ReviewOver();
    }

    function _deliver(bytes32 id, Agreement storage a, bytes32 receiptHash) private {
        if (_delivered[id][receiptHash]) revert ReceiptReused();
        _delivered[id][receiptHash] = true;
        uint64 ends = uint64(block.timestamp + a.reviewWindow);
        a.status = Status.Delivered;
        a.receiptHash = receiptHash;
        a.reviewEnds = ends;
        emit Delivered(id, receiptHash, ends);
    }

    function _dispute(bytes32 id, Agreement storage a) private {
        a.status = Status.Disputed;
        a.disputedAt = uint64(block.timestamp);
        emit Disputed(id);
    }

    function _release(bytes32 id, Agreement storage a, uint8 how) private {
        a.status = Status.Released;
        address payee = a.payee;
        uint256 amount = a.amount;
        _pay(payee, amount);
        emit Released(id, payee, amount, how);
    }

    function _refund(bytes32 id, Agreement storage a) private {
        a.status = Status.Refunded;
        address payer = a.payer;
        uint256 amount = a.amount;
        _pay(payer, amount);
        emit Refunded(id, payer, amount);
    }

    function _resolve(bytes32 id, Agreement storage a, uint256 toPayee) private {
        uint256 toPayer = _divide(id, a, toPayee, HOW_ARBITER);
        emit Resolved(id, toPayee, toPayer);
    }

    /// @dev Closes the agreement and pays both sides. Returns what the payer got.
    function _divide(bytes32 id, Agreement storage a, uint256 toPayee, uint8 how) private returns (uint256 toPayer) {
        uint256 amount = a.amount;
        if (toPayee > amount) revert BadSplit();
        toPayer = amount - toPayee;
        address payee = a.payee;
        address payer = a.payer;
        a.status = toPayee == amount ? Status.Released : (toPayee == 0 ? Status.Refunded : Status.Split);
        if (toPayee > 0) _pay(payee, toPayee);
        if (toPayer > 0) _pay(payer, toPayer);
        if (toPayee == amount) emit Released(id, payee, amount, how);
        else if (toPayee == 0) emit Refunded(id, payer, amount);
    }

    function _pay(address to, uint256 amount) private {
        (bool ok, bytes memory ret) = usdg.call(abi.encodeCall(IERC3009.transfer, (to, amount)));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transfer failed");
    }

    /// @dev A 65-byte low-s ECDSA signature by `signer` is accepted for any account, so EOAs and EIP-7702 delegated
    ///      accounts work; otherwise a signer with code is asked via ERC-1271 (gas-capped, 32-byte answer only).
    function _validSignature(address signer, bytes32 digest, bytes calldata signature) private view returns (bool) {
        if (signature.length == 65) {
            bytes32 r = bytes32(signature[0:32]);
            bytes32 s = bytes32(signature[32:64]);
            uint8 v = uint8(signature[64]);
            if (uint256(s) <= HALF_N && (v == 27 || v == 28)) {
                address recovered = ecrecover(digest, v, r, s);
                if (recovered != address(0) && recovered == signer) return true;
            }
        }
        if (signer.code.length == 0) return false;
        bytes memory data = abi.encodeCall(IERC1271.isValidSignature, (digest, signature));
        bool ok;
        bytes32 magic;
        assembly ("memory-safe") {
            let out := mload(0x40)
            ok := staticcall(ERC1271_GAS, signer, add(data, 32), mload(data), out, 32)
            if lt(returndatasize(), 32) { ok := 0 }
            magic := mload(out)
        }
        return ok && magic == bytes32(IERC1271.isValidSignature.selector);
    }
}
