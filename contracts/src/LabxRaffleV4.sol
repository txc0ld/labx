// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

/// @notice USDC's payment by signature (EIP-3009). Only the receiver named in the signature can collect it.
interface IUsdc is IERC20 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external;
}

/// @notice Chainlink VRF v2.5, paid in ETH with each request.
interface IVrfWrapper {
    function calculateRequestPriceNative(uint32 callbackGasLimit, uint32 numWords) external view returns (uint256);
    function requestRandomWordsInNative(
        uint32 callbackGasLimit,
        uint16 requestConfirmations,
        uint32 numWords,
        bytes calldata extraArgs
    ) external payable returns (uint256 requestId);
}

/// @title LabxRaffleV4
/// @notice NFT raffles paid in USDC.
///         A seller sends an NFT in with a listing: a minimum number of entrants, packages with a price and entries, and
///         an end date if they want one. Buyers buy packages. When the raffle ends with the minimum met, Chainlink picks
///         the winner, the winner is sent the NFT and the seller is sent the sales minus LABx's percentage. If the
///         minimum is not met, every buyer gets back everything they paid and the seller gets the NFT back.
/// @dev Sales run while the phase is Open and the time is before `endsAt`. Selling out, or the seller ending a raffle that
///      has no end date, moves `endsAt` to now, so "ended" needs no phase of its own.
///      Anyone can move a raffle along or, after RECOVERY_DELAY without progress, to a refund. The owner cannot take a
///      prize or a buyer's money, and the randomness settings can never change.
contract LabxRaffleV4 is Ownable2Step, ReentrancyGuardTransient, EIP712, IERC721Receiver {
    using SafeERC20 for IUsdc;

    /// @notice The longest a raffle can sell for. A raffle listed without an end date stops here.
    uint256 public constant MAX_DURATION = 180 days;
    /// @notice How long a step may stay stuck before anyone can send the raffle to a refund.
    uint256 public constant RECOVERY_DELAY = 3 days;
    uint256 public constant MAX_PACKAGES = 5;
    uint256 public constant MAX_FEE_BPS = 1_000;
    /// @dev Every delivery of an NFT gets exactly this much gas, so whether it works never depends on the caller.
    uint256 private constant DELIVERY_GAS = 1_000_000;
    /// @dev Enough gas left to be sure a delivery got all of DELIVERY_GAS. A call passes on at most 63/64 of what is left.
    uint256 private constant GAS_TO_DELIVER = 1_100_000;
    /// @notice Gas for Chainlink's answer. Picking a winner among 2^32 purchases takes about 170,000.
    uint32 public constant CALLBACK_GAS = 200_000;
    /// @notice Blocks Chainlink waits before it answers, so that a reorganised block cannot change a result.
    uint16 public constant CONFIRMATIONS = 10;
    bytes32 private constant PERMIT_TYPEHASH =
        keccak256("ListingPermit(address seller,address nft,uint256 tokenId,bytes32 listing,uint256 expiresAt)");

    enum Phase {
        None,
        Open,
        Drawing,
        Drawn,
        Settled,
        Cancelled
    }

    struct PackageInput {
        uint64 price;
        uint32 entries;
        uint32 supply;
    }

    /// @notice What the seller chooses.
    /// @param endsAt When sales stop. Zero means no end date.
    struct Listing {
        uint40 endsAt;
        uint32 minEntrants;
        PackageInput[] packages;
    }

    /// @notice One purchase, signed for by the buyer. See `buyFor`.
    /// @param terms Hash of the terms the buyer accepted.
    /// @param validBefore The payment cannot be collected from this time on.
    /// @param salt Tells apart two otherwise identical purchases.
    struct Order {
        address buyer;
        uint256 id;
        uint256 packageId;
        uint32 quantity;
        bytes32 terms;
        uint256 validBefore;
        bytes32 salt;
    }

    struct Package {
        uint64 price;
        uint32 entries;
        uint32 supply;
        uint32 sold;
    }

    /// @param balance USDC this raffle holds now. Zero once it is paid out, or once every buyer is refunded.
    struct Raffle {
        address seller;
        uint40 endsAt;
        Phase phase;
        uint8 packageCount;
        uint16 feeBps;
        address nft;
        uint32 minEntrants;
        uint32 entrants;
        uint32 packagesLeft;
        uint256 tokenId;
        uint96 balance;
        uint40 listedAt;
        uint40 requestedAt;
        uint40 drawnAt;
        bool openEnded;
        address winner;
        uint256 randomWord;
    }

    /// @dev `entriesEnd` is the running total of entries up to and including this purchase.
    struct Purchase {
        address buyer;
        uint96 entriesEnd;
    }

    /// @dev `paid` is what a refund returns. It goes back to zero once refunded.
    struct Entrant {
        uint128 paid;
        uint128 entries;
    }

    struct Config {
        address owner;
        address treasury;
        address verifier;
        uint16 feeBps;
        address usdc;
        address vrf;
    }

    error BadConfig();
    error IsPaused();
    error BadListing();
    error BadPermit();
    error PermitExpired();
    error OnlySellerCanList();
    error NftNotReceived();
    error NotOnSale();
    error SellerCannotEnter();
    error NotEnoughLeft();
    error CannotEnd();
    error NotEnded();
    error MinimumNotMet();
    error DrawFeeTooLow(uint256 needed);
    error NotChainlink();
    error NotDrawn();
    error NftNotDelivered();
    error CannotCancel();
    error NotCancelled();
    error NothingToReturn();
    error NothingOwed();
    error NotStray();
    error OnlySelf();

    event Listed(
        uint256 indexed id,
        address indexed seller,
        address indexed nft,
        uint256 tokenId,
        uint256 minEntrants,
        uint256 endsAt,
        bool openEnded
    );
    event Purchased(
        uint256 indexed id,
        address indexed buyer,
        uint256 packageId,
        uint256 quantity,
        uint256 entries,
        uint256 cost,
        bytes32 terms
    );
    /// @notice Sales stopped before `endsAt`: the raffle sold out, or its seller ended it.
    event Ended(uint256 indexed id);
    event DrawRequested(uint256 indexed id, uint256 indexed requestId);
    event WinnerDrawn(uint256 indexed id, address indexed winner, uint256 randomWord);
    event Settled(uint256 indexed id, address indexed winner, address indexed seller, uint256 proceeds, uint256 fee);
    event Cancelled(uint256 indexed id);
    event Refunded(uint256 indexed id, address indexed buyer, uint256 amount);
    event NftReturned(uint256 indexed id, address indexed seller);
    event PaymentHeld(address indexed to, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);
    event PausedSet(bool paused);
    event FeeSet(uint16 feeBps);
    event TreasurySet(address indexed treasury);
    event VerifierSet(address indexed verifier);

    IUsdc public immutable usdc;
    /// @notice Chainlink's contract. Fixed for good, so nobody can swap the source of randomness.
    IVrfWrapper public immutable vrf;

    /// @notice Where LABx's share is sent, from the next payout on.
    address public treasury;
    /// @notice LABx's share of sales for raffles listed from now on. Each raffle keeps the share it was listed with.
    uint16 public feeBps;
    /// @notice While true, nothing can be listed or bought. Everything else still works.
    bool public paused;
    /// @notice The key that signs listing permits. It can do nothing else.
    address public verifier;
    /// @notice Raffle ids run from 1 to this number.
    uint256 public raffleCount;

    /// @notice The raffle that holds an NFT, or zero.
    mapping(address nft => mapping(uint256 tokenId => uint256 id)) public heldBy;
    /// @notice What each buyer has paid into a raffle and not been refunded, and the entries they hold.
    mapping(uint256 id => mapping(address buyer => Entrant)) public entrantOf;
    /// @notice USDC that could not be sent to its owner, waiting for `withdraw`.
    mapping(address account => uint256 amount) public owed;

    mapping(uint256 id => Raffle) private _raffles;
    mapping(uint256 id => mapping(uint256 packageId => Package)) private _packages;
    mapping(uint256 id => Purchase[]) private _purchases;
    mapping(uint256 requestId => uint256 id) private _raffleOfRequest;

    constructor(Config memory config) Ownable(config.owner) EIP712("LABx Raffle", "4") {
        if (config.usdc.code.length == 0 || config.vrf.code.length == 0) revert BadConfig();
        usdc = IUsdc(config.usdc);
        vrf = IVrfWrapper(config.vrf);
        _setFee(config.feeBps);
        _setTreasury(config.treasury);
        _setVerifier(config.verifier);
        // Every deployment starts paused, so nothing is listed until the owner says so.
        _setPaused(true);
    }

    // --- seller ---

    /// @notice Lists an NFT. The seller calls the NFT's own `safeTransferFrom(seller, thisContract, tokenId, data)`. A
    ///         transfer without a valid listing is refused, so the NFT stays put.
    /// @param operator Whoever called the NFT. An approved third party cannot choose a listing's terms for the seller.
    /// @param data ABI-encoded (bytes listing, uint256 expiresAt, bytes permit). `listing` is an ABI-encoded Listing.
    ///        `permit` is LABx's signature, after checking the NFT, over the seller, the NFT and exactly those bytes.
    function onERC721Received(address operator, address seller, uint256 tokenId, bytes calldata data)
        external
        nonReentrant
        returns (bytes4)
    {
        if (paused) revert IsPaused();
        if (operator != seller) revert OnlySellerCanList();
        address nft = msg.sender;
        (bytes memory encoded, uint256 expiresAt, bytes memory permit) = abi.decode(data, (bytes, uint256, bytes));
        _checkPermit(seller, nft, tokenId, keccak256(encoded), expiresAt, permit);
        if (heldBy[nft][tokenId] != 0 || IERC721(nft).ownerOf(tokenId) != address(this)) revert NftNotReceived();

        uint256 id = ++raffleCount;
        heldBy[nft][tokenId] = id;
        _open(id, seller, nft, tokenId, abi.decode(encoded, (Listing)));
        return IERC721Receiver.onERC721Received.selector;
    }

    function _open(uint256 id, address seller, address nft, uint256 tokenId, Listing memory listing) private {
        uint32 supply = _setPackages(id, listing.packages);
        // A minimum above the number of packages could never be met.
        if (listing.minEntrants == 0 || listing.minEntrants > supply) revert BadListing();
        bool openEnded = listing.endsAt == 0;
        uint256 latest = block.timestamp + MAX_DURATION;
        if (!openEnded && (listing.endsAt <= block.timestamp || listing.endsAt > latest)) revert BadListing();

        Raffle storage r = _raffles[id];
        r.seller = seller;
        r.endsAt = openEnded ? uint40(latest) : listing.endsAt;
        r.phase = Phase.Open;
        r.packageCount = uint8(listing.packages.length);
        r.feeBps = feeBps;
        r.nft = nft;
        r.minEntrants = listing.minEntrants;
        r.packagesLeft = supply;
        r.tokenId = tokenId;
        r.listedAt = uint40(block.timestamp);
        r.openEnded = openEnded;
        emit Listed(id, seller, nft, tokenId, listing.minEntrants, r.endsAt, openEnded);
    }

    /// @notice The seller stops sales of a raffle that has no end date, once its minimum is met.
    function end(uint256 id) external {
        Raffle storage r = _raffles[id];
        if (msg.sender != r.seller || !r.openEnded || r.phase != Phase.Open || block.timestamp >= r.endsAt) {
            revert CannotEnd();
        }
        if (r.entrants < r.minEntrants) revert MinimumNotMet();
        r.endsAt = uint40(block.timestamp);
        emit Ended(id);
    }

    // --- buyer ---

    /// @notice Buys packages with USDC the caller has approved. The price is exactly what the package says.
    /// @param terms Hash of the terms the buyer accepted, recorded in the event.
    function buy(uint256 id, uint256 packageId, uint32 quantity, bytes32 terms) external nonReentrant {
        uint256 cost = _enter(msg.sender, id, packageId, quantity, terms);
        usdc.safeTransferFrom(msg.sender, address(this), cost);
    }

    /// @notice Buys for someone who signed a USDC payment for this order, so they need no approval and no ETH. Anyone can
    ///         send it. The payment's nonce is the hash of the order, so nothing in it can be changed or used twice.
    function buyFor(Order calldata order, bytes calldata signature) external nonReentrant {
        uint256 cost = _enter(order.buyer, order.id, order.packageId, order.quantity, order.terms);
        bytes32 nonce = keccak256(abi.encode(order));
        usdc.receiveWithAuthorization(order.buyer, address(this), cost, 0, order.validBefore, nonce, signature);
    }

    // --- anyone ---

    /// @notice Asks Chainlink for the winner of a raffle that ended with its minimum met. Happens once per raffle. The
    ///         caller pays Chainlink's fee, `vrf.calculateRequestPriceNative(CALLBACK_GAS, 1)`, and gets the rest back.
    function draw(uint256 id) external payable nonReentrant {
        Raffle storage r = _raffles[id];
        if (r.phase != Phase.Open || block.timestamp < r.endsAt) revert NotEnded();
        if (r.entrants < r.minEntrants) revert MinimumNotMet();
        r.phase = Phase.Drawing;
        r.requestedAt = uint40(block.timestamp);
        uint256 fee = vrf.calculateRequestPriceNative(CALLBACK_GAS, 1);
        if (msg.value < fee) revert DrawFeeTooLow(fee);
        // Chainlink's marker for a request paid in ETH.
        bytes memory payInEth = abi.encodeWithSelector(bytes4(keccak256("VRF ExtraArgsV1")), true);
        uint256 requestId = vrf.requestRandomWordsInNative{value: fee}(CALLBACK_GAS, CONFIRMATIONS, 1, payInEth);
        _raffleOfRequest[requestId] = id;
        emit DrawRequested(id, requestId);
        if (msg.value > fee) Address.sendValue(payable(msg.sender), msg.value - fee);
    }

    /// @notice Chainlink's answer. Sends nothing, because Chainlink does not retry a callback that fails.
    /// @dev An answer from RECOVERY_DELAY on is ignored, so nobody can see a result and still choose a refund.
    function rawFulfillRandomWords(uint256 requestId, uint256[] calldata randomWords) external {
        if (msg.sender != address(vrf)) revert NotChainlink();
        uint256 id = _raffleOfRequest[requestId];
        Raffle storage r = _raffles[id];
        if (r.phase != Phase.Drawing || block.timestamp >= r.requestedAt + RECOVERY_DELAY) return;
        uint256 word = randomWords[0];
        address winner = _buyerOfEntry(id, word % totalEntries(id));
        r.phase = Phase.Drawn;
        r.drawnAt = uint40(block.timestamp);
        r.winner = winner;
        r.randomWord = word;
        emit WinnerDrawn(id, winner, word);
    }

    /// @notice Pays out a drawn raffle: the NFT to the winner, the sales minus LABx's share to the seller.
    ///         The seller is paid only if the winner now owns the NFT. If the NFT still cannot be delivered
    ///         RECOVERY_DELAY after the draw, the raffle is cancelled and buyers are refunded instead.
    function settle(uint256 id) external nonReentrant {
        Raffle storage r = _raffles[id];
        if (r.phase != Phase.Drawn) revert NotDrawn();
        r.phase = Phase.Settled;
        uint256 gasBefore = gasleft();
        if (!_sendNft(r, r.winner)) {
            if (block.timestamp < r.drawnAt + RECOVERY_DELAY || gasBefore < GAS_TO_DELIVER) revert NftNotDelivered();
            r.phase = Phase.Cancelled;
            emit Cancelled(id);
            return;
        }
        _payOut(id, r);
    }

    /// @notice Calls a raffle off: buyers can be refunded in full and the NFT goes back to the seller.
    ///         The seller may do this until the minimum is met, the owner until the draw is requested, and anyone once the
    ///         raffle ended below its minimum or a step has been stuck for RECOVERY_DELAY.
    function cancel(uint256 id) external nonReentrant {
        Raffle storage r = _raffles[id];
        if (!_canCancel(r)) revert CannotCancel();
        r.phase = Phase.Cancelled;
        emit Cancelled(id);
        if (_sendNft(r, r.seller)) emit NftReturned(id, r.seller);
    }

    /// @notice Sends each listed buyer of a cancelled raffle everything they paid. Skips anyone already refunded.
    function refund(uint256 id, address[] calldata buyers) external nonReentrant {
        Raffle storage r = _raffles[id];
        if (r.phase != Phase.Cancelled) revert NotCancelled();
        for (uint256 i; i < buyers.length; ++i) {
            Entrant storage entrant = entrantOf[id][buyers[i]];
            uint256 amount = entrant.paid;
            if (amount == 0) continue;
            entrant.paid = 0;
            r.balance -= uint96(amount);
            emit Refunded(id, buyers[i], amount);
            _pay(buyers[i], amount);
        }
    }

    /// @notice Tries again to return a cancelled raffle's NFT that could not be sent back at the time.
    function returnNft(uint256 id) external nonReentrant {
        Raffle storage r = _raffles[id];
        if (r.phase != Phase.Cancelled || heldBy[r.nft][r.tokenId] != id) revert NothingToReturn();
        if (!_sendNft(r, r.seller)) revert NftNotDelivered();
        emit NftReturned(id, r.seller);
    }

    /// @notice Collects USDC that could not be sent to the caller earlier.
    function withdraw() external nonReentrant {
        uint256 amount = owed[msg.sender];
        if (amount == 0) revert NothingOwed();
        owed[msg.sender] = 0;
        emit Withdrawn(msg.sender, amount);
        usdc.safeTransfer(msg.sender, amount);
    }

    // --- owner ---

    function setPaused(bool next) external onlyOwner {
        _setPaused(next);
    }

    function setFee(uint16 next) external onlyOwner {
        _setFee(next);
    }

    function setTreasury(address next) external onlyOwner {
        _setTreasury(next);
    }

    /// @notice The zero address stops new listings.
    function setVerifier(address next) external onlyOwner {
        _setVerifier(next);
    }

    /// @notice Sends on an NFT that arrived by a plain transfer and belongs to no raffle, for example to return it.
    /// @dev USDC is refused because its `transferFrom` has the same selector as an NFT's.
    function returnStrayNft(address nft, uint256 tokenId, address to) external onlyOwner nonReentrant {
        if (heldBy[nft][tokenId] != 0 || nft == address(usdc)) revert NotStray();
        IERC721(nft).transferFrom(address(this), to, tokenId);
    }

    /// @dev Without an owner, a leaked verifier key could never be replaced.
    function renounceOwnership() public pure override {
        revert BadConfig();
    }

    // --- views ---

    function getRaffle(uint256 id) external view returns (Raffle memory raffle, Package[] memory packages) {
        raffle = _raffles[id];
        packages = new Package[](raffle.packageCount);
        for (uint256 i; i < packages.length; ++i) {
            packages[i] = _packages[id][i];
        }
    }

    function totalEntries(uint256 id) public view returns (uint256) {
        Purchase[] storage list = _purchases[id];
        return list.length == 0 ? 0 : list[list.length - 1].entriesEnd;
    }

    /// @notice Up to `count` purchases from position `start`, oldest first. A shorter page is the last one.
    function getPurchases(uint256 id, uint256 start, uint256 count) external view returns (Purchase[] memory page) {
        Purchase[] storage list = _purchases[id];
        if (start >= list.length) return page;
        uint256 left = list.length - start;
        page = new Purchase[](count < left ? count : left);
        for (uint256 i; i < page.length; ++i) {
            page[i] = list[start + i];
        }
    }

    // --- internals ---

    /// @dev Records a purchase and returns what the caller must now collect from the buyer.
    function _enter(address buyer, uint256 id, uint256 packageId, uint32 quantity, bytes32 terms)
        private
        returns (uint256 cost)
    {
        if (paused) revert IsPaused();
        Raffle storage r = _raffles[id];
        if (r.phase != Phase.Open || block.timestamp >= r.endsAt) revert NotOnSale();
        if (buyer == r.seller) revert SellerCannotEnter();
        Package storage p = _packages[id][packageId];
        // An unknown package has no supply, so it fails here too.
        if (quantity == 0 || quantity > p.supply - p.sold) revert NotEnoughLeft();

        // A raffle's packages number at most 2^32 - 1, so its sales fit 96 bits and its entries 64.
        cost = uint256(p.price) * quantity;
        uint256 entries = uint256(p.entries) * quantity;
        p.sold += quantity;
        Entrant storage entrant = entrantOf[id][buyer];
        if (entrant.paid == 0) r.entrants += 1;
        entrant.paid += uint128(cost);
        entrant.entries += uint128(entries);
        _purchases[id].push(Purchase(buyer, uint96(totalEntries(id) + entries)));
        r.balance += uint96(cost);
        r.packagesLeft -= quantity;
        emit Purchased(id, buyer, packageId, quantity, entries, cost, terms);
        if (r.packagesLeft == 0) {
            r.endsAt = uint40(block.timestamp);
            emit Ended(id);
        }
    }

    function _checkPermit(
        address seller,
        address nft,
        uint256 tokenId,
        bytes32 listing,
        uint256 expiresAt,
        bytes memory signature
    ) private view {
        if (block.timestamp > expiresAt) revert PermitExpired();
        bytes32 digest =
            _hashTypedDataV4(keccak256(abi.encode(PERMIT_TYPEHASH, seller, nft, tokenId, listing, expiresAt)));
        // `recover` never returns the zero address, so a zero verifier accepts nothing.
        if (ECDSA.recover(digest, signature) != verifier) revert BadPermit();
    }

    function _setPackages(uint256 id, PackageInput[] memory inputs) private returns (uint32 supply) {
        if (inputs.length == 0 || inputs.length > MAX_PACKAGES) revert BadListing();
        for (uint256 i; i < inputs.length; ++i) {
            PackageInput memory input = inputs[i];
            if (input.price == 0 || input.entries == 0 || input.supply == 0) revert BadListing();
            // Checked arithmetic refuses more than 2^32 - 1 packages in all.
            supply += input.supply;
            _packages[id][i] = Package(input.price, input.entries, input.supply, 0);
        }
    }

    /// @dev The first purchase whose running total passes `entry`, counting entries from zero.
    function _buyerOfEntry(uint256 id, uint256 entry) private view returns (address) {
        Purchase[] storage list = _purchases[id];
        uint256 low;
        uint256 high = list.length - 1;
        while (low < high) {
            uint256 middle = (low + high) / 2;
            if (list[middle].entriesEnd > entry) high = middle;
            else low = middle + 1;
        }
        return list[low].buyer;
    }

    function _canCancel(Raffle storage r) private view returns (bool) {
        if (r.phase == Phase.Drawing) return block.timestamp >= r.requestedAt + RECOVERY_DELAY;
        if (r.phase != Phase.Open) return false;
        if (msg.sender == owner() || block.timestamp >= r.endsAt + RECOVERY_DELAY) return true;
        return r.entrants < r.minEntrants && (msg.sender == r.seller || block.timestamp >= r.endsAt);
    }

    function _payOut(uint256 id, Raffle storage r) private {
        uint256 sales = r.balance;
        r.balance = 0;
        uint256 fee = sales * r.feeBps / 10_000;
        emit Settled(id, r.winner, r.seller, sales - fee, fee);
        _pay(r.seller, sales - fee);
        _pay(treasury, fee);
    }

    /// @dev Returns false, with nothing changed, when the NFT cannot be delivered for any reason.
    function _sendNft(Raffle storage r, address to) private returns (bool) {
        try this.deliver{gas: DELIVERY_GAS}(r.nft, r.tokenId, to) {
            delete heldBy[r.nft][r.tokenId];
            return true;
        } catch {
            return false;
        }
    }

    /// @dev Only this contract calls this, so that whatever a collection does wrong fails and rolls back on its own.
    function deliver(address nft, uint256 tokenId, address to) external {
        if (msg.sender != address(this)) revert OnlySelf();
        IERC721(nft).transferFrom(address(this), to, tokenId);
        if (IERC721(nft).ownerOf(tokenId) != to) revert NftNotDelivered();
    }

    /// @dev USDC can refuse an address. That payment then waits in `owed`, so it cannot hold up anyone else.
    function _pay(address to, uint256 amount) private {
        if (amount == 0) return;
        try this.sendUsdc(to, amount) {}
        catch {
            owed[to] += amount;
            emit PaymentHeld(to, amount);
        }
    }

    /// @dev Only this contract calls this, so that a payment that goes wrong in any way fails and rolls back on its own.
    function sendUsdc(address to, uint256 amount) external {
        if (msg.sender != address(this)) revert OnlySelf();
        usdc.safeTransfer(to, amount);
    }

    function _setPaused(bool next) private {
        paused = next;
        emit PausedSet(next);
    }

    function _setFee(uint16 next) private {
        if (next > MAX_FEE_BPS) revert BadConfig();
        feeBps = next;
        emit FeeSet(next);
    }

    function _setTreasury(address next) private {
        if (next == address(0)) revert BadConfig();
        treasury = next;
        emit TreasurySet(next);
    }

    function _setVerifier(address next) private {
        verifier = next;
        emit VerifierSet(next);
    }
}
