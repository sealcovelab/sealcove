// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Minimal EIP-3009 surface used by the escrow (USDG on Robinhood Chain).
interface IERC3009 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

interface IERC1271 {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4);
}

/// @title SeaLCove escrow v2 (pilot, unaudited)
/// @notice Holds USDG per milestone.
///
///         Lifecycle: Locked -> Delivered -> (Disputed) -> Released | Refunded | Split.
///         - The payee delivers a receipt hash before the deadline; every delivery opens (or restarts) a
///           review window during which the payer may release, or dispute.
///         - After the window, anyone may `claim` for the payee. A verifier key chosen at lock time may
///           release early by attesting the exact receipt hash.
///         - A dispute is settled by the arbiter fixed at lock time (any split of the amount between the two
///           parties), or refunds the payer once ARBITER_TIMEOUT has passed.
///         - Never-delivered work is refunded to the payer after the deadline; the payee can always give up
///           (`returnToPayer`).
///         The owner can only change the cap and the arbiter / verifier used by FUTURE agreements; it can never
///         move funds. Every agreement snapshots its arbiter and verifier.
contract SealCoveEscrow {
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

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant RELEASE_TYPEHASH = keccak256("Release(bytes32 id,address payee)");
    bytes32 private constant DELIVER_TYPEHASH = keccak256("Deliver(bytes32 id,bytes32 receiptHash)");
    bytes32 private constant DISPUTE_TYPEHASH = keccak256("Dispute(bytes32 id)");
    bytes32 private constant ATTEST_TYPEHASH = keccak256("Attest(bytes32 id,bytes32 receiptHash)");
    bytes32 private constant RESOLVE_TYPEHASH = keccak256("Resolve(bytes32 id,uint256 toPayee)");
    bytes32 private constant NAME_HASH = keccak256("SeaLCove Escrow");
    bytes32 private constant VERSION_HASH = keccak256("2");
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    // `how` codes of the Released event.
    uint8 private constant HOW_PAYER = 0;
    uint8 private constant HOW_PAYER_SIG = 1;
    uint8 private constant HOW_CLAIM = 2;
    uint8 private constant HOW_ATTESTATION = 3;
    uint8 private constant HOW_ARBITER = 4;

    address public immutable usdg;
    address public immutable owner;
    uint256 public cap;
    address public arbiter;
    address public verifier;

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
    /// @dev how: 0 payer, 1 payer signature, 2 claim after the review window, 3 verifier attestation, 4 arbiter (full)
    event Released(bytes32 indexed id, address indexed payee, uint256 amount, uint8 how);
    event Refunded(bytes32 indexed id, address indexed payer, uint256 amount);
    event Resolved(bytes32 indexed id, uint256 toPayee, uint256 toPayer);
    event CapChanged(uint256 cap);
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
        usdg = usdg_;
        owner = owner_;
        cap = cap_;
        arbiter = arbiter_;
        verifier = verifier_;
        emit CapChanged(cap_);
        emit ArbiterChanged(arbiter_);
        emit VerifierChanged(verifier_);
    }

    // ------------------------------------------------------------------ owner (future agreements only)

    function setCap(uint256 newCap) external onlyOwner {
        cap = newCap;
        emit CapChanged(newCap);
    }

    function setArbiter(address newArbiter) external onlyOwner {
        if (newArbiter == address(0)) revert BadArbiter();
        arbiter = newArbiter;
        emit ArbiterChanged(newArbiter);
    }

    function setVerifier(address newVerifier) external onlyOwner {
        verifier = newVerifier;
        emit VerifierChanged(newVerifier);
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

    function deliverWithSig(bytes32 id, bytes32 receiptHash, bytes calldata signature) external nonReentrant {
        Agreement storage a = _deliverable(id);
        bytes32 digest = _digest(keccak256(abi.encode(DELIVER_TYPEHASH, id, receiptHash)));
        if (!_validSignature(a.payee, digest, signature)) revert BadSignature();
        _deliver(id, a, receiptHash);
    }

    function dispute(bytes32 id) external nonReentrant {
        Agreement storage a = _inReview(id);
        if (msg.sender != a.payer) revert NotPayer();
        _dispute(id, a);
    }

    function disputeWithSig(bytes32 id, bytes calldata signature) external nonReentrant {
        Agreement storage a = _inReview(id);
        bytes32 digest = _digest(keccak256(abi.encode(DISPUTE_TYPEHASH, id)));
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

    function releaseWithSig(bytes32 id, bytes calldata signature) external nonReentrant {
        Agreement storage a = _live(id);
        bytes32 digest = _digest(keccak256(abi.encode(RELEASE_TYPEHASH, id, a.payee)));
        if (!_validSignature(a.payer, digest, signature)) revert BadSignature();
        _release(id, a, HOW_PAYER_SIG);
    }

    /// @notice The verifier snapshotted at lock time vouches for the exact receipt currently on chain.
    function releaseWithAttestation(bytes32 id, bytes32 receiptHash, bytes calldata signature) external nonReentrant {
        Agreement storage a = _exact(id, Status.Delivered);
        address attestor = a.verifier;
        if (attestor == address(0)) revert NoVerifier();
        if (receiptHash != a.receiptHash) revert ReceiptMismatch();
        bytes32 digest = _digest(keccak256(abi.encode(ATTEST_TYPEHASH, id, receiptHash)));
        if (!_validSignature(attestor, digest, signature)) revert BadSignature();
        _release(id, a, HOW_ATTESTATION);
    }

    // ------------------------------------------------------------------ arbiter

    function resolve(bytes32 id, uint256 toPayee) external nonReentrant {
        Agreement storage a = _exact(id, Status.Disputed);
        if (msg.sender != a.arbiter) revert NotArbiter();
        _resolve(id, a, toPayee);
    }

    function resolveWithSig(bytes32 id, uint256 toPayee, bytes calldata signature) external nonReentrant {
        Agreement storage a = _exact(id, Status.Disputed);
        bytes32 digest = _digest(keccak256(abi.encode(RESOLVE_TYPEHASH, id, toPayee)));
        if (!_validSignature(a.arbiter, digest, signature)) revert BadSignature();
        _resolve(id, a, toPayee);
    }

    /// @notice Anyone: the arbiter did not rule within ARBITER_TIMEOUT of the dispute, so the payer is refunded.
    function expireDispute(bytes32 id) external nonReentrant {
        Agreement storage a = _exact(id, Status.Disputed);
        if (block.timestamp < uint256(a.disputedAt) + ARBITER_TIMEOUT) revert TimeoutNotReached();
        _refund(id, a);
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
        uint256 amount = a.amount;
        if (toPayee > amount) revert BadSplit();
        uint256 toPayer = amount - toPayee;
        address payee = a.payee;
        address payer = a.payer;
        a.status = toPayee == amount ? Status.Released : (toPayee == 0 ? Status.Refunded : Status.Split);
        if (toPayee > 0) _pay(payee, toPayee);
        if (toPayer > 0) _pay(payer, toPayer);
        if (toPayee == amount) emit Released(id, payee, amount, HOW_ARBITER);
        else if (toPayee == 0) emit Refunded(id, payer, amount);
        emit Resolved(id, toPayee, toPayer);
    }

    function _pay(address to, uint256 amount) private {
        (bool ok, bytes memory ret) = usdg.call(abi.encodeCall(IERC3009.transfer, (to, amount)));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transfer failed");
    }

    /// @dev Contract signers are checked with ERC-1271 only; EOAs need a 65-byte low-s ECDSA signature.
    function _validSignature(address signer, bytes32 digest, bytes calldata signature) private view returns (bool) {
        if (signer.code.length > 0) {
            (bool ok, bytes memory ret) =
                signer.staticcall(abi.encodeCall(IERC1271.isValidSignature, (digest, signature)));
            return ok && ret.length >= 32 && abi.decode(ret, (bytes32)) == bytes32(IERC1271.isValidSignature.selector);
        }
        if (signature.length != 65) return false;
        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        if (uint256(s) > HALF_N) return false;
        if (v != 27 && v != 28) return false;
        address recovered = ecrecover(digest, v, r, s);
        return recovered != address(0) && recovered == signer;
    }
}
