import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { keccak256, toHex, type Hex, type PrivateKeyAccount } from "viem";
import type { Answer, Api } from "@/lib/raffle/api";
import { raffleAbi } from "@/lib/raffle/contract";
import { parse, stringify } from "@/lib/raffle/json";
import { listingTransaction, type ListingTerms } from "@/lib/raffle/listing";
import { orderHash, paymentTypedData, type Order } from "@/lib/raffle/order";
import { raffleChain, type RaffleChain } from "../raffle/chain";
import { testKey } from "../raffle/keys";
import { runChain, serveFrom } from "./setup";

const USDC = 1_000_000n;
const url = "http://localhost/api";
type RpcQuestion = { id: number; method: string; params: unknown[] };

describe.runIf(runChain)("the site's API, against the real contract", () => {
  let chain: RaffleChain;
  let rules: Hex;
  let routes: Record<
    "list" | "raffle" | "purchases" | "entrant" | "account" | "nfts" | "check" | "permit" | "purchase" | "transaction",
    (...args: never[]) => Promise<Response>
  >;
  let visitor = 0;

  beforeAll(async () => {
    chain = await raffleChain();
    serveFrom(chain);
    if (!process.env.SHOW_LOG) vi.spyOn(console, "log").mockImplementation(() => {});
    rules = (await import("@/lib/raffle/agreement")).RULES_HASH;
    routes = {
      list: (await import("@/app/api/raffles/route")).GET,
      raffle: (await import("@/app/api/raffles/[id]/route")).GET,
      purchases: (await import("@/app/api/raffles/[id]/purchases/route")).GET,
      entrant: (await import("@/app/api/raffles/[id]/entrants/[address]/route")).GET,
      account: (await import("@/app/api/accounts/[address]/route")).GET,
      nfts: (await import("@/app/api/accounts/[address]/nfts/route")).GET,
      check: (await import("@/app/api/raffles/check/route")).POST,
      permit: (await import("@/app/api/raffles/permit/route")).POST,
      purchase: (await import("@/app/api/raffles/purchase/route")).POST,
      transaction: (await import("@/app/api/transactions/[hash]/route")).GET
    };
  }, 60_000);
  afterAll(() => {
    vi.unstubAllEnvs();
    chain?.close();
  });
  // Each test is another visitor, and nothing read by one is still remembered in the next.
  beforeEach(() => {
    visitor++;
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + visitor * 3_600_000 });
  });

  const read = async <R extends keyof Api>(response: Response): Promise<Answer<Api[R]["data"]> & { status: number }> => ({
    ...parse<Answer<Api[R]["data"]>>(await response.text()),
    status: response.status
  });
  const get = <R extends keyof Api>(route: keyof typeof routes, params: Record<string, string> = {}, query = "") =>
    routes[route](
      ...([new Request(url + query, { headers: { "x-real-ip": `10.0.0.${visitor}` } }), { params: Promise.resolve(params) }] as never[])
    ).then(read<R>);
  const post = <R extends keyof Api>(route: keyof typeof routes, body: unknown, headers: Record<string, string> = {}) =>
    routes[route](
      ...([
        new Request(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-real-ip": `10.0.0.${visitor}`, ...headers },
          body: typeof body === "string" ? body : stringify(body)
        })
      ] as never[])
    ).then(read<R>);

  const terms = async (changes: Partial<ListingTerms> = {}): Promise<ListingTerms> => ({
    endsAt: (await chain.now()) + 3600,
    minEntrants: 2,
    feeBps: 500,
    packages: [
      { price: 10n * USDC, entries: 1, supply: 100 },
      { price: 45n * USDC, entries: 5, supply: 20 }
    ],
    ...changes
  });

  async function signed(buyer: PrivateKeyAccount, id: bigint, changes: Partial<Order> = {}, cost = 10n * USDC) {
    const order: Order = {
      buyer: buyer.address,
      id,
      packageId: 0n,
      quantity: 1,
      terms: rules,
      validBefore: BigInt((await chain.now()) + 900),
      salt: keccak256(toHex(Math.random().toString())),
      ...changes
    };
    return { order, signature: await buyer.signTypedData(paymentTypedData(chain.deployment, order, cost)) };
  }
  const settled = async (hash: Hex | null) => {
    if (hash) await chain.mined(hash);
  };

  it("serves the contract that is written into its source", async () => {
    const { network } = await import("@/lib/raffle/deployments");
    expect(network.deployment).toEqual(chain.deployment);
    expect(network.collections).toEqual([chain.nft, chain.art]);
  });

  describe("checking an NFT", () => {
    it("vouches for LABx's own collections and shows the token's own name and picture", async () => {
      const { seller } = chain.people;
      await chain.mintArt(seller);
      const checked = await post<"POST /api/raffles/check">("check", { seller: seller.address, nft: chain.art, tokenId: 1n });
      expect(checked).toMatchObject({
        ok: true,
        data: {
          nft: { contract: chain.art, tokenId: 1n, name: "LABx Test Art #1", collection: "LABx Test Art", verifiedBy: { source: "LABx" } }
        }
      });
      expect(checked.ok && checked.data.nft.image).toMatch(/^data:image\/svg\+xml;base64,/);
    });

    it("refuses anything it cannot vouch for, and says why", async () => {
      const { seller, alice } = chain.people;
      await chain.mintNft(alice.address, 50n);
      const stranger = await chain.deploy("Fixture.sol", "TestNft");
      const refused = async (nft: string, tokenId: bigint) => {
        const checked = await post("check", { seller: seller.address, nft, tokenId });
        return checked.ok ? "accepted" : checked.error;
      };
      expect(await refused(chain.nft, 50n)).toBe("The connected wallet doesn't own that NFT.");
      expect(await refused(chain.nft, 51n)).toBe("That NFT doesn't exist.");
      expect(await refused(alice.address, 1n)).toBe("There's no NFT collection at that address on Local chain.");
      expect(await refused(chain.deployment.usdc, 1n)).toBe("LABx raffles one-of-one NFTs (ERC-721). This isn't one.");
      await chain.mintNft(seller.address, 52n);
      expect(await refused(stranger, 1n)).toBe("That NFT doesn't exist.");
      const id = await chain.list(53n, await terms());
      expect(id).toBeGreaterThan(0n);
      expect(await refused(chain.nft, 53n)).toBe("That NFT is already in a raffle.");
    });

    it("gives the right answer about an NFT, whatever another visitor's contract does", async () => {
      const { seller } = chain.people;
      await chain.mintNft(seller.address, 54n);
      // Runs in circles until all the gas is gone, whatever it is asked.
      const circles = await chain.wallet(seller).sendTransaction({ data: "0x600480600b6000396000f35b600056" });
      const { contractAddress } = await chain.mined(circles);
      const about = (nft: string) => post("check", { seller: seller.address, nft, tokenId: 54n });
      const [spoiler, ...honest] = await Promise.all([about(contractAddress!), about(chain.nft), about(chain.nft)]);
      expect(spoiler.ok).toBe(false);
      expect(honest).toMatchObject([{ ok: true }, { ok: true }]);
    });

    it("does not vouch for a collection it does not know", async () => {
      const { seller } = chain.people;
      const stranger = await chain.deploy("Collections.sol", "MoodyNft");
      await chain.mined(
        await chain.wallet(seller).writeContract({
          address: stranger,
          abi: [
            {
              type: "function",
              name: "mint",
              stateMutability: "nonpayable",
              inputs: [{ type: "address" }, { type: "uint256" }],
              outputs: []
            }
          ],
          functionName: "mint",
          args: [seller.address, 1n]
        })
      );
      const checked = await post("check", { seller: seller.address, nft: stranger, tokenId: 1n });
      expect(checked).toMatchObject({ ok: false, error: "On this test site, only LABx's free test NFTs can be raffled." });
      const permit = await post("permit", { seller: seller.address, nft: stranger, tokenId: 1n, terms: await terms() });
      expect(permit).toMatchObject({ ok: false, error: "On this test site, only LABx's free test NFTs can be raffled." });
    });

    it("lists the NFTs in a wallet that can be raffled, newest first", async () => {
      const { carol } = chain.people;
      await chain.mintArt(carol);
      await chain.mintArt(carol);
      const found = await get<"GET /api/accounts/[address]/nfts">("nfts", { address: carol.address });
      expect(found.ok && found.data.nfts.map(({ name }) => name)).toEqual(["LABx Test Art #3", "LABx Test Art #2"]);
    });
  });

  describe("listing", () => {
    it("signs terms the seller can list in one transaction, and only those", async () => {
      const { seller, alice } = chain.people;
      await chain.mintNft(seller.address, 60n);
      const wanted = await terms({ endsAt: null });
      const answer = await post<"POST /api/raffles/permit">("permit", {
        seller: seller.address,
        nft: chain.nft,
        tokenId: 60n,
        terms: wanted
      });
      if (!answer.ok) throw new Error(answer.error);
      const { permit } = answer.data;
      expect(Number(permit.expiresAt) - answer.now).toBe(15 * 60);
      const list = async (who: PrivateKeyAccount, asked: ListingTerms) =>
        chain.wallet(who).sendTransaction(
          listingTransaction({
            raffle: chain.deployment.raffle,
            seller: seller.address,
            nft: chain.nft,
            tokenId: 60n,
            terms: asked,
            permit
          })
        );
      // Not with a better price, and not by anyone else.
      await expect(list(seller, { ...wanted, minEntrants: 1 })).rejects.toThrow();
      await expect(list(alice, wanted)).rejects.toThrow();
      await chain.mined(await list(seller, wanted));

      const all = await get<"GET /api/raffles">("list");
      if (!all.ok) throw new Error(all.error);
      const [newest] = all.data.raffles;
      expect(newest).toMatchObject({ raffle: { phase: "open", tokenId: 60n, openEnded: true }, nft: { name: "Test NFT #60" } });
      expect(all.data).toMatchObject({ feeBps: 500, paused: false });
      expect(all.now).toBe(await chain.now());
      const one = await get<"GET /api/raffles/[id]">("raffle", { id: newest.raffle.id.toString() });
      expect(one.ok && one.data).toEqual({ ...newest, paused: false });
    });

    it("signs nothing that breaks LABx's rules", async () => {
      const { seller } = chain.people;
      await chain.mintNft(seller.address, 61n);
      const refused = async (changes: Partial<ListingTerms>) => {
        const answer = await post("permit", { seller: seller.address, nft: chain.nft, tokenId: 61n, terms: await terms(changes) });
        return answer.ok ? "signed" : answer.error;
      };
      expect(await refused({ minEntrants: 101 })).toBe("Offer at least 101 Entry packages, one for each entrant you need.");
      expect(await refused({ packages: [{ price: 1n, entries: 1, supply: 10 }] })).toBe("Entry has to cost at least 1 USDC.");
      expect(await refused({ feeBps: 0 })).toBe("LABx's fee has changed. Reload the page to see the new one.");
      expect(await refused({ endsAt: 1 })).toBe("Choose an end date in the future.");
      expect(await refused({})).toBe("signed");
    });
  });

  describe("buying", () => {
    it("sends a signed purchase, once, however often it is asked", async () => {
      const { alice } = chain.people;
      const id = await chain.list(70n, await terms());
      await chain.mintUsdc(alice.address, 30n * USDC);
      const request = await signed(alice, id);
      const first = await post<"POST /api/raffles/purchase">("purchase", request);
      if (!first.ok) throw new Error(first.error);
      await settled(first.data.hash);
      expect(await chain.balance(alice.address)).toBe(20n * USDC);

      const again = await post<"POST /api/raffles/purchase">("purchase", request);
      expect(again).toMatchObject({ ok: true, data: { hash: null } });
      expect(await chain.balance(alice.address)).toBe(20n * USDC);
      const done = await get<"GET /api/transactions/[hash]">("transaction", { hash: first.data.hash! });
      expect(done).toMatchObject({ ok: true, data: { status: "success" } });

      const account = await get<"GET /api/accounts/[address]">("account", { address: alice.address });
      expect(account).toMatchObject({ ok: true, data: { funds: { usdc: 20n * USDC, owed: 0n } } });
      expect(account.ok && account.data.positions.find(entry => entry.id === id)?.position).toEqual({ paid: 10n * USDC, entries: 1n });
      const bought = await get<"GET /api/raffles/[id]/purchases">("purchases", { id: id.toString() });
      expect(bought.ok && bought.data.purchases).toEqual([{ buyer: alice.address, entriesEnd: 1n, packageId: 0, quantity: 1 }]);
    });

    it("shows buyers what they have bought when they look a second later", async () => {
      const { alice } = chain.people;
      const id = await chain.list(69n, await terms());
      await chain.mintUsdc(alice.address, 10n * USDC);
      const position = async () => {
        const account = await get<"GET /api/accounts/[address]">("account", { address: alice.address });
        return account.ok ? account.data.positions.find(entry => entry.id === id)?.position : account.error;
      };
      expect(await position()).toBeUndefined();
      const sent = await post<"POST /api/raffles/purchase">("purchase", await signed(alice, id));
      if (!sent.ok) throw new Error(sent.error);
      await settled(sent.data.hash);
      vi.setSystemTime(Date.now() + 1_000);
      expect(await position()).toEqual({ paid: 10n * USDC, entries: 1n });
    });

    it("sends the purchases of many buyers at the same moment, and one buyer's double click once", async () => {
      const { alice, bob, carol } = chain.people;
      const id = await chain.list(71n, await terms());
      for (const buyer of [alice, bob, carol]) await chain.mintUsdc(buyer.address, 10n * USDC);
      const requests = await Promise.all([alice, bob, carol].map(buyer => signed(buyer, id)));
      const answers = await Promise.all([...requests, requests[0]].map(request => post<"POST /api/raffles/purchase">("purchase", request)));
      const hashes = answers.map(answer => {
        if (!answer.ok) throw new Error(answer.error);
        return answer.data.hash;
      });
      await Promise.all(hashes.map(hash => hash && chain.receipt(hash)));
      expect(await chain.read(id)).toMatchObject({ entrants: 3, totalEntries: 3n, purchaseCount: 3 });
    });

    it("collects a purchase once when two servers send it at the same moment", async () => {
      const { alice } = chain.people;
      const id = await chain.list(75n, await terms());
      await chain.mintUsdc(alice.address, 20n * USDC);
      const before = await chain.balance(alice.address);
      const request = await signed(alice, id);
      vi.resetModules();
      const other = (await import("@/app/api/raffles/purchase/route")).POST;
      const body = () =>
        new Request(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-real-ip": "10.1.1.1" },
          body: stringify(request)
        });
      const answers = await Promise.all([
        routes.purchase(...([body()] as never[])).then(read<"POST /api/raffles/purchase">),
        other(body()).then(read<"POST /api/raffles/purchase">)
      ]);
      const hashes = answers.map(answer => {
        if (!answer.ok) throw new Error(answer.error);
        return answer.data.hash;
      });
      await Promise.all(hashes.map(hash => hash && chain.receipt(hash)));
      expect(await chain.read(id)).toMatchObject({ purchaseCount: 1, balance: 10n * USDC });
      expect(await chain.balance(alice.address)).toBe(before - 10n * USDC);
    });

    describe("when something happens between the look at a purchase and its sending", () => {
      /**
       * Sends a purchase, and does something on the chain after the server's look, which is a call, and before anything else.
       * Tells how often the server has looked.
       */
      const overtaken = async (request: Awaited<ReturnType<typeof signed>>, inBetween: () => Promise<unknown>) => {
        const real = globalThis.fetch;
        let [looks, done] = [0, false];
        vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          if (String(init?.body).includes("eth_call")) looks++;
          else if (!done) {
            done = true;
            const soFar = looks;
            await inBetween();
            looks = soFar;
          }
          return real(input, init);
        });
        const answer = await post<"POST /api/raffles/purchase">("purchase", request).finally(() => vi.stubGlobal("fetch", real));
        return { ...answer, looks };
      };
      /** No block comes while this runs, as between two blocks of a real network. */
      const betweenBlocks = async <T>(run: () => Promise<T>): Promise<T> => {
        await chain.rpc("evm_setAutomine", [false]);
        return run().finally(async () => {
          await chain.rpc("evm_setAutomine", [true]);
          await chain.rpc("evm_mine");
        });
      };
      /** What the page takes for no answer: it keeps the purchase and looks at the chain. */
      const open = { ok: false, status: 503, error: "LABx can't reach the network right now. Try again in a moment." };
      const buyFor = (who: PrivateKeyAccount, { order, signature }: Awaited<ReturnType<typeof signed>>) =>
        chain.wallet(who).writeContract({
          address: chain.deployment.raffle,
          abi: raffleAbi,
          functionName: "buyFor",
          args: [order, signature],
          gas: 600_000n
        });

      it("says that the purchase is on its way when another server has sent it, also before it is in a block", async () => {
        const { alice, bob } = chain.people;
        const id = await chain.list(176n, await terms());
        await chain.mintUsdc(alice.address, 20n * USDC);
        const [first, second] = [await signed(alice, id), await signed(alice, id)];
        const onItsWay = { ok: true, data: { hash: null }, looks: 1 };
        expect(await overtaken(first, async () => chain.mined(await buyFor(bob, first)))).toMatchObject(onItsWay);
        const [answer, inBlocks] = await betweenBlocks(async () => [
          await overtaken(second, () => buyFor(bob, second)),
          (await chain.read(id)).purchaseCount
        ]);
        expect(answer).toMatchObject(onItsWay);
        expect(inBlocks).toBe(1);
        expect(await chain.read(id)).toMatchObject({ purchaseCount: 2, balance: 20n * USDC });
      });

      it("says that someone was faster once that is in a block, and claims nothing before", async () => {
        const { alice, bob } = chain.people;
        const packages = [1, 5].map(supply => ({ price: 10n * USDC, entries: 1, supply }));
        const [now, soon] = [
          await chain.list(177n, await terms({ minEntrants: 1, packages })),
          await chain.list(178n, await terms({ minEntrants: 1, packages }))
        ];
        await chain.mintUsdc(alice.address, 20n * USDC);
        await chain.mintUsdc(bob.address, 20n * USDC);
        const before = await chain.balance(alice.address);
        const [mine, others] = [await signed(alice, now), await signed(bob, now)];
        const gone = { ok: false, status: 410, error: "Someone just bought the last of these. Nothing was charged." };
        expect(await overtaken(mine, async () => chain.mined(await buyFor(bob, others)))).toMatchObject({ ...gone, looks: 2 });
        const [later, faster] = [await signed(alice, soon), await signed(bob, soon)];
        expect(await betweenBlocks(() => overtaken(later, () => buyFor(bob, faster)))).toMatchObject({ ...open, looks: 2 });
        expect(await post("purchase", later)).toMatchObject(gone);
        expect(await chain.balance(alice.address)).toBe(before);
      });

      it("leaves it open when what has changed can change back", async () => {
        const { alice } = chain.people;
        const id = await chain.list(179n, await terms());
        await chain.mintUsdc(alice.address, 10n * USDC);
        const request = await signed(alice, id);
        const pause = (next: boolean) => chain.call(chain.owner, "setPaused", [next]);
        expect(await overtaken(request, () => pause(true)).finally(() => pause(false))).toMatchObject({ ...open, looks: 2 });
        const answer = await post<"POST /api/raffles/purchase">("purchase", request);
        await settled(answer.ok ? answer.data.hash : null);
        expect(await chain.read(id)).toMatchObject({ purchaseCount: 1 });
      });
    });

    it("never says that nothing was charged when it was, whatever has happened to the raffle since", async () => {
      const { alice, bob, runner } = chain.people;
      const packages = [{ price: 10n * USDC, entries: 1, supply: 2 }];
      const id = await chain.list(73n, await terms({ endsAt: null, minEntrants: 1, packages }));
      for (const buyer of [alice, bob]) await chain.mintUsdc(buyer.address, 10n * USDC);
      const [first, last] = [await signed(alice, id), await signed(bob, id)];
      const again = () => post<"POST /api/raffles/purchase">("purchase", last);
      await settled(
        (await post<"POST /api/raffles/purchase">("purchase", first).then(answer => (answer.ok ? answer.data.hash : null))) ?? null
      );
      // Bob's own wallet sends his order, and his browser never hears about it.
      await chain.call(bob, "buyFor", [last.order, last.signature]);
      expect((await chain.read(id)).packagesLeft).toBe(0);
      expect(await again()).toMatchObject({ ok: true, data: { hash: null } });
      await chain.call(runner, "draw", [id], await chain.drawFee(10n ** 11n));
      expect(await again()).toMatchObject({ ok: true, data: { hash: null } });
      await chain.answer(0n);
      await chain.call(runner, "settle", [id]);
      expect(await again()).toMatchObject({ ok: true, data: { hash: null } });
    });

    it("claims nothing about a payment that was used, because it may have been cancelled", async () => {
      const { alice } = chain.people;
      const id = await chain.list(74n, await terms());
      await chain.mintUsdc(alice.address, 10n * USDC);
      const request = await signed(alice, id);
      await chain.cancelPayment(alice, orderHash(request.order));
      expect(await post("purchase", request)).toMatchObject({ ok: true, data: { hash: null } });
    });

    it("tries each buyer's purchase by itself, so that nobody is refused because of one that never happened", async () => {
      const { alice, bob } = chain.people;
      const id = await chain.list(78n, await terms({ minEntrants: 1, packages: [{ price: 10n * USDC, entries: 1, supply: 1 }] }));
      for (const { address } of [alice, bob]) await chain.mintUsdc(address, 10n * USDC);
      const requests = [await signed(alice, id), await signed(bob, id)];
      // Two buyers want the last one at the same moment, and nothing can be sent.
      const real = globalThis.fetch;
      vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        String(init?.body).includes("eth_sendRawTransaction") ? Promise.reject(new TypeError("fetch failed")) : real(input, init)
      );
      const answers = await Promise.all(requests.map(request => post("purchase", request)));
      vi.stubGlobal("fetch", real);
      expect(answers.map(({ status }) => status)).toEqual([503, 503]);
      expect(await chain.read(id)).toMatchObject({ packagesLeft: 1 });
    });

    it("pays for a contract wallet too, but not for one that uses up LABx's gas", async () => {
      const { runner } = chain.people;
      const id = await chain.list(77n, await terms());
      const spent = async () => chain.client.getTransactionCount({ address: runner.address });
      const buyFrom = async (cost: bigint) => {
        const wallet = await chain.deploy("Fixture.sol", "CostlyWallet", [cost]);
        await chain.mintUsdc(wallet, 10n * USDC);
        const { order } = await signed(runner, id);
        return post<"POST /api/raffles/purchase">("purchase", { order: { ...order, buyer: wallet }, signature: "0x01" });
      };
      const fair = await buyFrom(30_000n);
      if (!fair.ok) throw new Error(fair.error);
      await settled(fair.data.hash);
      const { gas } = await chain.client.getTransaction({ hash: fair.data.hash! });
      const before = await spent();
      expect(await buyFrom(5_000_000n)).toMatchObject({
        ok: false,
        status: 503,
        error: "LABx can't pay for this one. Send it from your own wallet."
      });
      // LABx signs for a quarter more than a purchase needs. That counts, too: this one needs about 720,000.
      expect(await buyFrom(720_000n - ((gas * 4n) / 5n - 30_000n))).toMatchObject({ ok: false, status: 503 });
      expect(await spent()).toBe(before);
    });

    it("keeps enough for draws and refunds before it pays for purchases", async () => {
      const { alice, runner } = chain.people;
      const id = await chain.list(76n, await terms());
      await chain.mintUsdc(alice.address, 10n * USDC);
      const request = await signed(alice, id);
      const all = await chain.client.getBalance({ address: runner.address });
      await chain.rpc("anvil_setBalance", [runner.address, toHex(2n * 10n ** 16n - 1n)]);
      expect(await post("purchase", request)).toMatchObject({
        ok: false,
        status: 503,
        error: "LABx can't pay the network's fee right now. Send it from your own wallet."
      });
      await chain.rpc("anvil_setBalance", [runner.address, toHex(all)]);
      expect(await post("purchase", request)).toMatchObject({ ok: true });
    });

    it("counts what is still on its way before it pays for one more", async () => {
      const { alice, bob, carol, runner } = chain.people;
      const id = await chain.list(83n, await terms());
      for (const { address } of [alice, bob, carol]) await chain.mintUsdc(address, 20n * USDC);
      const first = await post<"POST /api/raffles/purchase">("purchase", await signed(alice, id));
      if (!first.ok) throw new Error(first.error);
      await settled(first.data.hash);
      const { gas, maxFeePerGas } = await chain.client.getTransaction({ hash: first.data.hash! });
      // Enough for two more, but not for three.
      const all = await chain.client.getBalance({ address: runner.address });
      await chain.rpc("anvil_setBalance", [runner.address, toHex(2n * 10n ** 16n + (gas * maxFeePerGas! * 5n) / 2n)]);
      await chain.rpc("evm_setAutomine", [false]);
      const statuses = [];
      for (const buyer of [bob, carol, alice]) statuses.push((await post("purchase", await signed(buyer, id))).status);
      await chain.rpc("evm_mine");
      await chain.rpc("evm_setAutomine", [true]);
      await chain.rpc("anvil_setBalance", [runner.address, toHex(all)]);
      expect(statuses).toEqual([200, 200, 503]);
      expect(await chain.read(id)).toMatchObject({ purchaseCount: 3 });
    });

    it("says what became of one payment, whatever else its buyer has bought", async () => {
      const { alice } = chain.people;
      const id = await chain.list(79n, await terms());
      await chain.mintUsdc(alice.address, 30n * USDC);
      const [paid, waiting, cancelled] = [await signed(alice, id), await signed(alice, id), await signed(alice, id)];
      const fate = async ({ order }: { order: Order }) => {
        const params = { id: id.toString(), address: alice.address };
        const found = await get<"GET /api/raffles/[id]/entrants/[address]">("entrant", params, `?payment=${orderHash(order)}`);
        return found.ok && found.data;
      };
      expect(await fate(paid)).toEqual({ entries: 0n, allowance: 0n, used: false });
      await chain.approve(alice, 7n * USDC);
      const allowance = 7n * USDC;
      await chain.call(alice, "buyFor", [paid.order, paid.signature]);
      await chain.cancelPayment(alice, orderHash(cancelled.order));
      expect(await fate(paid)).toEqual({ entries: 1n, allowance, used: true });
      expect(await fate(waiting)).toEqual({ entries: 1n, allowance, used: false });
      expect(await fate(cancelled)).toEqual({ entries: 1n, allowance, used: true });
      expect(await get("entrant", { id: id.toString(), address: alice.address })).toMatchObject({ data: { entries: 1n, used: false } });
      for (const wrong of ["?payment=", "?payment=0x12", "?payment=nothing"])
        expect(await get("entrant", { id: id.toString(), address: alice.address }, wrong)).toMatchObject({ ok: false, status: 400 });
    });

    it("says in words why a purchase was refused, before anything is charged", async () => {
      const { seller, alice, bob } = chain.people;
      const id = await chain.list(72n, await terms({ minEntrants: 2, packages: [{ price: 10n * USDC, entries: 1, supply: 3 }] }));
      /** A no that can change later is a 409. One that never can is a 410, and only that one ends a purchase at once. */
      const [CAN_CHANGE, FINAL] = [409, 410];
      /** What the page decides by. It must not depend on how a sentence is worded. */
      const [reasons, withoutSignature]: [string[], string[]] = [[], []];
      const refused = async (request: { order: Order; signature: Hex }, status: number) => {
        const answer = await post("purchase", request);
        expect(answer.status).toBe(status);
        if (answer.ok) return "sent";
        if (answer.purchase) reasons.push(answer.purchase.reason);
        if (answer.purchase?.signature) withoutSignature.push(answer.error);
        return answer.error;
      };
      const poor = chain.people.runner;
      expect(await refused(await signed(poor, id), CAN_CHANGE)).toBe("Your wallet doesn't have enough USDC. Nothing was charged.");
      await chain.mintUsdc(alice.address, 100n * USDC);
      const before = await chain.balance(alice.address);
      const honest = await signed(alice, id);
      expect(await refused({ ...honest, order: { ...honest.order, quantity: 2 } }, CAN_CHANGE)).toBe(
        "USDC didn't accept your wallet's signature. Nothing was charged."
      );
      expect(await refused(await signed(alice, id, { terms: keccak256("0x01") }), CAN_CHANGE)).toBe(
        "The raffle rules have changed. Reload the page and read them again."
      );
      expect(await refused(await signed(alice, id, { validBefore: BigInt(await chain.now()) }), FINAL)).toBe(
        "That took too long to confirm. Nothing was charged. Try again."
      );
      expect(await refused(await signed(alice, id, { quantity: 4 }, 40n * USDC), FINAL)).toBe(
        "Someone just bought the last of these. Nothing was charged."
      );
      expect(await refused(await signed(alice, id, { quantity: 3 }, 30n * USDC), CAN_CHANGE)).toBe(
        "The last Entry packages are kept for new entrants. Nothing was charged."
      );
      await chain.mintUsdc(seller.address, 10n * USDC);
      expect(await refused(await signed(seller, id), FINAL)).toBe("You can't enter your own raffle.");
      expect(await chain.balance(alice.address)).toBe(before);
      await chain.warp(3600);
      await chain.mintUsdc(bob.address, 10n * USDC);
      expect(await refused(await signed(bob, id), FINAL)).toBe("This raffle has stopped selling. Nothing was charged.");
      expect(withoutSignature).toEqual(["USDC didn't accept your wallet's signature. Nothing was charged."]);
      // An earlier try of the same purchase may still go through, so no reason may say that nothing was charged.
      expect(reasons).toHaveLength(8);
      expect(reasons.filter(reason => /charged/.test(reason))).toEqual([]);
      // A raffle that this node has never heard of may have been listed a moment ago, so that is no answer at all.
      expect(await post("purchase", await signed(bob, 10_000n))).toMatchObject({ ok: false, status: 503 });
    });
  });

  describe("what it will not take", () => {
    it("refuses nonsense without asking the chain", async () => {
      const { seller } = chain.people;
      const nonsense = { ok: false, status: 400, error: "That request didn't make sense. Reload the page and try again." };
      const nft = { seller: seller.address, nft: chain.nft, tokenId: 1n };
      const bodies: unknown[] = [
        "",
        "not json",
        "[]",
        {},
        { ...nft, extra: 1 },
        { ...nft, tokenId: 1 },
        { ...nft, tokenId: -1n },
        { ...nft, tokenId: 2n ** 256n },
        { ...nft, seller: "0x123" },
        { ...nft, nft: null },
        `{"a":"${"x".repeat(20_001)}"}`
      ];
      for (const body of bodies) expect(await post("check", body)).toEqual(nonsense);
      // A body that does not say how long it is, and never ends.
      let sentBytes = 0;
      const endless = new ReadableStream<Uint8Array>({
        pull(controller) {
          sentBytes += 1000;
          controller.enqueue(new Uint8Array(1000).fill(32));
        }
      });
      const init = { method: "POST", headers: { "Content-Type": "application/json" }, body: endless, duplex: "half" } as RequestInit;
      expect(await read(await routes.check(...([new Request(url, init)] as never[])))).toEqual(nonsense);
      expect(sentBytes).toBeLessThan(30_000);
      expect(await post("check", nft, { "Content-Type": "text/plain" })).toEqual(nonsense);
      const good = await terms();
      const badTerms = [
        { ...good, minEntrants: "2" },
        { ...good, endsAt: 1.5 },
        { ...good, packages: {} },
        { ...good, packages: Array(6).fill(good.packages[0]) },
        { ...good, packages: [{ ...good.packages[0], price: 5 }] }
      ];
      visitor += 100;
      for (const bad of badTerms) expect(await post("permit", { ...nft, terms: bad })).toEqual(nonsense);
      const request = await signed(chain.people.alice, 1n);
      const badOrders = [
        { ...request, signature: "0x1" },
        { ...request, signature: `0x${"00".repeat(4097)}` },
        { ...request, order: { ...request.order, salt: "0x01" } },
        { ...request, order: { ...request.order, quantity: 2 ** 32 } },
        { ...request, order: { ...request.order, quantity: 1n } }
      ];
      for (const bad of badOrders) expect(await post("purchase", bad)).toEqual(nonsense);
      for (const id of ["-1", "0x1", "1.5", "01", "abc", "9".repeat(79)]) expect(await get("raffle", { id })).toEqual(nonsense);
      expect(await get("account", { address: "vitalik.eth" })).toEqual(nonsense);
      expect(await get("transaction", { hash: "0x12" })).toEqual(nonsense);
    });

    it("says so when a raffle does not exist", async () => {
      expect(await get("raffle", { id: "999" })).toEqual({ ok: false, status: 404, error: "There is no such raffle." });
      expect(await get("raffle", { id: "0" })).toEqual({ ok: false, status: 404, error: "There is no such raffle." });
    });

    it("slows down one visitor and no one else", async () => {
      const body = { seller: chain.people.seller.address, nft: chain.nft, tokenId: 9_999n };
      const codes = new Set<number>();
      for (let i = 0; i < 60; i++) codes.add((await post("check", body)).status);
      expect([...codes]).toEqual([400]);
      expect(await post("check", body)).toMatchObject({ status: 429, error: "That's a lot of requests. Wait a minute and try again." });
      expect((await post("check", body, { "x-real-ip": "10.9.9.9" })).status).toBe(400);
      vi.setSystemTime(Date.now() + 61_000);
      expect((await post("check", body)).status).toBe(400);
    });
  });

  it("signs and sends nothing while LABx is paused", async () => {
    const { seller, alice } = chain.people;
    const id = await chain.list(80n, await terms());
    await chain.mintNft(seller.address, 81n);
    await chain.mintUsdc(alice.address, 10n * USDC);
    const pause = (paused: boolean) => chain.call(chain.owner, "setPaused", [paused]);
    await pause(true);
    const listing = { seller: seller.address, nft: chain.nft, tokenId: 81n, terms: await terms() };
    expect(await post("permit", listing)).toMatchObject({ ok: false, error: "New raffles are paused right now. Try again later." });
    expect(await post("purchase", await signed(alice, id))).toMatchObject({
      ok: false,
      error: "Purchases are paused right now. Nothing was charged."
    });
    expect(await get("list")).toMatchObject({ ok: true, data: { paused: true } });
    await pause(false);
    expect((await post("permit", listing)).ok).toBe(true);
  });

  it("signs nothing with a key the contract does not trust", async () => {
    const { seller } = chain.people;
    await chain.mintNft(seller.address, 82n);
    const listing = { seller: seller.address, nft: chain.nft, tokenId: 82n, terms: await terms() };
    vi.stubEnv("LABX_VERIFIER_PRIVATE_KEY", testKey("runner"));
    expect(await post("permit", listing)).toMatchObject({ ok: false, status: 503 });
    vi.stubEnv("LABX_VERIFIER_PRIVATE_KEY", testKey("verifier"));
    expect((await post("permit", listing)).ok).toBe(true);
  });

  it("does not take a node's own trouble for the contract's answer", async () => {
    const { seller } = chain.people;
    const real = globalThis.fetch;
    // The node is up, but fails every question about this collection.
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const asked = JSON.parse(String(init?.body)) as RpcQuestion[] | RpcQuestion;
      const calls = [asked].flat();
      const about = ({ method, params }: RpcQuestion) =>
        method === "eth_call" && JSON.stringify(params).toLowerCase().includes(chain.nft.slice(2).toLowerCase());
      if (!calls.some(about)) return real(input, init);
      const failed = calls.map(({ id }) => ({ jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } }));
      return Response.json(Array.isArray(asked) ? failed : failed[0]);
    });
    const checked = await post("check", { seller: seller.address, nft: chain.nft, tokenId: 1n });
    vi.stubGlobal("fetch", real);
    expect(checked).toMatchObject({ ok: false, status: 503 });
  });

  it("shows the last good answer while the node is down, and says so when there is none", async () => {
    const id = (await chain.list(90n, await terms())).toString();
    const good = await get<"GET /api/raffles/[id]">("raffle", { id });
    expect(good.ok).toBe(true);
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("the node is down")));
    vi.setSystemTime(Date.now() + 10_000);
    expect(await get("raffle", { id })).toEqual(good);
    expect(await get("purchases", { id })).toMatchObject({ ok: false, status: 503 });
    vi.setSystemTime(Date.now() + 120_000);
    expect(await get("raffle", { id })).toEqual({
      ok: false,
      status: 503,
      error: "LABx can't reach the network right now. Try again in a moment."
    });
    vi.stubGlobal("fetch", real);
    expect((await get("raffle", { id })).ok).toBe(true);
  });
});
