// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {LabxRaffleV4} from "../../src/LabxRaffleV4.sol";
import {VRFV2PlusClient} from "../../src/vendor/VRFV2PlusClient.sol";

/// @dev Six decimals and an issuer blocklist, like USDC.
contract TestUsdc is ERC20("USD Coin", "USDC") {
    mapping(address => bool) public blocked;

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setBlocked(address account, bool value) external {
        blocked[account] = value;
    }

    function _update(address from, address to, uint256 amount) internal override {
        require(!blocked[from] && !blocked[to], "blocked");
        super._update(from, to, amount);
    }
}

contract TestNft is ERC721("Test NFT", "TNFT") {
    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }
}

/// @dev Calls back with the requested gas and never reverts when the callback does, like Chainlink's coordinator.
contract TestCoordinator {
    VRFV2PlusClient.RandomWordsRequest public lastRequest;
    uint256 public requestCount;
    mapping(uint256 => address) public consumerOf;

    function requestRandomWords(VRFV2PlusClient.RandomWordsRequest calldata request) external returns (uint256 id) {
        lastRequest = request;
        id = uint256(keccak256(abi.encode("request", ++requestCount)));
        consumerOf[id] = msg.sender;
    }

    function lastId() public view returns (uint256) {
        return uint256(keccak256(abi.encode("request", requestCount)));
    }

    function fulfill(uint256 id, uint256 word) public returns (bool ok) {
        uint256[] memory words = new uint256[](1);
        words[0] = word;
        (ok,) = consumerOf[id].call{gas: lastRequest.callbackGasLimit}(
            abi.encodeCall(LabxRaffleV4.rawFulfillRandomWords, (id, words))
        );
    }
}

abstract contract RaffleFixture is Test {
    uint32 internal constant CALLBACK_GAS = 200_000;
    bytes32 internal constant TERMS = keccak256("terms");

    LabxRaffleV4 internal raffle;
    TestUsdc internal usdc;
    TestNft internal nft;
    TestCoordinator internal coordinator;

    address internal safe = makeAddr("safe");
    address internal treasury = makeAddr("treasury");
    address internal seller = makeAddr("seller");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal stranger = makeAddr("stranger");
    address internal verifier;
    uint256 internal verifierKey;

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        (verifier, verifierKey) = makeAddrAndKey("verifier");
        usdc = new TestUsdc();
        nft = new TestNft();
        coordinator = new TestCoordinator();
        raffle = new LabxRaffleV4(_config());
        vm.prank(safe);
        raffle.setPaused(false);
    }

    function _config() internal view returns (LabxRaffleV4.Config memory) {
        return LabxRaffleV4.Config({
            owner: safe,
            treasury: treasury,
            verifier: verifier,
            feeBps: 500,
            usdc: address(usdc),
            coordinator: address(coordinator),
            keyHash: keccak256("lane"),
            subscriptionId: 77,
            callbackGasLimit: CALLBACK_GAS,
            requestConfirmations: 3
        });
    }

    // --- listing ---

    /// @dev Two packages: 10 USDC for 1 entry (100 of them) and 45 USDC for 5 entries (20 of them).
    function _packages() internal pure returns (LabxRaffleV4.PackageInput[] memory list) {
        list = new LabxRaffleV4.PackageInput[](2);
        list[0] = LabxRaffleV4.PackageInput({price: 10e6, entries: 1, supply: 100});
        list[1] = LabxRaffleV4.PackageInput({price: 45e6, entries: 5, supply: 20});
    }

    function _onePackage(uint64 price, uint32 entries, uint32 supply)
        internal
        pure
        returns (LabxRaffleV4.PackageInput[] memory list)
    {
        list = new LabxRaffleV4.PackageInput[](1);
        list[0] = LabxRaffleV4.PackageInput({price: price, entries: entries, supply: supply});
    }

    function _permit(address from, address collection, uint256 tokenId, uint256 expiresAt)
        internal
        view
        returns (bytes memory)
    {
        return _signPermit(verifierKey, address(raffle), block.chainid, from, collection, tokenId, expiresAt);
    }

    /// @dev Builds the EIP-712 digest from its definition, not from the contract's own helper.
    function _signPermit(
        uint256 key,
        address target,
        uint256 chainId,
        address from,
        address collection,
        uint256 tokenId,
        uint256 expiresAt
    ) internal pure returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("LABx Raffle"),
                keccak256("4"),
                chainId,
                target
            )
        );
        bytes32 permit = keccak256(
            abi.encode(
                keccak256("ListingPermit(address seller,address nft,uint256 tokenId,uint256 expiresAt)"),
                from,
                collection,
                tokenId,
                expiresAt
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", domain, permit)));
        return abi.encodePacked(r, s, v);
    }

    function _listing(uint256 tokenId, uint256 endsAt, uint32 minEntrants, LabxRaffleV4.PackageInput[] memory packages)
        internal
        view
        returns (LabxRaffleV4.Listing memory)
    {
        uint256 expiry = block.timestamp + 1 hours;
        return LabxRaffleV4.Listing({
            endsAt: uint40(endsAt),
            minEntrants: minEntrants,
            packages: packages,
            permitExpiry: expiry,
            permit: _permit(seller, address(nft), tokenId, expiry)
        });
    }

    function _send(uint256 tokenId, LabxRaffleV4.Listing memory listing) internal returns (uint256 id) {
        nft.mint(seller, tokenId);
        vm.prank(seller);
        nft.safeTransferFrom(seller, address(raffle), tokenId, abi.encode(listing));
        return raffle.raffleCount();
    }

    function _list(uint256 endsAt, uint32 minEntrants) internal returns (uint256 id) {
        uint256 tokenId = 1000 + raffle.raffleCount();
        return _send(tokenId, _listing(tokenId, endsAt, minEntrants, _packages()));
    }

    /// @dev A raffle that ends in a week and needs two entrants.
    function _dated() internal returns (uint256) {
        return _list(block.timestamp + 7 days, 2);
    }

    /// @dev A raffle without an end date that needs two entrants.
    function _openEnded() internal returns (uint256) {
        return _list(0, 2);
    }

    // --- the rest of a raffle's life ---

    function _buy(address buyer, uint256 id, uint256 packageId, uint32 quantity) internal {
        (, LabxRaffleV4.Package[] memory packages) = raffle.getRaffle(id);
        uint256 cost = uint256(packages[packageId].price) * quantity;
        usdc.mint(buyer, cost);
        vm.startPrank(buyer);
        usdc.approve(address(raffle), cost);
        raffle.buy(id, packageId, quantity, TERMS);
        vm.stopPrank();
    }

    /// @dev Alice holds entries 0 to 2, Bob entries 3 to 7. Sales are 75 USDC.
    function _twoEntrants(uint256 id) internal {
        _buy(alice, id, 0, 3);
        _buy(bob, id, 1, 1);
    }

    function _endAndDraw(uint256 id) internal returns (uint256 requestId) {
        vm.warp(_raffle(id).endsAt);
        raffle.draw(id);
        return coordinator.lastId();
    }

    /// @dev A dated raffle with two entrants, drawn so that the holder of `entry` wins.
    function _drawn(uint256 entry) internal returns (uint256 id) {
        id = _dated();
        _twoEntrants(id);
        assertTrue(coordinator.fulfill(_endAndDraw(id), entry), "callback failed");
    }

    function _raffle(uint256 id) internal view returns (LabxRaffleV4.Raffle memory r) {
        (r,) = raffle.getRaffle(id);
    }

    function _assertPhase(uint256 id, LabxRaffleV4.Phase phase) internal view {
        assertEq(uint256(_raffle(id).phase), uint256(phase), "phase");
    }

    function _paid(uint256 id, address buyer) internal view returns (uint256 paid) {
        (paid,) = raffle.entrantOf(id, buyer);
    }

    function _addresses(address a) internal pure returns (address[] memory list) {
        list = new address[](1);
        list[0] = a;
    }

    function _addresses(address a, address b) internal pure returns (address[] memory list) {
        list = new address[](2);
        (list[0], list[1]) = (a, b);
    }
}
