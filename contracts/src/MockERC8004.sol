// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice DEV/TEST ONLY. NOT for production. Minimal stand-ins for the ERC-8004 Identity and Reputation registries so
///         the dev chain (anvil) can exercise SeaLCove's reputation flow. The signatures match the subset in
///         packages/core/src/erc8004.ts; the real registries live on mainnet and are never deployed from here.
contract MockIdentityRegistry {
    error ERC721NonexistentToken(uint256 tokenId);

    uint256 private _next = 1;
    mapping(uint256 => address) private _owners;
    mapping(uint256 => address) private _wallets;
    mapping(uint256 => string) private _uris;

    event Registered(uint256 indexed agentId, string agentURI, address indexed owner);
    event AgentWalletSet(uint256 indexed agentId, address indexed wallet);

    function getVersion() external pure returns (string memory) {
        return "2.0.0";
    }

    function register() external returns (uint256 agentId) {
        return _register("");
    }

    function register(string calldata agentURI) external returns (uint256 agentId) {
        return _register(agentURI);
    }

    function ownerOf(uint256 agentId) public view returns (address owner) {
        owner = _owners[agentId];
        if (owner == address(0)) revert ERC721NonexistentToken(agentId);
    }

    /// @notice The registered agent wallet, or the owner while none was set.
    function getAgentWallet(uint256 agentId) external view returns (address) {
        address owner = ownerOf(agentId);
        address wallet = _wallets[agentId];
        return wallet == address(0) ? owner : wallet;
    }

    function setAgentWallet(uint256 agentId, address wallet) external {
        require(msg.sender == ownerOf(agentId), "not owner");
        _wallets[agentId] = wallet;
        emit AgentWalletSet(agentId, wallet);
    }

    function tokenURI(uint256 agentId) external view returns (string memory) {
        ownerOf(agentId);
        return _uris[agentId];
    }

    function _register(string memory agentURI) private returns (uint256 agentId) {
        agentId = _next++;
        _owners[agentId] = msg.sender;
        _uris[agentId] = agentURI;
        emit Registered(agentId, agentURI, msg.sender);
    }
}

interface IMockIdentity {
    function ownerOf(uint256 agentId) external view returns (address);
    function getAgentWallet(uint256 agentId) external view returns (address);
}

contract MockReputationRegistry {
    struct Feedback {
        int128 value;
        uint8 valueDecimals;
        string tag1;
        string tag2;
    }

    struct Emission {
        uint256 agentId;
        address client;
        uint64 index;
        int128 value;
        uint8 valueDecimals;
        string tag1;
        string tag2;
        string endpoint;
        string feedbackURI;
        bytes32 feedbackHash;
    }

    address private immutable _identity;
    mapping(uint256 => address[]) private _clients;
    mapping(uint256 => mapping(address => Feedback[])) private _feedback;
    mapping(uint256 => uint256) private _count;

    event NewFeedback(
        uint256 indexed agentId,
        address indexed clientAddress,
        uint64 feedbackIndex,
        int128 value,
        uint8 valueDecimals,
        string indexed indexedTag1,
        string tag1,
        string tag2,
        string endpoint,
        string feedbackURI,
        bytes32 feedbackHash
    );

    constructor(address identityRegistry) {
        _identity = identityRegistry;
    }

    function getVersion() external pure returns (string memory) {
        return "2.0.0";
    }

    function getIdentityRegistry() external view returns (address) {
        return _identity;
    }

    function giveFeedback(
        uint256 agentId,
        int128 value,
        uint8 valueDecimals,
        string memory tag1,
        string memory tag2,
        string memory endpoint,
        string memory feedbackURI,
        bytes32 feedbackHash
    ) external {
        address owner = IMockIdentity(_identity).ownerOf(agentId); // reverts ERC721NonexistentToken for unknown ids
        require(
            msg.sender != owner && msg.sender != IMockIdentity(_identity).getAgentWallet(agentId),
            "Self-feedback not allowed"
        );
        Feedback[] storage list = _feedback[agentId][msg.sender];
        if (list.length == 0) _clients[agentId].push(msg.sender);
        list.push(Feedback(value, valueDecimals, tag1, tag2));
        _count[agentId]++;

        Emission memory e;
        e.agentId = agentId;
        e.client = msg.sender;
        e.index = uint64(list.length);
        e.value = value;
        e.valueDecimals = valueDecimals;
        e.tag1 = tag1;
        e.tag2 = tag2;
        e.endpoint = endpoint;
        e.feedbackURI = feedbackURI;
        e.feedbackHash = feedbackHash;
        _emit(e);
    }

    function _emit(Emission memory e) private {
        emit NewFeedback(
            e.agentId,
            e.client,
            e.index,
            e.value,
            e.valueDecimals,
            e.tag1,
            e.tag1,
            e.tag2,
            e.endpoint,
            e.feedbackURI,
            e.feedbackHash
        );
    }

    function getClients(uint256 agentId) external view returns (address[] memory) {
        return _clients[agentId];
    }

    /// @notice Total feedback entries for an agent across all clients.
    function feedbackCount(uint256 agentId) external view returns (uint256) {
        return _count[agentId];
    }

    /// @notice Average value over the matching entries, expressed in the largest `valueDecimals` seen. Empty
    ///         `clientAddresses` means every client; empty tags match anything.
    function getSummary(uint256 agentId, address[] calldata clientAddresses, string calldata tag1, string calldata tag2)
        external
        view
        returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)
    {
        address[] memory who = clientAddresses;
        if (who.length == 0) who = _clients[agentId];
        bytes32 h1 = keccak256(bytes(tag1));
        bytes32 h2 = keccak256(bytes(tag2));
        (count, summaryValueDecimals) = _scan(agentId, who, h1, h2);
        if (count > 0) summaryValue = int128(_sum(agentId, who, h1, h2, summaryValueDecimals) / int256(uint256(count)));
    }

    function _matches(Feedback storage f, bytes32 h1, bytes32 h2) private view returns (bool) {
        bytes32 empty = keccak256("");
        if (h1 != empty && keccak256(bytes(f.tag1)) != h1) return false;
        return h2 == empty || keccak256(bytes(f.tag2)) == h2;
    }

    /// @dev Matching entry count and the largest `valueDecimals` among them.
    function _scan(uint256 agentId, address[] memory who, bytes32 h1, bytes32 h2)
        private
        view
        returns (uint64 n, uint8 maxDecimals)
    {
        for (uint256 i; i < who.length; i++) {
            Feedback[] storage list = _feedback[agentId][who[i]];
            for (uint256 j; j < list.length; j++) {
                if (!_matches(list[j], h1, h2)) continue;
                n++;
                if (list[j].valueDecimals > maxDecimals) maxDecimals = list[j].valueDecimals;
            }
        }
    }

    /// @dev Sum of the matching values scaled to `decimals`.
    function _sum(uint256 agentId, address[] memory who, bytes32 h1, bytes32 h2, uint8 decimals)
        private
        view
        returns (int256 sum)
    {
        for (uint256 i; i < who.length; i++) {
            Feedback[] storage list = _feedback[agentId][who[i]];
            for (uint256 j; j < list.length; j++) {
                if (!_matches(list[j], h1, h2)) continue;
                sum += int256(list[j].value) * int256(10 ** (decimals - list[j].valueDecimals));
            }
        }
    }
}
