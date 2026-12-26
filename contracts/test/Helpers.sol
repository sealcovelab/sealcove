// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SealCoveEscrow} from "../src/SealCoveEscrow.sol";
import {MockUSDG} from "../src/MockUSDG.sol";

/// ERC-1271 smart wallet whose single EOA owner signs on its behalf.
contract MockWallet {
    address public immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        if (sig.length != 65) return 0xffffffff;
        (uint8 v, bytes32 r, bytes32 s) = (uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64]));
        return ecrecover(hash, v, r, s) == signer ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

/// ERC-1271 contracts that misbehave in each way the escrow must treat as "invalid".
contract RevertingWallet {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        revert("nope");
    }
}

contract ShortReturnWallet {
    fallback() external {
        assembly {
            mstore(0, 0x1626ba7e00000000000000000000000000000000000000000000000000000000)
            return(0, 4)
        }
    }
}

contract AlwaysInvalidWallet {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0xffffffff;
    }
}

/// Contract payee that gives the job up.
contract ContractPayee {
    SealCoveEscrow public escrow;
    bytes32 public id;

    function set(SealCoveEscrow e, bytes32 i) external {
        escrow = e;
        id = i;
    }

    function giveUp() external {
        escrow.returnToPayer(id);
    }
}

/// Test-only token: EIP-3009 surface WITHOUT signature checks (the escrow's handling of the token is what is under
/// test). It can short-change `receiveWithAuthorization` (fee-on-transfer) and call a hook on every receiver.
contract TestToken {
    mapping(address => uint256) public balanceOf;
    uint256 public shortBy;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setShortBy(uint256 s) external {
        shortBy = s;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        if (to.code.length > 0) {
            (bool ok,) = to.call(abi.encodeWithSignature("onTokenReceived()"));
            ok;
        }
        return true;
    }

    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256,
        uint256,
        bytes32,
        uint8,
        bytes32,
        bytes32
    ) external {
        require(to == msg.sender, "caller must be the payee");
        balanceOf[from] -= value;
        balanceOf[to] += value - shortBy;
    }
}

/// Party contract that, whenever the token pays it, tries to re-enter the escrow with a list of calls on ANOTHER live
/// agreement it is also a party to (so only the reentrancy guard, not the agreement status, can stop it).
contract Reenterer {
    address public escrow;
    bytes[] public attacks;
    uint256 public attempts;
    uint256 public successes;

    function arm(address escrow_, bytes[] calldata attacks_) external {
        escrow = escrow_;
        delete attacks;
        for (uint256 i; i < attacks_.length; i++) {
            attacks.push(attacks_[i]);
        }
    }

    function call_(address target, bytes calldata data) external {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    function onTokenReceived() external {
        for (uint256 i; i < attacks.length; i++) {
            attempts++;
            (bool ok,) = escrow.call(attacks[i]);
            if (ok) successes++;
        }
    }
}

/// Shared EIP-712 / signing helpers. Digests are computed from literal type strings, never via the escrow.
abstract contract Sigs is Test {
    uint256 internal constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    bytes32 internal constant RECEIVE_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

    function _domain(address verifyingContract, string memory version, uint256 chainId_)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("SeaLCove Escrow"),
                keccak256(bytes(version)),
                chainId_,
                verifyingContract
            )
        );
    }

    /// Far-future `validBefore` for signatures that are not about expiry.
    uint256 internal constant FAR = type(uint64).max;

    /// The escrow version under test: the v2.2 suites override it.
    function _version() internal view virtual returns (string memory) {
        return "2.1";
    }

    function _typed(address esc, bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1901", _domain(esc, _version(), block.chainid), structHash));
    }

    function _receiptOf(address esc, bytes32 id) internal view returns (bytes32) {
        return _agreement(SealCoveEscrow(esc), id).receiptHash;
    }

    /// Release signed now (bound to the receipt currently on chain).
    function _releaseDigest(address esc, bytes32 id, address payee) internal view returns (bytes32) {
        return _releaseDigest(esc, id, payee, _receiptOf(esc, id), FAR);
    }

    function _releaseDigest(address esc, bytes32 id, address payee, bytes32 receiptHash, uint256 validBefore)
        internal
        view
        returns (bytes32)
    {
        return _typed(
            esc,
            keccak256(
                abi.encode(
                    keccak256("Release(bytes32 id,address payee,bytes32 receiptHash,uint256 validBefore)"),
                    id,
                    payee,
                    receiptHash,
                    validBefore
                )
            )
        );
    }

    function _deliverDigest(address esc, bytes32 id, bytes32 receiptHash) internal view returns (bytes32) {
        return _deliverDigest(esc, id, receiptHash, FAR);
    }

    function _deliverDigest(address esc, bytes32 id, bytes32 receiptHash, uint256 validBefore)
        internal
        view
        returns (bytes32)
    {
        return _typed(
            esc,
            keccak256(
                abi.encode(
                    keccak256("Deliver(bytes32 id,bytes32 receiptHash,uint256 validBefore)"), id, receiptHash, validBefore
                )
            )
        );
    }

    /// Dispute signed now (bound to the receipt currently on chain).
    function _disputeDigest(address esc, bytes32 id) internal view returns (bytes32) {
        return _disputeDigest(esc, id, _receiptOf(esc, id), FAR);
    }

    function _disputeDigest(address esc, bytes32 id, bytes32 receiptHash, uint256 validBefore)
        internal
        view
        returns (bytes32)
    {
        return _typed(
            esc,
            keccak256(
                abi.encode(
                    keccak256("Dispute(bytes32 id,bytes32 receiptHash,uint256 validBefore)"), id, receiptHash, validBefore
                )
            )
        );
    }

    function _attestDigest(address esc, bytes32 id, bytes32 receiptHash) internal view returns (bytes32) {
        return _attestDigest(esc, id, receiptHash, FAR);
    }

    function _attestDigest(address esc, bytes32 id, bytes32 receiptHash, uint256 validBefore)
        internal
        view
        returns (bytes32)
    {
        return _typed(
            esc,
            keccak256(
                abi.encode(
                    keccak256("Attest(bytes32 id,bytes32 receiptHash,uint256 validBefore)"), id, receiptHash, validBefore
                )
            )
        );
    }

    function _resolveDigest(address esc, bytes32 id, uint256 toPayee) internal view returns (bytes32) {
        return _resolveDigest(esc, id, toPayee, FAR);
    }

    function _resolveDigest(address esc, bytes32 id, uint256 toPayee, uint256 validBefore)
        internal
        view
        returns (bytes32)
    {
        return _typed(
            esc,
            keccak256(
                abi.encode(keccak256("Resolve(bytes32 id,uint256 toPayee,uint256 validBefore)"), id, toPayee, validBefore)
            )
        );
    }

    function _sig(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _idOf(address esc, SealCoveEscrow.LockParams memory p) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                block.chainid,
                esc,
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

    function _receiveDigest(MockUSDG token, address from, address to, uint256 value, uint256 validBefore, bytes32 nonce)
        internal
        view
        returns (bytes32)
    {
        bytes32 structHash = keccak256(abi.encode(RECEIVE_TYPEHASH, from, to, value, uint256(0), validBefore, nonce));
        return keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
    }

    function _agreement(SealCoveEscrow esc, bytes32 id) internal view returns (SealCoveEscrow.Agreement memory a) {
        (bool ok, bytes memory ret) = address(esc).staticcall(abi.encodeCall(esc.agreements, (id)));
        require(ok);
        a = abi.decode(ret, (SealCoveEscrow.Agreement));
    }
}
