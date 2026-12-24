import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { toHex, type Hex } from "viem";
import { raffleAbi } from "@/lib/raffle/contract";
import { orderHash, paymentTypedData, type Order } from "@/lib/raffle/order";
import { raffleChain, type RaffleChain } from "../raffle/chain";
import { runChain, serveFrom } from "./setup";

const USDC = 1_000_000n;
type Question = { method: string; params: unknown[] };

/** Public nodes are many machines behind one address. What a buyer is told about their money has to be right all the same. */
describe.runIf(runChain)("nodes that are a block apart", () => {
  let chain: RaffleChain;
  let id: bigint;
  let bought: { order: Order; signature: Hex };
  /** The last block that knows nothing of the purchase, and one from minutes earlier, when the buyer had no USDC. */
  let before: Hex;
  let long: Hex;
  let raffles: typeof import("@/lib/server/raffles");
  let sendPurchase: (typeof import("@/lib/server/purchase"))["sendPurchase"];

  beforeAll(async () => {
    chain = await raffleChain();
    serveFrom(chain);
    raffles = await import("@/lib/server/raffles");
    ({ sendPurchase } = await import("@/lib/server/purchase"));
    const { alice } = chain.people;
    id = await chain.list(1n, {
      endsAt: (await chain.now()) + 3600,
      minEntrants: 1,
      feeBps: 500,
      packages: [{ price: 10n * USDC, entries: 1, supply: 5 }]
    });
    await manyRaffles(200n);
    long = toHex(await chain.client.getBlockNumber());
    await chain.warp(5 * 60);
    await chain.mintUsdc(alice.address, 10n * USDC);
    const terms = (await import("@/lib/raffle/agreement")).RULES_HASH;
    const validBefore = BigInt((await chain.now()) + 900);
    const order: Order = { buyer: alice.address, id, packageId: 0n, quantity: 1, terms, validBefore, salt: toHex(1, { size: 32 }) };
    bought = { order, signature: await alice.signTypedData(paymentTypedData(chain.deployment, order, 10n * USDC)) };
    before = toHex(await chain.client.getBlockNumber());
    await chain.call(alice, "buyFor", [bought.order, bought.signature]);
  }, 60_000);
  afterEach(() => vi.unstubAllGlobals());
  afterAll(() => {
    vi.unstubAllEnvs();
    chain?.close();
  });

  /** Makes the contract count more raffles than were listed. The rest are empty, which is enough to read an account. */
  async function manyRaffles(count: bigint) {
    const address = chain.deployment.raffle;
    for (let slot = 0; slot < 50; slot++) {
      const before = await chain.client.getStorageAt({ address, slot: toHex(slot) });
      const write = (value: Hex) => chain.rpc("anvil_setStorageAt", [address, toHex(slot, { size: 32 }), value]);
      await write(toHex(count, { size: 32 }));
      if ((await chain.client.readContract({ address, abi: raffleAbi, functionName: "raffleCount" })) === count) return;
      await write(before!);
    }
    throw new Error("The number of raffles is not where it can be changed.");
  }

  /** Every other question goes to a node that has not seen the purchase yet. */
  function apart(first: number, behind = before) {
    const real = globalThis.fetch;
    let turn = first;
    const ask = (question: Question) =>
      question.method === "eth_call" && turn++ % 2 ? { ...question, params: [question.params[0], behind] } : question;
    vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const asked = JSON.parse(String(init?.body)) as Question | Question[];
      return real(input, { ...init, body: JSON.stringify(Array.isArray(asked) ? asked.map(ask) : ask(asked)) });
    });
  }

  it.each([0, 1])("never tells a buyer that nothing was charged when it was (%i)", async first => {
    apart(first);
    const answer = await sendPurchase(bought).then(
      ({ data }) => data,
      (error: Error) => error
    );
    // Either it knows, or it cannot say. A Refusal is what the page would show as "Nothing was charged".
    if (answer instanceof Error) expect(answer.constructor.name).not.toBe("Refusal");
    else expect(answer.hash).toBeNull();
  });

  it.each([0, 1])("judges a no by the time of the very block it comes from (%i)", async first => {
    apart(first, long);
    const answer = await sendPurchase(bought).then(
      ({ data }) => data.hash,
      (error: Error) => error.message
    );
    expect(answer).toBe(first ? "The node is behind." : null);
  });

  it("does not take a no from a node that is behind the buyer's signature", async () => {
    const { carol } = chain.people;
    // Carol has no USDC yet as far as this node knows, but she signed long after its latest block.
    const validBefore = BigInt((await chain.now()) + 900 + 300);
    const order: Order = { ...bought.order, buyer: carol.address, validBefore };
    const signature = await carol.signTypedData(paymentTypedData(chain.deployment, order, 10n * USDC));
    await expect(sendPurchase({ order, signature })).rejects.toThrow("The node is behind.");
  });

  it.each([0, 1])("tells of a payment and its entries from the same block (%i)", async first => {
    const { buyer } = bought.order;
    apart(first);
    const { data } = await raffles.getEntrant(id.toString(), buyer, orderHash(bought.order));
    expect(data.entries).toBe(data.used ? 1n : 0n);
  });

  it.each([0, 1])("never counts the same money twice, however many raffles there are (%i)", async first => {
    const { alice } = chain.people;
    apart(first);
    // An answer is remembered for a few seconds, so each test asks for the address written in another way.
    const { data } = await raffles.getAccount(first ? alice.address : (alice.address.toLowerCase() as Hex));
    const inRaffles = data.positions.reduce((sum, { position }) => sum + position.paid, 0n);
    expect(data.funds.usdc + inRaffles).toBe(10n * USDC);
  });

  it("finds the raffle that was listed and bought from a moment ago", async () => {
    const { bob } = chain.people;
    await chain.mintUsdc(bob.address, 10n * USDC);
    await chain.approve(bob, 10n * USDC);
    // The first question, how many raffles there are, goes to a node that does not know the last one yet.
    const unlisted = toHex(await chain.client.getBlockNumber());
    const fresh = await chain.list(2n, {
      endsAt: (await chain.now()) + 3600,
      minEntrants: 1,
      feeBps: 500,
      packages: [{ price: 10n * USDC, entries: 1, supply: 5 }]
    });
    await chain.call(bob, "buy", [fresh, 0n, 1, bought.order.terms]);
    const real = globalThis.fetch;
    let first = true;
    const ask = (question: Question) => {
      if (question.method !== "eth_call" || !first) return question;
      first = false;
      return { ...question, params: [question.params[0], unlisted] };
    };
    vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const asked = JSON.parse(String(init?.body)) as Question | Question[];
      return real(input, { ...init, body: JSON.stringify(Array.isArray(asked) ? asked.map(ask) : ask(asked)) });
    });
    const { data } = await raffles.getAccount(bob.address);
    expect(data).toMatchObject({ funds: { usdc: 0n }, positions: [{ id: fresh, position: { paid: 10n * USDC } }] });
  });
});
