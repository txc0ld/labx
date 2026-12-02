import {
  BaseError,
  ContractFunctionZeroDataError,
  decodeEventLog,
  erc20Abi,
  erc721Abi,
  ExecutionRevertedError,
  formatLog,
  getAbiItem,
  HttpRequestError,
  isAddress,
  keccak256,
  numberToHex,
  pad,
  RpcRequestError,
  TimeoutError,
  toEventSelector,
  zeroAddress,
  zeroHash,
  type Address,
  type PublicClient
} from "viem";
import { browserArtworkMetadata, type ArtworkMetadata } from "./metadata";
import { requireExpectedPolicy } from "./action-trust";
import { buyerFee } from "./fees";
import { requirePublishedTerms } from "../published-terms";
import { raffleAbi } from "./abi";
import { attestDeployment, blockRef } from "./deployment";
import type {
  ActionTrustInput,
  AccountRaffleState,
  AdmissionReview,
  AdmissionStatus,
  BlockRef,
  DeploymentManifest,
  DeploymentStatus,
  HistoryItem,
  MembershipQuote,
  Page,
  Raffle,
  RafflePolicy,
  RaffleSnapshot
} from "./types";
import { readDrawFunding } from "./vrf-funding";
import { CATALOG_PAGE_LIMIT } from "./types";
import { boundedNumber, positiveId, sameAddress } from "./validation";

const REVEALED = getAbiItem({ abi: raffleAbi, name: "Revealed" });
/** Blocks per Revealed-event query, and the most queries one read makes going back from its block: 20,000 blocks, about 2.8 days on Sepolia. */
const REVEAL_LOG_WINDOW = 2_000n;
const REVEAL_LOG_WINDOWS = 10;
/** The events account history lists. Each has the raffle id as its first indexed argument and the account as its second. */
const HOLDER_TOPICS = (["PackPurchased", "PrizeClaimed", "PrizeReclaimed", "ProceedsClaimed", "FeeClaimed", "Refunded"] as const).map(
  name => toEventSelector(getAbiItem({ abi: raffleAbi, name }))
);
/**
 * An NFT read's default when the collection itself answered with a revert or no data, as one without the token or the
 * function does. A failed request, a timeout or another node error says nothing about the NFT, so it is thrown.
 */
function collectionDefault<T>(fallback: T) {
  return (error: unknown): T => {
    // Nethermind and OpenEthereum report a revert as -32015 "VM execution error." with data "Reverted 0x…".
    const answered =
      error instanceof BaseError &&
      error.walk(cause => cause instanceof HttpRequestError || cause instanceof TimeoutError) === null &&
      error.walk(
        cause =>
          cause instanceof ExecutionRevertedError ||
          cause instanceof ContractFunctionZeroDataError ||
          (cause instanceof RpcRequestError && cause.code === -32015 && typeof cause.data === "string" && cause.data.startsWith("Reverted"))
      ) !== null;
    if (!answered) throw error;
    return fallback;
  };
}

export function createReader(client: PublicClient, manifest: DeploymentManifest) {
  let verified: BlockRef | null = null;
  async function checkedBlock(requested?: BlockRef): Promise<BlockRef> {
    const at = await blockRef(client, requested);
    if (verified?.hash !== at.hash) {
      const status = await attestDeployment(client, manifest, at);
      if (status.kind !== "verified") throw new Error(status.reason);
      verified = at;
    }
    if ((await client.getChainId()) !== manifest.chainId) throw new Error("RPC network changed.");
    return at;
  }
  /** Attests the latest block. A verified block is recorded, so reads at it do not attest it again. */
  async function attest(): Promise<DeploymentStatus> {
    const status = await attestDeployment(client, manifest);
    if (status.kind === "verified") verified = status.block;
    return status;
  }

  type PageGlobals = Pick<RaffleSnapshot, "paused" | "owner" | "ethEnabled" | "drawStartGrace" | "randomnessGrace" | "revealGrace">;
  const baseAt = (at: BlockRef) => ({ address: manifest.address, abi: raffleAbi, blockNumber: at.number });
  async function readRaffleTuple(id: bigint, at: BlockRef): Promise<Raffle> {
    const value = await client.readContract({ ...baseAt(at), functionName: "getRaffle", args: [id] });
    if (value.seller === zeroAddress) throw new Error("Raffle not found.");
    if (value.packCount < 1 || value.packCount > 8 || value.phase > 6) throw new Error("Raffle data is invalid.");
    return value;
  }
  async function readPageGlobals(at: BlockRef): Promise<PageGlobals> {
    const base = baseAt(at);
    const [paused, owner, ethEnabled, drawStartGrace, randomnessGrace, revealGrace] = await Promise.all([
      client.readContract({ ...base, functionName: "paused" }),
      client.readContract({ ...base, functionName: "owner" }),
      client.readContract({ ...base, functionName: "ethPathEnabled" }),
      client.readContract({ ...base, functionName: "DRAW_START_GRACE" }),
      client.readContract({ ...base, functionName: "VRF_ABORT_AFTER" }),
      client.readContract({ ...base, functionName: "REVEAL_GRACE" })
    ]);
    return { paused, owner, ethEnabled, drawStartGrace, randomnessGrace, revealGrace };
  }
  async function assembleRaffle(id: bigint, at: BlockRef, raffle: Raffle, globals: PageGlobals): Promise<RaffleSnapshot> {
    const base = baseAt(at);
    const [policy, lotCount, accounting, packs, record, reviewHash] = await Promise.all([
      client.readContract({ ...base, functionName: "getRafflePolicy", args: [id] }),
      client.readContract({ ...base, functionName: "lotCount", args: [id] }),
      client.readContract({ ...base, functionName: "getRaffleAccounting", args: [id] }),
      Promise.all(
        Array.from({ length: raffle.packCount }, (_, packId) =>
          client.readContract({ ...base, functionName: "getPack", args: [id, packId] })
        )
      ),
      client.readContract({ ...base, functionName: "getRaffleAdmission", args: [id] }),
      raffle.phase === 0 ? client.readContract({ ...base, functionName: "draftReviewHash", args: [id] }) : Promise.resolve(null)
    ]);
    const admission: AdmissionStatus =
      reviewHash === null
        ? { status: record.approvedAtOpening ? "opened" : "not-opened", reviewHash: null, record }
        : {
            status:
              record.approvedReviewHash === zeroHash
                ? "pending"
                : record.approvedReviewHash === reviewHash && sameAddress(record.approvedBy, globals.owner)
                  ? "approved"
                  : "changed",
            reviewHash,
            record
          };
    return { id, block: at, raffle, packs, policy, lotCount, accounting, admission, ...globals };
  }
  async function readOwner({ block }: { block?: BlockRef } = {}) {
    const at = await checkedBlock(block);
    const owner = await client.readContract({ ...baseAt(at), functionName: "owner" });
    await checkedBlock(at);
    return { owner, block: at };
  }
  async function readNftOwner({ nft, tokenId }: { nft: Address; tokenId: bigint }) {
    if (!isAddress(nft) || nft === zeroAddress) throw new Error("A nonzero NFT contract address is required.");
    if (typeof tokenId !== "bigint" || tokenId < 0n || tokenId >= 2n ** 256n) throw new Error("Invalid NFT token identifier.");
    const at = await checkedBlock();
    const owner = await client.readContract({
      address: nft,
      abi: erc721Abi,
      functionName: "ownerOf",
      args: [tokenId],
      blockNumber: at.number
    });
    await checkedBlock(at);
    return { owner, block: at };
  }
  async function readRaffle({ id, block }: { id: bigint; block?: BlockRef }): Promise<RaffleSnapshot> {
    positiveId(id);
    const at = await checkedBlock(block);
    const [raffle, globals] = await Promise.all([readRaffleTuple(id, at), readPageGlobals(at)]);
    const snapshot = await assembleRaffle(id, at, raffle, globals);
    await checkedBlock(at);
    return snapshot;
  }
  async function readArtwork({ id, block }: { id: bigint; block?: BlockRef }): Promise<ArtworkMetadata> {
    positiveId(id);
    const at = await checkedBlock(block);
    const raffle = await readRaffleTuple(id, at);
    const fallback = { title: raffle.title, description: "", image: null };
    let artwork: ArtworkMetadata = fallback;
    try {
      const uri = await client.readContract({
        address: raffle.nft,
        abi: erc721Abi,
        functionName: "tokenURI",
        args: [raffle.tokenId],
        blockNumber: at.number
      });
      const metadata = await browserArtworkMetadata(uri);
      artwork = metadata ? { ...metadata, title: raffle.title } : fallback;
    } catch {
      /* Expected token and metadata failures use the recorded title. */
    }
    await checkedBlock(at);
    return artwork;
  }
  async function paginateRaffles({
    cursor = 1n,
    limit = 12,
    block,
    seller,
    draftOnly = false
  }: { cursor?: bigint; limit?: number; block?: BlockRef; seller?: Address; draftOnly?: boolean } = {}): Promise<Page<RaffleSnapshot>> {
    positiveId(cursor);
    boundedNumber(limit, 1, CATALOG_PAGE_LIMIT);
    const at = await checkedBlock(block);
    const nextId = await client.readContract({ address: manifest.address, abi: raffleAbi, functionName: "nextId", blockNumber: at.number });
    if (cursor > nextId) throw new Error("Catalog cursor is outside this block snapshot.");
    const end = cursor + BigInt(limit) < nextId ? cursor + BigInt(limit) : nextId;
    const ids: bigint[] = [];
    for (let id = cursor; id < end; id++) ids.push(id);
    const tuples = await Promise.all(ids.map(async id => ({ id, raffle: await readRaffleTuple(id, at) })));
    const selected = tuples.filter(
      item => (seller === undefined || sameAddress(item.raffle.seller, seller)) && (!draftOnly || item.raffle.phase === 0)
    );
    const items =
      selected.length === 0
        ? []
        : await readPageGlobals(at).then(globals => Promise.all(selected.map(item => assembleRaffle(item.id, at, item.raffle, globals))));
    await checkedBlock(at);
    return { items, nextCursor: end < nextId ? end : null, block: at };
  }
  async function listRaffles(input: { cursor?: bigint; limit?: number; block?: BlockRef; seller?: Address } = {}) {
    return paginateRaffles(input);
  }
  /** A `snapshot` of raffle `id` already read at `block` is used instead of reading the raffle again. */
  async function readAccount({
    id,
    account,
    block,
    snapshot: known
  }: {
    id: bigint;
    account: Address;
    block?: BlockRef;
    snapshot?: RaffleSnapshot;
  }): Promise<AccountRaffleState> {
    const snapshot = known?.id === id && known.block.hash === block?.hash ? known : await readRaffle({ id, block });
    const at = snapshot.block.number;
    const base = { address: manifest.address, abi: raffleAbi, blockNumber: at };
    // Only a draft's NFT steps use the NFT's owner and approval, so a raffle past its draft does not read them.
    const draft = snapshot.raffle.phase === 0;
    const [principal, fee, usdcBalance, usdcAllowance, nftOwner, approved, operatorApproved] = await Promise.all([
      client.readContract({ ...base, functionName: "principalOf", args: [id, account] }),
      client.readContract({ ...base, functionName: "feeOf", args: [id, account] }),
      client.readContract({ address: manifest.usdc, abi: erc20Abi, functionName: "balanceOf", args: [account], blockNumber: at }),
      client.readContract({
        address: manifest.usdc,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account, manifest.address],
        blockNumber: at
      }),
      draft
        ? client
            .readContract({
              address: snapshot.raffle.nft,
              abi: erc721Abi,
              functionName: "ownerOf",
              args: [snapshot.raffle.tokenId],
              blockNumber: at
            })
            .catch(collectionDefault(null))
        : null,
      draft
        ? client
            .readContract({
              address: snapshot.raffle.nft,
              abi: erc721Abi,
              functionName: "getApproved",
              args: [snapshot.raffle.tokenId],
              blockNumber: at
            })
            .catch(collectionDefault(zeroAddress))
        : zeroAddress,
      draft
        ? client
            .readContract({
              address: snapshot.raffle.nft,
              abi: erc721Abi,
              functionName: "isApprovedForAll",
              args: [account, manifest.address],
              blockNumber: at
            })
            .catch(collectionDefault(false))
        : false
    ]);
    // A passed snapshot's block was checked when the snapshot was read; this check rejects it if it was replaced since.
    if (snapshot === known) await checkedBlock(snapshot.block);
    return {
      account,
      snapshot,
      principal,
      fee,
      usdcBalance,
      usdcAllowance,
      nftOwner,
      nftApproved: sameAddress(approved, manifest.address) || operatorApproved
    };
  }
  async function listLots({ id, cursor = 0n, limit = 50, block }: { id: bigint; cursor?: bigint; limit?: number; block?: BlockRef }) {
    if (cursor < 0n) throw new Error("Invalid cursor.");
    boundedNumber(limit, 1, 100);
    const snapshot = await readRaffle({ id, block });
    if (cursor > snapshot.lotCount) throw new Error("Entry cursor is outside this block snapshot.");
    const end = cursor + BigInt(limit) < snapshot.lotCount ? cursor + BigInt(limit) : snapshot.lotCount;
    const indexes: bigint[] = [];
    for (let i = cursor; i < end; i++) indexes.push(i);
    const items = await Promise.all(
      indexes.map(index =>
        client.readContract({
          address: manifest.address,
          abi: raffleAbi,
          functionName: "lotAt",
          args: [id, index],
          blockNumber: snapshot.block.number
        })
      )
    );
    return { items, nextCursor: end < snapshot.lotCount ? end : null, block: snapshot.block };
  }
  /** One 2,000-block page of the account's events, newest first, ending at `toBlock` (the checked block by default). `nextCursor` ends the next older page. */
  async function history({ account, toBlock, block }: { account: Address; toBlock?: bigint; block?: BlockRef }) {
    const at = await checkedBlock(block);
    toBlock ??= at.number;
    if (toBlock < manifest.deploymentBlock || toBlock > at.number) throw new Error("Invalid history block range.");
    const fromBlock = toBlock - 1_999n > manifest.deploymentBlock ? toBlock - 1_999n : manifest.deploymentBlock;
    // Filtered by the account, so other accounts' events cannot reach the 5,000-event limit.
    const logs = (
      await client.request({
        method: "eth_getLogs",
        params: [
          {
            address: manifest.address,
            fromBlock: numberToHex(fromBlock),
            toBlock: numberToHex(toBlock),
            topics: [HOLDER_TOPICS, null, pad(account.toLowerCase() as Address)]
          }
        ]
      })
    ).map(log => formatLog(log));
    if (logs.length > 5_000) throw new Error("Too many events in this block range. Use a smaller range.");
    const items: HistoryItem[] = [];
    for (const log of logs) {
      if (log.removed || log.blockNumber === null || log.transactionHash === null || log.logIndex === null) continue;
      try {
        const event = decodeEventLog({ abi: raffleAbi, data: log.data, topics: log.topics, strict: true });
        let holder: Address;
        let principal = 0n;
        let fee = 0n;
        let quantity = 0;
        let bonusEntries = 0;
        switch (event.eventName) {
          case "PackPurchased":
            holder = event.args.buyer;
            principal = event.args.principal;
            fee = event.args.fee;
            quantity = event.args.qty;
            bonusEntries = event.args.bonusEntries;
            break;
          case "PrizeClaimed":
            holder = event.args.winner;
            break;
          case "PrizeReclaimed":
            holder = event.args.seller;
            break;
          case "ProceedsClaimed":
            holder = event.args.seller;
            principal = event.args.principal;
            break;
          case "FeeClaimed":
            holder = event.args.treasury;
            fee = event.args.fee;
            break;
          case "Refunded":
            holder = event.args.buyer;
            principal = event.args.amount;
            break;
          default:
            continue;
        }
        if (sameAddress(holder, account))
          items.push({
            raffleId: event.args.id,
            event: event.eventName,
            account: holder,
            principal,
            fee,
            quantity,
            bonusEntries,
            transactionHash: log.transactionHash,
            logIndex: log.logIndex,
            blockNumber: log.blockNumber
          });
      } catch {
        throw new Error("Contract event data could not be decoded.");
      }
    }
    // The pinned block may have been replaced while the logs were read.
    await checkedBlock(at);
    return { items: items.reverse(), nextCursor: fromBlock > manifest.deploymentBlock ? fromBlock - 1n : null, block: at };
  }
  /**
   * Block time of raffle `id`'s Revealed event at or before `block`. The contract records no reveal time or draw block, so this
   * searches back from `block` in 2,000-block windows, no further than the deployment block or 10 windows. Finding no event is an error.
   */
  async function readRevealTime({ id, block }: { id: bigint; block: BlockRef }): Promise<bigint> {
    positiveId(id);
    const at = await checkedBlock(block);
    for (let toBlock = at.number, queries = 0; queries < REVEAL_LOG_WINDOWS && toBlock >= manifest.deploymentBlock; queries++) {
      const fromBlock =
        toBlock - REVEAL_LOG_WINDOW + 1n > manifest.deploymentBlock ? toBlock - REVEAL_LOG_WINDOW + 1n : manifest.deploymentBlock;
      const logs = await client.getLogs({ address: manifest.address, event: REVEALED, args: { id }, fromBlock, toBlock, strict: true });
      const log = logs.at(-1);
      if (log) {
        if (log.removed) throw new Error("The draw confirmation record is invalid.");
        const revealed = await client.getBlock({ blockHash: log.blockHash });
        if (revealed.number !== log.blockNumber || revealed.timestamp > at.timestamp)
          throw new Error("The draw confirmation record is invalid.");
        await checkedBlock(at);
        return revealed.timestamp;
      }
      toBlock = fromBlock - 1n;
    }
    throw new Error("The draw confirmation was not found.");
  }
  /** The VRF subscription's native balance against what Chainlink needs before it answers a draw under `policy`. */
  async function drawFunding({ policy, block }: { policy: RafflePolicy; block?: BlockRef }) {
    const at = await checkedBlock(block);
    return readDrawFunding(client, policy, manifest.address, at.number);
  }
  async function openingPolicy({ block }: { block?: BlockRef } = {}) {
    const at = await checkedBlock(block);
    const base = { address: manifest.address, abi: raffleAbi, blockNumber: at.number };
    const [
      coordinator,
      treasury,
      termsHash,
      keyHash,
      subscriptionId,
      callbackGasLimit,
      requestConfirmations,
      nativePayment,
      buyerFeeBps,
      sellerFeeBps,
      minBuyerFeeUsdc,
      hash
    ] = await Promise.all([
      client.readContract({ ...base, functionName: "vrfCoordinator" }),
      client.readContract({ ...base, functionName: "treasury" }),
      client.readContract({ ...base, functionName: "termsHash" }),
      client.readContract({ ...base, functionName: "keyHash" }),
      client.readContract({ ...base, functionName: "subscriptionId" }),
      client.readContract({ ...base, functionName: "callbackGasLimit" }),
      client.readContract({ ...base, functionName: "requestConfirmations" }),
      client.readContract({ ...base, functionName: "nativePayment" }),
      client.readContract({ ...base, functionName: "BUYER_FEE_BPS" }),
      client.readContract({ ...base, functionName: "SELLER_FEE_BPS" }),
      client.readContract({ ...base, functionName: "MIN_BUYER_FEE_USDC" }),
      client.readContract({ ...base, functionName: "openingPolicyHash" })
    ]);
    await checkedBlock(at);
    return {
      policy: {
        coordinator,
        treasury,
        termsHash,
        keyHash,
        subscriptionId,
        callbackGasLimit,
        requestConfirmations,
        nativePayment,
        buyerFeeBps,
        sellerFeeBps,
        minBuyerFeeUsdc
      },
      hash,
      block: at
    };
  }
  async function listOwnerQueue(input: { cursor?: bigint; limit?: number; block?: BlockRef } = {}) {
    return paginateRaffles({ ...input, limit: input.limit ?? CATALOG_PAGE_LIMIT, draftOnly: true });
  }
  async function readAdmission({ id, block }: { id: bigint; block?: BlockRef }): Promise<AdmissionReview> {
    const snapshot = await readRaffle({ id, block });
    const at = snapshot.block;
    const [opening, ownerGeneration, openingPolicyGeneration, code, custodyOwner] = await Promise.all([
      snapshot.raffle.phase === 0 ? openingPolicy({ block: at }) : Promise.resolve(null),
      client.readContract({ ...baseAt(at), functionName: "ownerGeneration" }),
      client.readContract({ ...baseAt(at), functionName: "openingPolicyGeneration" }),
      client.getCode({ address: snapshot.raffle.nft, blockNumber: at.number }).catch(() => undefined),
      client
        .readContract({
          address: snapshot.raffle.nft,
          abi: erc721Abi,
          functionName: "ownerOf",
          args: [snapshot.raffle.tokenId],
          blockNumber: at.number
        })
        .catch(() => null)
    ]);
    await checkedBlock(at);
    return {
      snapshot,
      policy: opening?.policy ?? snapshot.policy,
      policyHash: opening?.hash ?? null,
      ownerGeneration,
      openingPolicyGeneration,
      nftCodeHash: code && code !== "0x" ? keccak256(code) : null,
      custody:
        custodyOwner === null
          ? { kind: "unknown" }
          : { kind: sameAddress(custodyOwner, manifest.address) ? "held" : "not-held", owner: custodyOwner }
    };
  }
  /** The trust checks at block `at`, which the caller checks before and after them. */
  async function requireActionTrust(input: ActionTrustInput, at: BlockRef): Promise<void> {
    const base = baseAt(at);
    const [owner, pendingOwner] = await Promise.all([
      client.readContract({ ...base, functionName: "owner" }),
      client.readContract({ ...base, functionName: "pendingOwner" })
    ]);
    if (!sameAddress(owner, manifest.expectedOwner))
      throw new Error("New approvals, openings or purchases are unavailable: the contract owner differs from the reviewed owner.");
    if (!sameAddress(pendingOwner, zeroAddress))
      throw new Error("New approvals, openings or purchases are unavailable: the reviewed deployment has a pending ownership transfer.");
    if (input.kind === "opening") {
      const [pendingCoordinator, opening] = await Promise.all([
        client.readContract({ ...base, functionName: "pendingCoordinator" }),
        openingPolicy({ block: at })
      ]);
      if (!sameAddress(pendingCoordinator, zeroAddress))
        throw new Error("New approvals and openings are unavailable while a coordinator change is pending.");
      requireExpectedPolicy(opening.policy, manifest.expectedPolicy);
    } else {
      const [policy, admission] = await Promise.all([
        client.readContract({ ...base, functionName: "getRafflePolicy", args: [input.id] }),
        client.readContract({ ...base, functionName: "getRaffleAdmission", args: [input.id] })
      ]);
      if (!admission.approvedAtOpening || !sameAddress(admission.approvedBy, manifest.expectedOwner))
        throw new Error("Membership purchases are unavailable: this raffle was not opened with approval from the reviewed owner.");
      requireExpectedPolicy(policy, manifest.expectedPolicy);
    }
  }
  async function assertActionTrust(input: ActionTrustInput): Promise<void> {
    positiveId(input.id);
    const at = await checkedBlock(input.block);
    await requireActionTrust(input, at);
    await checkedBlock(at);
  }
  async function quoteMembership({
    id,
    packId,
    quantity,
    slippageBps = 100
  }: {
    id: bigint;
    packId: number;
    quantity: number;
    slippageBps?: number;
  }): Promise<MembershipQuote> {
    const snapshot = await readRaffle({ id });
    boundedNumber(packId, 0, snapshot.packs.length - 1);
    boundedNumber(quantity, 1, 20);
    boundedNumber(slippageBps, 0, 1000);
    if (snapshot.raffle.phase !== 1 || snapshot.paused || snapshot.block.timestamp >= snapshot.raffle.salesEnd)
      throw new Error("Membership sales are not open.");
    requirePublishedTerms(snapshot.policy.termsHash);
    // readRaffle has just checked this block, and the check after the ETH quote rejects it if it was replaced since.
    await requireActionTrust({ kind: "membership", id }, snapshot.block);
    const pack = snapshot.packs[packId];
    if (!pack.active || pack.maxSupply - pack.sold < quantity) throw new Error("This membership quantity is unavailable.");
    const principal = pack.priceUsdc * BigInt(quantity),
      fee = buyerFee(principal, snapshot.policy.buyerFeeBps, snapshot.policy.minBuyerFeeUsdc),
      totalUsdc = principal + fee;
    const basic = { principal, fee, totalUsdc, bonusEntries: BigInt(pack.bonusEntries) * BigInt(quantity), block: snapshot.block };
    let eth: MembershipQuote["eth"] = { kind: "unavailable", reason: "ETH payment is disabled for this deployment." };
    if (snapshot.ethEnabled) {
      try {
        const requiredEth = await client.readContract({
          address: manifest.address,
          abi: raffleAbi,
          functionName: "quoteEthForUsdc",
          args: [totalUsdc],
          blockNumber: snapshot.block.number
        });
        eth = {
          kind: "available",
          requiredEth,
          maxEth: (requiredEth * BigInt(10_000 + slippageBps) + 9_999n) / 10_000n,
          slippageBps,
          deadline: snapshot.block.timestamp + 300n
        };
      } catch {
        eth = { kind: "unavailable", reason: "A valid ETH price quote is currently unavailable." };
      }
    }
    await checkedBlock(snapshot.block);
    return { ...basic, eth };
  }
  return {
    attest,
    checkedBlock,
    assertActionTrust,
    readOwner,
    readNftOwner,
    readAdmission,
    listOwnerQueue,
    readRaffle,
    readArtwork,
    listRaffles,
    readAccount,
    listLots,
    history,
    readRevealTime,
    drawFunding,
    openingPolicy,
    quoteMembership
  };
}
