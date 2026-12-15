// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockIdentityRegistry, MockReputationRegistry} from "../src/MockERC8004.sol";

contract MockERC8004Test is Test {
    MockIdentityRegistry identity;
    MockReputationRegistry reputation;
    address agentOwner = makeAddr("agentOwner");
    address client = makeAddr("client");
    uint256 id;

    function setUp() public {
        identity = new MockIdentityRegistry();
        reputation = new MockReputationRegistry(address(identity));
        vm.prank(agentOwner);
        id = identity.register();
    }

    function test_identity() public {
        assertEq(id, 1);
        assertEq(identity.ownerOf(1), agentOwner);
        assertEq(identity.getAgentWallet(1), agentOwner);
        assertEq(identity.getVersion(), "2.0.0");
        vm.expectRevert(abi.encodeWithSelector(MockIdentityRegistry.ERC721NonexistentToken.selector, 2));
        identity.ownerOf(2);
        vm.expectRevert(abi.encodeWithSelector(MockIdentityRegistry.ERC721NonexistentToken.selector, 2));
        identity.getAgentWallet(2);

        address wallet = makeAddr("wallet");
        vm.expectRevert("not owner");
        identity.setAgentWallet(1, wallet);
        vm.prank(agentOwner);
        identity.setAgentWallet(1, wallet);
        assertEq(identity.getAgentWallet(1), wallet);
        assertEq(identity.ownerOf(1), agentOwner);
        vm.prank(client);
        assertEq(identity.register(), 2);
    }

    function test_feedbackStoresAndEmits() public {
        vm.expectEmit(true, true, true, true, address(reputation));
        emit MockReputationRegistry.NewFeedback(
            id, client, 1, 5e6, 6, "sealcove", "sealcove", "milestone-paid", "https://proof", "", bytes32(0)
        );
        vm.prank(client);
        reputation.giveFeedback(id, 5e6, 6, "sealcove", "milestone-paid", "https://proof", "", bytes32(0));
        vm.prank(client);
        reputation.giveFeedback(id, 1e6, 6, "sealcove", "milestone-paid", "https://proof", "", bytes32(0));

        assertEq(reputation.feedbackCount(id), 2);
        address[] memory clients = reputation.getClients(id);
        assertEq(clients.length, 1);
        assertEq(clients[0], client);
        (uint64 count, int128 avg, uint8 dec) = reputation.getSummary(id, new address[](0), "sealcove", "");
        assertEq(count, 2);
        assertEq(avg, 3e6);
        assertEq(dec, 6);
        assertEq(reputation.getIdentityRegistry(), address(identity));
        assertEq(reputation.getVersion(), "2.0.0");
    }

    function test_feedbackRejections() public {
        vm.prank(client);
        vm.expectRevert(abi.encodeWithSelector(MockIdentityRegistry.ERC721NonexistentToken.selector, 9));
        reputation.giveFeedback(9, 1, 0, "", "", "", "", bytes32(0));

        vm.prank(agentOwner);
        vm.expectRevert("Self-feedback not allowed");
        reputation.giveFeedback(id, 1, 0, "", "", "", "", bytes32(0));

        address wallet = makeAddr("wallet");
        vm.prank(agentOwner);
        identity.setAgentWallet(id, wallet);
        vm.prank(wallet);
        vm.expectRevert("Self-feedback not allowed");
        reputation.giveFeedback(id, 1, 0, "", "", "", "", bytes32(0));
        assertEq(reputation.feedbackCount(id), 0);
    }
}
