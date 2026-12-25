import { keccak256, toHex, type PrivateKeyAccount } from "viem";
import type { ListingTerms } from "@/lib/raffle/listing";
import { UNLIMITED } from "@/lib/raffle/raffle";
import { suggestTerms } from "@/lib/raffle/suggest";
import type { RaffleChain } from "../raffle/chain";

const USDC = 1_000_000n;
const TERMS = keccak256(toHex("terms"));

/** A raffle in every state that a page can show, for the pictures and for ./dev. */
export async function everyKind(chain: RaffleChain, runDraws: () => Promise<unknown>) {
  const { seller, alice, bob, carol, runner } = chain.people;
  const now = await chain.now();
  let token = 0n;
  const list = async (changes: Partial<ListingTerms> = {}, who: PrivateKeyAccount = seller) => {
    await chain.mintArt(who);
    token++;
    return chain.listOwned(who, chain.art, token, {
      ...suggestTerms(1000n * USDC, 500),
      endsAt: now + 3 * 86_400,
      feeBps: 500,
      ...changes
    });
  };
  const buy = async (id: bigint, who: PrivateKeyAccount, packageId = 0n, quantity = 1) => {
    const cost = (await chain.read(id)).packages[Number(packageId)].price * BigInt(quantity);
    await chain.mintUsdc(who.address, cost);
    await chain.approve(who, cost);
    await chain.call(who, "buy", [id, packageId, quantity, TERMS]);
  };
  const five = [
    { price: 5n * USDC, entries: 1, supply: 60 },
    { price: 15n * USDC, entries: 4, supply: 20 },
    { price: 25n * USDC, entries: 7, supply: 12 },
    { price: 50n * USDC, entries: 15, supply: 6 },
    { price: 100n * USDC, entries: 32, supply: 2 }
  ];

  const won = await list({ minEntrants: 2, endsAt: now + 1000 });
  const off = await list({ minEntrants: 20, endsAt: now + 1000 });
  for (const id of [won, off]) {
    await buy(id, alice, 0n, 3);
    await buy(id, bob, 1n, 1);
  }
  await chain.warp(1100);
  await runDraws();
  await chain.answer(4n);
  await new Promise(done => setTimeout(done, 100));
  await chain.call(runner, "settle", [won]);
  await chain.call(runner, "refund", [off, [alice.address, bob.address]]);
  const plenty = await list({ packages: five, minEntrants: 12, endsAt: null });
  for (const who of [alice, bob, carol]) await buy(plenty, who, 0n, 2);
  const few = await list();
  await buy(few, alice, 0n, 2);
  await buy(few, bob, 2n, 1);
  const met = await list({ minEntrants: 2, packages: five.slice(0, 1) });
  await buy(met, alice);
  await buy(met, bob);
  const drawing = await list({ minEntrants: 2, endsAt: now + 3000 });
  for (const who of [alice, bob, carol]) await buy(drawing, who, 0n, 2);
  await chain.warp(2000);
  await runDraws();
  const endless = await list({ minEntrants: 12, endsAt: null, packages: five.map(offer => ({ ...offer, supply: UNLIMITED })) });
  for (const who of [alice, bob, carol]) await buy(endless, who, 0n, 2);
  const mixed = await list({
    minEntrants: 12,
    packages: five.map((offer, tier) => (tier < 2 ? { ...offer, supply: UNLIMITED } : offer))
  });
  for (const who of [alice, bob]) await buy(mixed, who, 4n);
  await chain.mintArt(seller);
  await chain.mintArt(seller);
  await chain.mintUsdc(carol.address, 500n * USDC);
  return { won, off, plenty, few, met, drawing, endless, mixed };
}
