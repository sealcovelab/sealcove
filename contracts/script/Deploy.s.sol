// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {SealCoveEscrow} from "../src/SealCoveEscrow.sol";

interface IDecimals {
    function decimals() external view returns (uint8);
}

/// forge script script/Deploy.s.sol --rpc-url $RPC_URL --broadcast --private-key $DEPLOYER_KEY
/// env:
///   USDG_ADDRESS    required  the USDG token (EIP-3009, 6 decimals)
///   ESCROW_OWNER    required  can only change cap / arbiter / verifier for future agreements and revoke a compromised
///                             arbiter / verifier key; never moves funds. Must differ from the arbiter (use a multisig;
///                             ownership moves in two steps: transferOwnership + acceptOwnership)
///   ESCROW_ARBITER  required  the human arbiter wallet that settles disputes
///   ESCROW_VERIFIER optional  key that may attest deliveries for auto-release (default: none)
///   ESCROW_CAP      optional  atomic units per agreement (default 50e6 = 50 USDG)
contract Deploy is Script {
    function run() external returns (SealCoveEscrow escrow) {
        address usdg = vm.envAddress("USDG_ADDRESS");
        address owner = vm.envAddress("ESCROW_OWNER");
        address arbiter = vm.envAddress("ESCROW_ARBITER");
        address verifier = vm.envOr("ESCROW_VERIFIER", address(0));
        uint256 cap = vm.envOr("ESCROW_CAP", uint256(50e6));

        require(usdg.code.length > 0, "USDG_ADDRESS has no code on this chain");
        require(IDecimals(usdg).decimals() == 6, "USDG must have 6 decimals");
        require(owner != address(0), "ESCROW_OWNER is zero");
        require(arbiter != address(0), "ESCROW_ARBITER is zero");
        require(owner != arbiter, "owner and arbiter must be different keys (owner is a multisig, arbiter a hot key)");
        require(owner != verifier, "owner and verifier must be different keys");
        require(arbiter != verifier, "arbiter and verifier must be different keys");
        require(cap > 0, "ESCROW_CAP is zero");

        vm.startBroadcast();
        escrow = new SealCoveEscrow(usdg, cap, owner, arbiter, verifier);
        vm.stopBroadcast();

        require(escrow.usdg() == usdg, "usdg mismatch");
        require(escrow.owner() == owner, "owner mismatch");
        require(escrow.arbiter() == arbiter, "arbiter mismatch");
        require(escrow.verifier() == verifier, "verifier mismatch");
        require(escrow.cap() == cap, "cap mismatch");

        console.log("SealCoveEscrow", address(escrow));
        console.log("chainId", block.chainid);
        console.log("usdg", usdg);
        console.log("owner", owner);
        console.log("arbiter", arbiter);
        console.log("verifier", verifier);
        console.log("cap", cap);
    }
}
