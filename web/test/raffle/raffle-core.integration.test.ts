import { BaseError, ContractFunctionRevertedError, keccak256, toHex } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { raffleAbi } from "@/lib/raffle/contract";
import { listingProblem, type ListingTerms } from "@/lib/raffle/listing";
import { paymentTypedData, type Order } from "@/lib/raffle/order";
import { mostYouCanBuy, nextStep, RECOVERY_DELAY, sales, sellerShare } from "@/lib/raffle/raffle";
import { raffleChain, type RaffleChain } from "./chain";

const run = process.env.RUN_CHAIN_INTEGRATION === "1" ? describe : describe.skip;
const USDC = 1_000_000n;
const TERMS = keccak256(toHex("terms"));

const twoPackages = [
  { price: 10n * USDC, entries: 1, supply: 100 },
  { price: 45n * USDC, entries: 5, supply: 20 }
];

/** The contract's own reason for refusing a call. */
function refusal(error: unknown): string | undefined {
  const revert = error instanceof BaseError ? error.walk(cause => cause instanceof ContractFunctionRevertedError) : null;
  return revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : undefined;
}

run("the site's raffle code against the real contract", () => {
  let chain: RaffleChain;
  beforeAll(async () => {
    chain = await raffleChain();
  }, 60_000);
  afterAll(() => chain?.close());

  const terms = async (changes: Partial<ListingTerms> = {}): Promise<ListingTerms> => ({
    endsAt: (await chain.now()) + 3600,
    minEntrants: 2,
    feeBps: 500,
    packages: twoPackages,
    ...changes
  });

  it("runs a raffle from one-transaction listing to payout", async () => {
    const { seller, alice, bob, runner } = chain.people;
    const id = await chain.list(1n, await terms());
    const listed = await chain.read(id);
    expect(listed).toMatchObject({
      phase: "open",
      seller: seller.address,
      nft: chain.nft,
      tokenId: 1n,
      nftHeld: true,
      minEntrants: 2,
      entrants: 0,
      openEnded: false,
      feeBps: 500,
      winner: null,
      randomWord: null
    });
    expect(listed.packages).toEqual([
      { id: 0, tier: "Entry", price: 10n * USDC, entries: 1, supply: 100, sold: 0 },
      { id: 1, tier: "Bronze", price: 45n * USDC, entries: 5, supply: 20, sold: 0 }
    ]);
    expect(nextStep(listed, await chain.now())).toBe("sell");

    // Alice pays the usual way: approve, then buy.
    await chain.mintUsdc(alice.address, 30n * USDC);
    await chain.approve(alice, 30n * USDC);
    await chain.call(alice, "buy", [id, 0n, 3, TERMS]);

    // Bob signs once. Someone else sends it, so Bob needs no ETH.
    await chain.mintUsdc(bob.address, 45n * USDC);
    const order: Order = {
      buyer: bob.address,
      id,
      packageId: 1n,
      quantity: 1,
      terms: TERMS,
      validBefore: BigInt((await chain.now()) + 600),
      salt: keccak256(toHex("salt"))
    };
    const nonce = await chain.client.getTransactionCount({ address: bob.address });
    const signature = await bob.signTypedData(paymentTypedData(chain.deployment, order, 45n * USDC));
    await chain.call(runner, "buyFor", [order, signature]);
    expect(await chain.client.getTransactionCount({ address: bob.address })).toBe(nonce);
    expect(await chain.balance(bob.address)).toBe(0n);

    const sold = await chain.read(id);
    expect(sold).toMatchObject({ entrants: 2, totalEntries: 8n, balance: 75n * USDC, packagesLeft: 116 });
    expect(sales(sold)).toBe(75n * USDC);

    await chain.warp(3600);
    expect(nextStep(await chain.read(id), await chain.now())).toBe("draw");
    // Send the fee for a generous gas price. The change comes back.
    await chain.call(runner, "draw", [id], await chain.drawFee(10n ** 11n));
    expect(nextStep(await chain.read(id), await chain.now())).toBe("chainlink");
    await chain.answer(4n);
    const drawn = await chain.read(id);
    expect(drawn).toMatchObject({ phase: "drawn", winner: bob.address, randomWord: 4n });
    expect(nextStep(drawn, await chain.now())).toBe("settle");

    await chain.call(runner, "settle", [id]);
    const settled = await chain.read(id);
    expect(settled).toMatchObject({ phase: "settled", winner: bob.address, balance: 0n, nftHeld: false });
    expect(nextStep(settled, await chain.now())).toBe("done");
    expect(await chain.ownerOf(1n)).toBe(bob.address);
    expect(await chain.balance(seller.address)).toBe(sellerShare(75n * USDC, 500));
    expect(await chain.balance(chain.treasury.address)).toBe(75n * USDC - sellerShare(75n * USDC, 500));
    expect(sales(settled)).toBe(75n * USDC);
  });

  it("refunds everyone when the minimum is not met", async () => {
    const { seller, alice, carol, runner } = chain.people;
    const id = await chain.list(2n, await terms({ minEntrants: 3 }));
    for (const buyer of [alice, carol]) {
      await chain.mintUsdc(buyer.address, 10n * USDC);
      await chain.approve(buyer, 10n * USDC);
      await chain.call(buyer, "buy", [id, 0n, 1, TERMS]);
    }
    const before = [await chain.balance(alice.address), await chain.balance(carol.address)];
    await chain.warp(3600);
    expect(nextStep(await chain.read(id), await chain.now())).toBe("cancel");
    await chain.call(runner, "cancel", [id]);
    const cancelled = await chain.read(id);
    expect(cancelled).toMatchObject({ phase: "cancelled", balance: 20n * USDC, nftHeld: false });
    expect(nextStep(cancelled, await chain.now())).toBe("refund");
    expect(await chain.ownerOf(2n)).toBe(seller.address);

    const purchases = await chain.client.readContract({
      address: chain.deployment.raffle,
      abi: raffleAbi,
      functionName: "getPurchases",
      args: [id, 0n, 100n]
    });
    await chain.call(runner, "refund", [id, [...new Set(purchases.map(purchase => purchase.buyer))]]);
    expect(nextStep(await chain.read(id), await chain.now())).toBe("done");
    expect(await chain.balance(alice.address)).toBe(before[0] + 10n * USDC);
    expect(await chain.balance(carol.address)).toBe(before[1] + 10n * USDC);
  });

  it("calls a raffle off when Chainlink does not answer in three days", async () => {
    const { alice, bob, runner } = chain.people;
    const id = await chain.list(3n, await terms({ endsAt: null, packages: [{ price: USDC, entries: 1, supply: 2 }] }));
    for (const buyer of [alice, bob]) {
      await chain.mintUsdc(buyer.address, USDC);
      await chain.approve(buyer, USDC);
      await chain.call(buyer, "buy", [id, 0n, 1, TERMS]);
    }
    // Selling out ends it at once, although it has no end date.
    expect(nextStep(await chain.read(id), await chain.now())).toBe("draw");
    await chain.call(runner, "draw", [id], await chain.drawFee(10n ** 11n));
    const { since } = await chain.read(id);
    await chain.warp(since + RECOVERY_DELAY - (await chain.now()) - 2);
    expect(nextStep(await chain.read(id), await chain.now())).toBe("chainlink");
    await chain.warp(2);
    expect(nextStep(await chain.read(id), await chain.now())).toBe("cancel");
    await chain.call(runner, "cancel", [id]);
  });

  it("knows exactly how many packages a wallet can still buy", async () => {
    const { alice, bob } = chain.people;
    const packages = [
      { price: USDC, entries: 1, supply: 4 },
      { price: 2n * USDC, entries: 3, supply: 5 }
    ];
    const id = await chain.list(4n, await terms({ minEntrants: 4, packages }));
    await chain.mintUsdc(alice.address, 100n * USDC);
    await chain.approve(alice, 100n * USDC);
    await chain.mintUsdc(bob.address, 100n * USDC);
    await chain.approve(bob, 100n * USDC);
    const attempt = (buyer: typeof alice, packageId: number, quantity: number) =>
      chain.client
        .simulateContract({
          account: buyer,
          address: chain.deployment.raffle,
          abi: raffleAbi,
          functionName: "buy",
          args: [id, BigInt(packageId), quantity, TERMS]
        })
        .then(
          () => "accepted",
          error => refusal(error)
        );
    const check = async (buyer: typeof alice, entered: boolean) => {
      const raffle = await chain.read(id);
      for (const { id: packageId } of raffle.packages) {
        const most = mostYouCanBuy(raffle, packageId, entered);
        if (most > 0) expect(await attempt(buyer, packageId, most)).toBe("accepted");
        expect(["NotEnoughLeft", "ReservedForNewEntrants"]).toContain(await attempt(buyer, packageId, most + 1));
      }
    };
    await check(alice, false);
    await chain.call(alice, "buy", [id, 0n, 1, TERMS]);
    // The last three of the cheapest package are for the three entrants still needed, so Alice can buy no more of it.
    expect(mostYouCanBuy(await chain.read(id), 0, true)).toBe(0);
    expect(mostYouCanBuy(await chain.read(id), 0, false)).toBe(1);
    expect(mostYouCanBuy(await chain.read(id), 1, true)).toBe(5);
    await check(alice, true);
    await check(bob, false);
    await chain.call(alice, "buy", [id, 1n, 4, TERMS]);
    await check(alice, true);
    await check(bob, false);
  });

  it("refuses the same listings as the contract", async () => {
    const now = await chain.now();
    const good = await terms();
    const cases: ListingTerms[] = [
      good,
      { ...good, endsAt: null },
      { ...good, endsAt: now - 1 },
      { ...good, endsAt: now + 181 * 86_400 },
      { ...good, minEntrants: 0 },
      { ...good, minEntrants: 101 },
      { ...good, minEntrants: 100 },
      { ...good, packages: [twoPackages[1], twoPackages[0]] },
      { ...good, packages: [] },
      { ...good, packages: Array.from({ length: 6 }, () => twoPackages[0]) },
      { ...good, packages: [{ price: 0n, entries: 1, supply: 5 }] },
      { ...good, packages: [{ price: USDC, entries: 0, supply: 5 }] },
      { ...good, packages: [{ price: USDC, entries: 1, supply: 0 }] },
      { ...good, packages: [{ price: USDC, entries: 2 ** 24 - 1, supply: 2 ** 32 - 1 }] }
    ];
    let tokenId = 100n;
    for (const listing of cases) {
      const problem = listingProblem(listing, now);
      const accepted = await chain.list(tokenId++, listing).then(
        () => true,
        () => false
      );
      expect({ listing, accepted }).toEqual({ listing, accepted: problem === null });
    }
  });
});
