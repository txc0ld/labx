import { parseAbi, type Address } from "viem";

/** The LabxRaffleV4 functions, events and errors the site and the draw runner use. A test compares them with the compiled contract. */
export const raffleAbi = parseAbi([
  "struct Package { uint64 price; uint24 entries; uint32 supply; uint32 sold; }",
  "struct Raffle { address seller; uint40 endsAt; uint8 phase; uint8 packageCount; uint16 feeBps; address nft; uint32 minEntrants; uint32 entrants; uint32 packagesLeft; uint256 tokenId; uint96 balance; uint40 listedAt; uint40 since; uint32 purchaseCount; bool openEnded; bool minimumWaived; bool deliveryFailed; uint256 randomWord; }",
  "struct RaffleView { Raffle raffle; Package[] packages; uint256 totalEntries; address winner; bool nftHeld; }",
  "struct Purchase { address buyer; uint56 entriesEnd; uint8 packageId; uint32 quantity; }",
  "struct Order { address buyer; uint256 id; uint256 packageId; uint32 quantity; bytes32 terms; uint256 validBefore; bytes32 salt; }",
  "function raffleCount() view returns (uint256)",
  "function getRaffle(uint256 id) view returns (RaffleView v)",
  "function getPurchases(uint256 id, uint256 start, uint256 count) view returns (Purchase[] page)",
  "function entrantOf(uint256 id, address buyer) view returns (uint128 paid, uint128 entries)",
  "function owed(address account) view returns (uint256 amount)",
  "function feeBps() view returns (uint16)",
  "function paused() view returns (bool)",
  "function verifier() view returns (address)",
  "function CALLBACK_GAS() view returns (uint32)",
  "function goAhead(uint256 id)",
  "function buy(uint256 id, uint256 packageId, uint32 quantity, bytes32 terms)",
  "function buyFor(Order order, bytes signature)",
  "function draw(uint256 id) payable",
  "function settle(uint256 id)",
  "function cancel(uint256 id)",
  "function refund(uint256 id, address[] buyers)",
  "function returnNft(uint256 id)",
  "function withdraw(address account)",
  "event Listed(uint256 indexed id, address indexed seller, address indexed nft, uint256 tokenId, uint256 minEntrants, uint256 endsAt, bool openEnded)",
  "event Purchased(uint256 indexed id, address indexed buyer, uint256 packageId, uint256 quantity, uint256 entries, uint256 cost, bytes32 terms)",
  "event Settled(uint256 indexed id, address indexed winner, address indexed seller, uint256 proceeds, uint256 fee)",
  "event Cancelled(uint256 indexed id)",
  "event Refunded(uint256 indexed id, address indexed buyer, uint256 amount)",
  "error IsPaused()",
  "error BadListing()",
  "error FeeChanged()",
  "error BadPermit()",
  "error PermitExpired()",
  "error OnlySellerCanList()",
  "error NftNotReceived()",
  "error NotOnSale()",
  "error SellerCannotEnter()",
  "error NotEnoughLeft()",
  "error ReservedForNewEntrants()",
  "error CannotGoAhead()",
  "error NotEnded()",
  "error MinimumNotMet()",
  "error DrawFeeTooLow(uint256 needed)",
  "error NotDrawn()",
  "error NftNotDelivered()",
  "error CannotCancel()",
  "error NotCancelled()",
  "error NothingToReturn()",
  "error NothingOwed()"
]);

/** Chainlink's pay-per-request contract. The fee depends on the gas price of the transaction that asks. */
export const vrfAbi = parseAbi([
  "function estimateRequestPriceNative(uint32 callbackGasLimit, uint32 numWords, uint256 requestGasPriceWei) view returns (uint256)"
]);

export const nftAbi = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function name() view returns (string)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function supportsInterface(bytes4 interfaceId) view returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)",
  "function owner() view returns (address)",
  "function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)"
]);

export const usdcAbi = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)"
]);

export type Deployment = {
  chainId: number;
  raffle: Address;
  /** Block the contract was created in, the first one worth searching for its events. */
  block: bigint;
  usdc: Address;
  /** USDC's name in its own signing domain. It differs between networks. */
  usdcName: string;
  vrf: Address;
};
