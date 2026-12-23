import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAbi, type Address } from "viem";
import { raffleChain, type RaffleChain } from "../raffle/chain";
import { runChain, serveFrom } from "./setup";

// A network with real money, where OpenSea decides. The chain behind it is still a local one.
vi.mock("@/lib/raffle/deployments", async original => {
  const real = await original<typeof import("@/lib/raffle/deployments")>();
  return { ...real, network: { ...real.network, test: false, collections: [] } };
});

const mint = parseAbi(["function mint(address to, uint256 tokenId)"]);

describe.runIf(runChain)("the trusted-source check, where OpenSea decides", () => {
  let chain: RaffleChain;
  let source: typeof import("@/lib/server/trusted-source");
  let plain: Address;
  let runBySeller: Address;
  let expiring: Address;
  let shy: Address;
  let openSea: (path: string) => Response | Promise<Response>;
  const asked: { path: string; key: string | null }[] = [];

  // The shapes of OpenSea's documented answers, with the fields the check reads and some it does not.
  const nft = (contract: Address, changes: object = {}) => ({
    identifier: "1",
    collection: "plain-things",
    contract: contract.toLowerCase(),
    token_standard: "erc721",
    name: "Plain #1",
    description: null,
    image_url: "https://i2c.seadn.io/plain/1.png",
    display_image_url: "https://i2c.seadn.io/plain/1-display.png",
    opensea_url: `https://opensea.io/item/ethereum/${contract}/1`,
    is_disabled: false,
    is_nsfw: false,
    is_suspicious: false,
    subscription: null,
    ...changes
  });
  const collection = (contract: Address, changes: object = {}) => ({
    collection: "plain-things",
    name: "Plain Things",
    safelist_status: "verified",
    is_disabled: false,
    is_nsfw: false,
    opensea_url: "https://opensea.io/collection/plain-things",
    contracts: [{ address: contract.toLowerCase(), chain: "ethereum" }],
    ...changes
  });
  const answers =
    (nftChanges: object = {}, collectionChanges: object = {}, contract = plain) =>
    (path: string) =>
      path.startsWith("/collections/")
        ? Response.json(collection(contract, collectionChanges))
        : Response.json({ nft: nft(contract, nftChanges) });

  beforeAll(async () => {
    chain = await raffleChain();
    serveFrom(chain);
    vi.stubEnv("OPENSEA_API_KEY", "test opensea key");
    vi.spyOn(console, "log").mockImplementation(() => {});
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (!url.startsWith("https://api.opensea.io/api/v2")) return real(input, init);
      const path = url.slice("https://api.opensea.io/api/v2".length);
      asked.push({ path, key: new Headers(init?.headers).get("x-api-key") });
      return openSea(path);
    });
    const { seller, alice } = chain.people;
    [plain, runBySeller, expiring, shy] = [
      await chain.deploy("Fixture.sol", "TestNft"),
      await chain.deploy("Collections.sol", "RunBySomeoneNft"),
      await chain.deploy("Collections.sol", "ExpiringNft"),
      await chain.deploy("Collections.sol", "ShyNft")
    ];
    for (const address of [plain, runBySeller, expiring, shy])
      await chain.mined(await chain.wallet(alice).writeContract({ address, abi: mint, functionName: "mint", args: [seller.address, 1n] }));
  }, 60_000);
  afterAll(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    chain?.close();
  });
  beforeEach(async () => {
    // What one test learned about a collection must not decide another.
    vi.resetModules();
    source = await import("@/lib/server/trusted-source");
    asked.length = 0;
    openSea = answers();
  });
  afterEach(() => vi.useRealTimers());

  const check = (contract: Address = plain) =>
    source.checkNft({ seller: chain.people.seller.address, nft: contract, tokenId: 1n }).then(
      found => found,
      (error: Error) => error.message
    );

  it("vouches for an NFT of a collection OpenSea has verified, and links to it", async () => {
    expect(await check()).toEqual({
      contract: plain,
      tokenId: 1n,
      name: "Plain #1",
      image: "https://i2c.seadn.io/plain/1-display.png",
      collection: "Plain Things",
      verifiedBy: { source: "OpenSea", url: "https://opensea.io/collection/plain-things" }
    });
    expect(asked[0]).toEqual({ path: `/chain/ethereum/contract/${plain}/nfts/1`, key: "test opensea key" });
  });

  it("refuses everything OpenSea has not clearly verified", async () => {
    const unverified = "OpenSea hasn't verified this collection, so it can't be raffled.";
    const flagged = "OpenSea has flagged this NFT, so it can't be raffled.";
    const cases: [string, object, object][] = [
      [unverified, {}, { safelist_status: "approved" }],
      [unverified, {}, { safelist_status: "requested" }],
      [unverified, {}, { safelist_status: "not_requested" }],
      [unverified, {}, { safelist_status: "disabled_top_trending" }],
      [unverified, {}, { safelist_status: undefined }],
      [unverified, {}, { is_disabled: true }],
      [unverified, {}, { is_disabled: undefined }],
      [flagged, { is_disabled: true }, {}],
      [flagged, { is_disabled: undefined }, {}],
      [flagged, { is_suspicious: true }, {}],
      [flagged, { is_suspicious: undefined }, {}],
      ["This NFT expires, so it can't be raffled.", { subscription: { is_expired: false, is_renewable: true } }, {}],
      ["LABx raffles one-of-one NFTs (ERC-721). This isn't one.", { token_standard: "erc1155" }, {}],
      ["This NFT isn't from the contract OpenSea has verified, so it can't be raffled.", {}, { contracts: [] }],
      [
        "This NFT isn't from the contract OpenSea has verified, so it can't be raffled.",
        {},
        { contracts: [{ address: plain, chain: "base" }] }
      ],
      ["OpenSea doesn't know this NFT, so LABx can't verify it.", { contract: runBySeller }, {}],
      ["OpenSea doesn't know this NFT, so LABx can't verify it.", { identifier: "2" }, {}]
    ];
    for (const [reason, nftChanges, collectionChanges] of cases) {
      vi.resetModules();
      source = await import("@/lib/server/trusted-source");
      openSea = answers(nftChanges, collectionChanges);
      expect({ nftChanges, collectionChanges, reason: await check() }).toEqual({ nftChanges, collectionChanges, reason });
    }
    openSea = () => new Response("{}", { status: 404 });
    expect(await check()).toBe("OpenSea doesn't know this NFT, so LABx can't verify it.");
  });

  it("never takes a trusted source that is down for a yes", async () => {
    for (const broken of [
      () => new Response("busy", { status: 429 }),
      () => new Response("down", { status: 500 }),
      () => new Response("<html>", { status: 200 }),
      () => Promise.reject(new TypeError("no connection"))
    ]) {
      vi.resetModules();
      source = await import("@/lib/server/trusted-source");
      openSea = broken;
      await expect(source.checkNft({ seller: chain.people.seller.address, nft: plain, tokenId: 1n })).rejects.not.toHaveProperty("status");
      // Down only for the collection.
      openSea = path => (path.startsWith("/collections/") ? broken() : answers()(path));
      await expect(source.checkNft({ seller: chain.people.seller.address, nft: plain, tokenId: 1n })).rejects.not.toHaveProperty("status");
    }
    vi.stubEnv("OPENSEA_API_KEY", "");
    await expect(source.checkNft({ seller: chain.people.seller.address, nft: plain, tokenId: 1n })).rejects.not.toHaveProperty("status");
    vi.stubEnv("OPENSEA_API_KEY", "test opensea key");
  });

  it("refuses a seller who runs the collection, and NFTs that run out, without asking OpenSea", async () => {
    const { seller, alice } = chain.people;
    // Whoever deployed it runs it, so hand it to the seller.
    const [admin] = (await chain.rpc("eth_accounts")) as Address[];
    const give = parseAbi(["function transferOwnership(address next)"]);
    openSea = answers({}, {}, runBySeller);
    expect(await check(runBySeller)).toMatchObject({ name: "Plain #1" });
    const { encodeFunctionData } = await import("viem");
    const data = encodeFunctionData({ abi: give, functionName: "transferOwnership", args: [seller.address] });
    await chain.mined((await chain.rpc("eth_sendTransaction", [{ from: admin, to: runBySeller, data }])) as `0x${string}`);
    asked.length = 0;
    expect(await check(runBySeller)).toBe("You run this collection, so someone else has to vouch for it. Ask LABx.");
    expect(await check(expiring)).toBe("This NFT expires, so it can't be raffled.");
    expect(await check(shy)).toBe("This collection doesn't say whether its NFTs expire, so LABx can't verify it.");
    expect(asked).toEqual([]);
    expect(alice.address).not.toBe(seller.address);
  });

  it("shows only the NFTs in a wallet that can be raffled", async () => {
    const other = "0x00000000000000000000000000000000000000aa";
    openSea = path => {
      if (path.startsWith("/chain/ethereum/account/"))
        return Response.json({
          nfts: [
            nft(plain),
            nft(other, { collection: "copycats" }),
            nft(other, { collection: "broken" }),
            nft("0x57f1887a8BF19b14fC0dF6Fd9B2acc9Af147eA85", { identifier: "7" }),
            { nonsense: true }
          ]
        });
      if (path === "/collections/copycats") return Response.json(collection(other, { safelist_status: "not_requested" }));
      if (path === "/collections/broken") return new Response("down", { status: 500 });
      return answers()(path);
    };
    const found = await source.walletNfts(chain.people.seller.address);
    expect(found.map(({ contract, name }) => [contract, name])).toEqual([[plain, "Plain #1"]]);
  });

  it("never puts LABx's name to a collection that OpenSea vouched for", async () => {
    openSea = () => new Response("down", { status: 500 });
    const { describeNft } = await import("@/lib/server/nft");
    expect(await describeNft(plain, 1n)).toMatchObject({ name: "Test NFT #1", verifiedBy: { source: "OpenSea", url: null } });
  });
});
