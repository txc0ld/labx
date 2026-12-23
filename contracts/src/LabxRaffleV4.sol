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
///         an end date if they want one. Buyers buy packages. When the raffle ends with enough entrants, Chainlink picks
///         the winner, the winner is sent the NFT and the seller is sent the sales minus LABx's percentage. With fewer
///         entrants than the minimum, every buyer gets back everything they paid and the seller gets the NFT back, unless
///         the seller chose to go ahead with fewer before sales stopped.
/// @dev Sales run while the phase is Open and the time is before `endsAt`. Selling out, or the seller ending a raffle that
///      has no end date, moves `endsAt` to now, so "ended" needs no phase of its own.
///      A purchase is final. Nothing lets a buyer leave, or sell or move their entries. Money only goes back when the whole
///      raffle is called off, and then to every buyer.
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
    /// @dev Every delivery of an NFT gets at most this much gas. The dearest tested on Sepolia's prices takes 400,000.
    uint256 private constant DELIVERY_GAS = 3_000_000;
    /// @dev Enough gas left to be sure a delivery could use all of DELIVERY_GAS. A call passes on at most 63/64 of the rest.
    uint256 private constant GAS_TO_DELIVER = 3_200_000;
    /// @notice Gas for Chainlink's answer, which only overwrites three storage slots and takes under 45,000.
    uint32 public constant CALLBACK_GAS = 100_000;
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
        uint24 entries;
        uint32 supply;
    }

    /// @notice What the seller chooses.
    /// @param endsAt When sales stop. Zero means no end date.
    /// @param minEntrants With fewer, buyers are refunded, unless the seller goes ahead. At most the first package's supply.
    /// @param feeBps LABx's share as the seller was shown it. The listing fails if it has changed.
    /// @param packages The cheapest one first.
    struct Listing {
        uint40 endsAt;
        uint32 minEntrants;
        uint16 feeBps;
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
        uint24 entries;
        uint32 supply;
        uint32 sold;
    }

    /// @param endsAt When sales stop, or stopped.
    /// @param balance USDC this raffle holds now. Zero once it is paid out, or once every buyer is refunded.
    /// @param minimumWaived The seller goes ahead with fewer entrants than the minimum. See `goAhead`.
    /// @param since When the current step began: Chainlink was asked, it answered, or the NFT first could not be sent.
    /// @param randomWord Chainlink's number once drawn. While drawing, the id of the request.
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
        uint40 since;
        uint32 purchaseCount;
        bool openEnded;
        bool minimumWaived;
        bool deliveryFailed;
        uint256 randomWord;
    }

    /// @notice Everything about a raffle in one read.
    /// @param winner Zero until the draw.
    /// @param nftHeld Whether the contract still holds the NFT for this raffle.
    struct RaffleView {
        Raffle raffle;
        Package[] packages;
        uint256 totalEntries;
        address winner;
        bool nftHeld;
    }

    /// @dev `entriesEnd` is the running total of entries up to and including this purchase. A package has fewer than 2^24
    ///      entries and a raffle fewer than 2^32 packages, so it always fits.
    struct Purchase {
        address buyer;
        uint56 entriesEnd;
        uint8 packageId;
        uint32 quantity;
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
    error FeeChanged();
    error BadPermit();
    error PermitExpired();
    error OnlySellerCanList();
    error NftNotReceived();
    error NotOnSale();
    error SellerCannotEnter();
    error NotEnoughLeft();
    error ReservedForNewEntrants();
    error CannotGoAhead();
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
    /// @notice The seller goes ahead with fewer entrants than the minimum.
    event MinimumWaived(uint256 indexed id, uint256 entrants);
    /// @notice Sales stopped before `endsAt`: the raffle sold out, or its seller ended it.
    event Ended(uint256 indexed id);
    event DrawRequested(uint256 indexed id, uint256 indexed requestId);
    event Drawn(uint256 indexed id, uint256 randomWord);
    /// @notice The NFT could not be sent to the winner. If it still cannot RECOVERY_DELAY from now, buyers are refunded.
    event DeliveryFailed(uint256 indexed id);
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
    mapping(uint256 id => mapping(uint256 index => Purchase)) private _purchases;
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
        // Each entrant the raffle needs must be able to buy the cheapest package, which comes first.
        if (listing.minEntrants == 0 || listing.minEntrants > listing.packages[0].supply) revert BadListing();
        bool openEnded = listing.endsAt == 0;
        uint256 latest = block.timestamp + MAX_DURATION;
        if (!openEnded && (listing.endsAt <= block.timestamp || listing.endsAt > latest)) revert BadListing();
        if (listing.feeBps != feeBps) revert FeeChanged();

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

    /// @notice The seller lets the raffle be drawn with the entrants it has, even below its minimum. Fewer entrants only
    ///         improve each buyer's chance. A raffle without an end date stops selling now. One with an end date sells until
    ///         then, as its buyers were told. The seller cannot cancel after this.
    function goAhead(uint256 id) external {
        Raffle storage r = _raffles[id];
        if (msg.sender != r.seller || r.phase != Phase.Open || block.timestamp >= r.endsAt || r.entrants == 0) {
            revert CannotGoAhead();
        }
        if (!_minimumMet(r)) {
            r.minimumWaived = true;
            emit MinimumWaived(id, r.entrants);
        } else if (!r.openEnded) {
            // It goes ahead by itself on its end date.
            revert CannotGoAhead();
        }
        if (r.openEnded) {
            r.endsAt = uint40(block.timestamp);
            emit Ended(id);
        }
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

    /// @notice Asks Chainlink for the winner of a raffle that ended with its minimum met. Happens once per raffle.
    /// @dev The caller pays Chainlink's fee and gets the change back. The fee follows the transaction's own gas price.
    ///      Chainlink's contract works it out: `estimateRequestPriceNative(CALLBACK_GAS, 1, maxFeePerGas)`.
    function draw(uint256 id) external payable nonReentrant {
        Raffle storage r = _raffles[id];
        if (r.phase != Phase.Open || block.timestamp < r.endsAt) revert NotEnded();
        if (!_minimumMet(r)) revert MinimumNotMet();
        r.phase = Phase.Drawing;
        r.since = uint40(block.timestamp);
        uint256 fee = vrf.calculateRequestPriceNative(CALLBACK_GAS, 1);
        if (msg.value < fee) revert DrawFeeTooLow(fee);
        // Chainlink's marker for a request paid in ETH.
        bytes memory payInEth = abi.encodeWithSelector(bytes4(keccak256("VRF ExtraArgsV1")), true);
        uint256 requestId = vrf.requestRandomWordsInNative{value: fee}(CALLBACK_GAS, CONFIRMATIONS, 1, payInEth);
        _raffleOfRequest[requestId] = id;
        // Also makes sure that Chainlink's answer overwrites a used storage slot, which costs far less than a new one.
        r.randomWord = requestId;
        emit DrawRequested(id, requestId);
        if (msg.value > fee) Address.sendValue(payable(msg.sender), msg.value - fee);
    }

    /// @notice Chainlink's answer. Only stores the number, because Chainlink does not retry a callback that fails.
    /// @dev An answer from RECOVERY_DELAY on is ignored, so nobody can see a result and still choose a refund.
    function rawFulfillRandomWords(uint256 requestId, uint256[] calldata randomWords) external {
        if (msg.sender != address(vrf)) revert NotChainlink();
        uint256 id = _raffleOfRequest[requestId];
        Raffle storage r = _raffles[id];
        if (r.phase != Phase.Drawing || block.timestamp >= r.since + RECOVERY_DELAY) return;
        r.phase = Phase.Drawn;
        r.since = uint40(block.timestamp);
        r.randomWord = randomWords[0];
        emit Drawn(id, randomWords[0]);
    }

    /// @notice Pays out a drawn raffle: the NFT to the winner, the sales minus LABx's share to the seller. The seller is
    ///         paid only if the winner now owns the NFT. If the NFT cannot be sent, and still cannot RECOVERY_DELAY after
    ///         that was first shown, the raffle is cancelled and buyers are refunded instead.
    function settle(uint256 id) external nonReentrant {
        Raffle storage r = _raffles[id];
        if (r.phase != Phase.Drawn) revert NotDrawn();
        r.phase = Phase.Settled;
        if (_sendNft(r, winnerOf(id))) {
            _payOut(id, r);
        } else if (!r.deliveryFailed) {
            r.phase = Phase.Drawn;
            r.deliveryFailed = true;
            r.since = uint40(block.timestamp);
            emit DeliveryFailed(id);
        } else if (block.timestamp >= r.since + RECOVERY_DELAY) {
            _callOff(id, r);
        } else {
            revert NftNotDelivered();
        }
    }

    /// @notice Calls a raffle off: buyers can be refunded in full and the NFT goes back to the seller.
    ///         The seller may do this until the minimum is met, the owner until the draw is requested, and anyone once the
    ///         raffle ended below its minimum or a step has been stuck for RECOVERY_DELAY.
    function cancel(uint256 id) external nonReentrant {
        Raffle storage r = _raffles[id];
        if (!_canCancel(r)) revert CannotCancel();
        _callOff(id, r);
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

    /// @notice Sends an account the USDC that could not be sent to it earlier. Anyone can do this for anyone.
    function withdraw(address account) external nonReentrant {
        uint256 amount = owed[account];
        if (amount == 0) revert NothingOwed();
        owed[account] = 0;
        emit Withdrawn(account, amount);
        usdc.safeTransfer(account, amount);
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

    function getRaffle(uint256 id) external view returns (RaffleView memory v) {
        v.raffle = _raffles[id];
        v.packages = new Package[](v.raffle.packageCount);
        for (uint256 i; i < v.packages.length; ++i) {
            v.packages[i] = _packages[id][i];
        }
        v.totalEntries = totalEntries(id);
        v.winner = winnerOf(id);
        v.nftHeld = id != 0 && heldBy[v.raffle.nft][v.raffle.tokenId] == id;
    }

    function totalEntries(uint256 id) public view returns (uint256) {
        uint256 count = _raffles[id].purchaseCount;
        return count == 0 ? 0 : _purchases[id][count - 1].entriesEnd;
    }

    /// @notice Who holds the drawn entry, or zero if there is no draw. Entries are numbered from zero in the order they were
    ///         bought, and the drawn one is Chainlink's number modulo their total.
    function winnerOf(uint256 id) public view returns (address) {
        Raffle storage r = _raffles[id];
        if (r.phase != Phase.Drawn && r.phase != Phase.Settled) return address(0);
        uint256 entry = r.randomWord % totalEntries(id);
        // Find the first purchase whose running total passes the entry.
        uint256 low;
        uint256 high = r.purchaseCount - 1;
        while (low < high) {
            uint256 middle = (low + high) / 2;
            if (_purchases[id][middle].entriesEnd > entry) high = middle;
            else low = middle + 1;
        }
        return _purchases[id][low].buyer;
    }

    /// @notice Up to `count` purchases from position `start`, oldest first.
    function getPurchases(uint256 id, uint256 start, uint256 count) external view returns (Purchase[] memory page) {
        uint256 total = _raffles[id].purchaseCount;
        if (start >= total) return page;
        uint256 left = total - start;
        page = new Purchase[](count < left ? count : left);
        for (uint256 i; i < page.length; ++i) {
            page[i] = _purchases[id][start + i];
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

        // A raffle has fewer than 2^32 packages, so its sales fit 96 bits.
        cost = uint256(p.price) * quantity;
        uint256 entries = uint256(p.entries) * quantity;
        uint256 entriesEnd = totalEntries(id) + entries;
        p.sold += quantity;
        _purchases[id][r.purchaseCount] = Purchase(buyer, uint56(entriesEnd), uint8(packageId), quantity);
        r.purchaseCount += 1;
        r.balance += uint96(cost);
        r.packagesLeft -= quantity;
        Entrant storage entrant = entrantOf[id][buyer];
        if (entrant.paid == 0) r.entrants += 1;
        entrant.paid += uint128(cost);
        entrant.entries += uint128(entries);
        // The last of the cheapest package are kept for new entrants, so that nobody can put the minimum out of reach.
        Package storage cheapest = _packages[id][0];
        if (!_minimumMet(r) && uint256(r.entrants) + cheapest.supply - cheapest.sold < r.minEntrants) {
            revert ReservedForNewEntrants();
        }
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
            if (input.price < inputs[0].price) revert BadListing();
            // Checked arithmetic refuses more than 2^32 - 1 packages in all.
            supply += input.supply;
            _packages[id][i] = Package(input.price, input.entries, input.supply, 0);
        }
    }

    function _minimumMet(Raffle storage r) private view returns (bool) {
        return r.minimumWaived || r.entrants >= r.minEntrants;
    }

    function _canCancel(Raffle storage r) private view returns (bool) {
        if (r.phase == Phase.Drawing) return block.timestamp >= r.since + RECOVERY_DELAY;
        if (r.phase != Phase.Open) return false;
        if (msg.sender == owner() || block.timestamp >= r.endsAt + RECOVERY_DELAY) return true;
        return !_minimumMet(r) && (msg.sender == r.seller || block.timestamp >= r.endsAt);
    }

    /// @dev Opens refunds, whether or not the NFT can go back to the seller now.
    function _callOff(uint256 id, Raffle storage r) private {
        r.phase = Phase.Cancelled;
        emit Cancelled(id);
        if (_sendNft(r, r.seller)) emit NftReturned(id, r.seller);
    }

    function _payOut(uint256 id, Raffle storage r) private {
        uint256 sales = r.balance;
        r.balance = 0;
        uint256 fee = sales * r.feeBps / 10_000;
        emit Settled(id, winnerOf(id), r.seller, sales - fee, fee);
        _pay(r.seller, sales - fee);
        _pay(treasury, fee);
    }

    /// @dev Returns false, with nothing changed, only when the NFT cannot be sent. A delivery that may have failed for lack
    ///      of gas proves nothing, so that reverts. It also makes a wallet's gas estimate cover the delivery: an estimate
    ///      is the least gas a call succeeds with, and a call that quietly skipped the NFT would succeed with less.
    function _sendNft(Raffle storage r, address to) private returns (bool) {
        uint256 gasBefore = gasleft();
        try this.deliver{gas: DELIVERY_GAS}(r.nft, r.tokenId, to) {
            delete heldBy[r.nft][r.tokenId];
            return true;
        } catch {
            if (gasBefore < GAS_TO_DELIVER) revert NftNotDelivered();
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
        // LABx's share would be lost at either address.
        if (next == address(0) || next == address(this)) revert BadConfig();
        treasury = next;
        emit TreasurySet(next);
    }

    function _setVerifier(address next) private {
        verifier = next;
        emit VerifierSet(next);
    }
}
