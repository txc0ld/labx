// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {LabxRaffleV4} from "../../src/LabxRaffleV4.sol";

/// @dev Six decimals, an issuer blocklist, payment by signature (EIP-3009) and the same words for a refusal, like USDC.
contract TestUsdc is ERC20("USD Coin", "USDC"), EIP712("USDC", "2") {
    enum Reply {
        True,
        False,
        Nothing,
        Garbage
    }

    mapping(address => bool) public blocked;
    mapping(address => mapping(bytes32 => bool)) public authorizationState;
    Reply public reply;

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setBlocked(address account, bool value) external {
        blocked[account] = value;
    }

    /// @dev What `transfer` answers after moving the money.
    function setReply(Reply next) external {
        reply = next;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        super.transfer(to, amount);
        if (reply == Reply.False) return false;
        if (reply == Reply.True) return true;
        uint256 size = reply == Reply.Nothing ? 0 : 5;
        assembly {
            return(0, size)
        }
    }

    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external {
        require(to == msg.sender, "FiatTokenV2: caller must be the payee");
        require(block.timestamp > validAfter, "FiatTokenV2: authorization is not yet valid");
        require(block.timestamp < validBefore, "FiatTokenV2: authorization is expired");
        require(!authorizationState[from][nonce], "FiatTokenV2: authorization is used or canceled");
        bytes32 typehash = keccak256(
            "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
        );
        bytes32 digest =
            _hashTypedDataV4(keccak256(abi.encode(typehash, from, to, value, validAfter, validBefore, nonce)));
        require(SignatureChecker.isValidSignatureNow(from, digest, signature), "FiatTokenV2: invalid signature");
        authorizationState[from][nonce] = true;
        _transfer(from, to, value);
    }

    /// @dev USDC takes a signature here. For the tests the caller is proof enough.
    function cancelAuthorization(bytes32 nonce) external {
        authorizationState[msg.sender][nonce] = true;
    }

    function _update(address from, address to, uint256 amount) internal override {
        require(!blocked[from] && !blocked[to], "Blacklistable: account is blacklisted");
        require(from == address(0) || balanceOf(from) >= amount, "ERC20: transfer amount exceeds balance");
        super._update(from, to, amount);
    }
}

/// @dev A wallet that is a contract. It accepts every signature, after using up as much gas as it was told to.
contract CostlyWallet {
    uint256 public immutable COST;

    constructor(uint256 cost) {
        COST = cost;
    }

    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        uint256 start = gasleft();
        while (start - gasleft() < COST) {}
        return this.isValidSignature.selector;
    }
}

contract TestNft is ERC721("Test NFT", "TNFT") {
    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }
}

/// @dev Charges by gas price and calls back with the requested gas, like Chainlink's wrapper. A callback that reverts does
///      not make the answer fail; it is simply lost.
contract TestVrf {
    struct Request {
        address consumer;
        uint32 callbackGas;
        uint16 confirmations;
        uint32 words;
        bytes extraArgs;
        uint256 paid;
    }

    Request public last;
    uint256 public requestCount;
    mapping(uint256 => address) public consumerOf;

    function calculateRequestPriceNative(uint32 callbackGas, uint32 words) public view returns (uint256) {
        return estimateRequestPriceNative(callbackGas, words, tx.gasprice);
    }

    function estimateRequestPriceNative(uint32 callbackGas, uint32, uint256 gasPrice) public pure returns (uint256) {
        return 1e12 + gasPrice * (callbackGas + 103_400) * 124 / 100;
    }

    function requestRandomWordsInNative(uint32 callbackGas, uint16 confirmations, uint32 words, bytes calldata extra)
        external
        payable
        returns (uint256 id)
    {
        require(msg.value >= calculateRequestPriceNative(callbackGas, words), "fee too low");
        last = Request(msg.sender, callbackGas, confirmations, words, extra, msg.value);
        ++requestCount;
        id = lastId();
        consumerOf[id] = msg.sender;
    }

    function lastId() public view returns (uint256) {
        return uint256(keccak256(abi.encode("request", requestCount)));
    }

    function fulfill(uint256 id, uint256 word) public returns (bool ok) {
        uint256[] memory words = new uint256[](1);
        words[0] = word;
        (ok,) =
            consumerOf[id].call{gas: last.callbackGas}(abi.encodeCall(LabxRaffleV4.rawFulfillRandomWords, (id, words)));
    }
}

abstract contract RaffleFixture is Test {
    bytes32 internal constant TERMS = keccak256("terms");

    LabxRaffleV4 internal raffle;
    TestUsdc internal usdc;
    TestNft internal nft;
    TestVrf internal vrf;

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
        vrf = new TestVrf();
        raffle = new LabxRaffleV4(_config());
        vm.deal(address(this), 1000 ether);
        vm.deal(stranger, 1000 ether);
        vm.prank(safe);
        raffle.setPaused(false);
    }

    function _config() internal view returns (LabxRaffleV4.Config memory) {
        return LabxRaffleV4.Config({
            owner: safe, treasury: treasury, verifier: verifier, feeBps: 500, usdc: address(usdc), vrf: address(vrf)
        });
    }

    // --- listing ---

    /// @dev Two packages: 10 USDC for 1 entry (100 of them) and 45 USDC for 5 entries (20 of them).
    function _packages() internal pure returns (LabxRaffleV4.PackageInput[] memory list) {
        list = new LabxRaffleV4.PackageInput[](2);
        list[0] = LabxRaffleV4.PackageInput({price: 10e6, entries: 1, supply: 100});
        list[1] = LabxRaffleV4.PackageInput({price: 45e6, entries: 5, supply: 20});
    }

    function _onePackage(uint64 price, uint24 entries, uint32 supply)
        internal
        pure
        returns (LabxRaffleV4.PackageInput[] memory list)
    {
        list = new LabxRaffleV4.PackageInput[](1);
        list[0] = LabxRaffleV4.PackageInput({price: price, entries: entries, supply: supply});
    }

    function _listing(uint256 endsAt, uint32 minEntrants, LabxRaffleV4.PackageInput[] memory packages)
        internal
        view
        returns (bytes memory)
    {
        return abi.encode(LabxRaffleV4.Listing(uint40(endsAt), minEntrants, raffle.feeBps(), packages));
    }

    /// @dev What a seller sends with their NFT: the listing and LABx's permit for it, valid for an hour.
    function _data(address from, address collection, uint256 tokenId, bytes memory listing)
        internal
        view
        returns (bytes memory)
    {
        uint256 expiresAt = block.timestamp + 1 hours;
        bytes memory permit = _signPermit(
            verifierKey, address(raffle), block.chainid, from, collection, tokenId, keccak256(listing), expiresAt
        );
        return abi.encode(listing, expiresAt, permit);
    }

    /// @dev Builds the EIP-712 digest from its definition, not from the contract's own helper.
    function _signPermit(
        uint256 key,
        address target,
        uint256 chainId,
        address from,
        address collection,
        uint256 tokenId,
        bytes32 listing,
        uint256 expiresAt
    ) internal pure returns (bytes memory) {
        bytes32 permit = keccak256(
            abi.encode(
                keccak256(
                    "ListingPermit(address seller,address nft,uint256 tokenId,bytes32 listing,uint256 expiresAt)"
                ),
                from,
                collection,
                tokenId,
                listing,
                expiresAt
            )
        );
        return _sign(key, _domain("LABx Raffle", "4", chainId, target), permit);
    }

    function _domain(string memory name, string memory version, uint256 chainId, address target)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                target
            )
        );
    }

    function _sign(uint256 key, bytes32 domain, bytes32 message) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", domain, message)));
        return abi.encodePacked(r, s, v);
    }

    function _send(uint256 tokenId, bytes memory listing) internal returns (uint256 id) {
        nft.mint(seller, tokenId);
        bytes memory data = _data(seller, address(nft), tokenId, listing);
        vm.prank(seller);
        nft.safeTransferFrom(seller, address(raffle), tokenId, data);
        return raffle.raffleCount();
    }

    function _list(uint256 endsAt, uint32 minEntrants) internal returns (uint256 id) {
        uint256 tokenId = 1000 + raffle.raffleCount();
        return _send(tokenId, _listing(endsAt, minEntrants, _packages()));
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
        uint256 cost = uint256(raffle.getRaffle(id).packages[packageId].price) * quantity;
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
        _draw(id);
        return vrf.lastId();
    }

    function _draw(uint256 id) internal {
        raffle.draw{value: vrf.calculateRequestPriceNative(raffle.CALLBACK_GAS(), 1)}(id);
    }

    /// @dev A dated raffle with two entrants, drawn so that the holder of `entry` wins.
    function _drawn(uint256 entry) internal returns (uint256 id) {
        id = _dated();
        _twoEntrants(id);
        assertTrue(vrf.fulfill(_endAndDraw(id), entry), "callback failed");
    }

    function _raffle(uint256 id) internal view returns (LabxRaffleV4.Raffle memory) {
        return raffle.getRaffle(id).raffle;
    }

    /// @dev Change from a draw comes back to whoever paid for it.
    receive() external payable {}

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
