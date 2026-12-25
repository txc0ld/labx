import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionData,
  encodeFunctionResult,
  keccak256,
  multicall3Abi,
  parseAbi,
  toHex,
  type Hex,
  type PrivateKeyAccount
} from "viem";
import { raffleAbi } from "@/lib/raffle/contract";
import type { ListingTerms } from "@/lib/raffle/listing";
import { RECOVERY_DELAY, sellerShare, UNLIMITED } from "@/lib/raffle/raffle";
import { raffleChain, type RaffleChain } from "../raffle/chain";
import { catchMail, runChain, serveFrom, type Mail } from "./setup";

const USDC = 1_000_000n;
const TERMS = keccak256(toHex("terms"));
const moody = parseAbi(["function mint(address to, uint256 tokenId)", "function set(uint8 mood)"]);
const NORMAL = 0;
const REFUSE = 2;

const wrongBooks = vi.hoisted(() => ({ id: 0n, crash: false, slow: 0 }));
vi.mock("@/lib/raffle/books", async original => {
  const real = await original<typeof import("@/lib/raffle/books")>();
  const bookProblems: typeof real.bookProblems = (raffle, purchases) => {
    vi.setSystemTime(Date.now() + wrongBooks.slow);
    if (raffle.id !== wrongBooks.id) return real.bookProblems(raffle, purchases);
    if (wrongBooks.crash) throw new TypeError("something nobody thought of");
    return ["the money held"];
  };
  return { ...real, bookProblems };
});

describe.runIf(runChain)("the draw runner, against the real contract", () => {
  let chain: RaffleChain;
  let run: typeof import("@/lib/server/runner").runRaffles;
  let mails: Mail[];
  let snapshot: string;
  let token = 1000n;

  beforeAll(async () => {
    chain = await raffleChain();
    serveFrom(chain);
    vi.spyOn(console, "log").mockImplementation(() => {});
    mails = catchMail();
  }, 60_000);
  afterAll(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    chain?.close();
  });
  beforeEach(async () => {
    snapshot = (await chain.rpc("evm_snapshot")) as string;
    mails.length = 0;
    Object.assign(wrongBooks, { id: 0n, crash: false, slow: 0 });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    // The chain is wound back between tests, so what the last one remembered is wrong.
    run = await anotherServer();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await chain.rpc("evm_revert", [snapshot]);
  });

  async function anotherServer() {
    vi.resetModules();
    return (await import("@/lib/server/runner")).runRaffles;
  }
  /** Fifty blocks, as many as a network makes in this time. */
  const tenMinutesPass = () => chain.rpc("anvil_mine", [toHex(50), toHex(12)]);

  const terms = async (changes: Partial<ListingTerms> = {}): Promise<ListingTerms> => ({
    endsAt: (await chain.now()) + 3600,
    minEntrants: 2,
    feeBps: 500,
    packages: [{ price: 10n * USDC, entries: 1, supply: 100 }],
    ...changes
  });
  const list = async (changes: Partial<ListingTerms> = {}) => chain.list(token++, await terms(changes));
  async function buy(id: bigint, ...buyers: PrivateKeyAccount[]) {
    for (const buyer of buyers) {
      await chain.mintUsdc(buyer.address, 10n * USDC);
      await chain.approve(buyer, 10n * USDC);
      await chain.call(buyer, "buy", [id, 0n, 1, TERMS]);
    }
  }
  /** The next minute's run, once everything it sent is in a block. */
  async function tick() {
    vi.setSystemTime(Date.now() + 60_000);
    const report = await run();
    await chain.rpc("evm_mine");
    return Object.fromEntries(report.outcomes.map(({ id, step, result }) => [id, `${step} ${result}`]));
  }

  it("carries every raffle to its end, whatever each one needs, and then rests", async () => {
    const { seller, alice, bob, runner } = chain.people;
    const [wins, short, selling] = [await list(), await list({ minEntrants: 3 }), await list({ endsAt: (await chain.now()) + 90_000 })];
    for (const id of [wins, short, selling]) await buy(id, alice, bob);
    const paidIn = { alice: await chain.balance(alice.address), bob: await chain.balance(bob.address) };
    expect(await tick()).toEqual({});

    await chain.warp(3600);
    expect(await tick()).toEqual({ [wins.toString()]: "draw sent", [short.toString()]: "cancel sent" });
    expect(await tick()).toEqual({ [short.toString()]: "refund sent" });
    expect(await chain.balance(alice.address)).toBe(paidIn.alice + 10n * USDC);
    expect(await chain.balance(bob.address)).toBe(paidIn.bob + 10n * USDC);
    expect(await tick()).toEqual({});

    await chain.answer(1n);
    expect(await tick()).toEqual({ [wins.toString()]: "settle sent" });
    const paid = await chain.read(wins);
    expect(paid).toMatchObject({ phase: "settled", winner: bob.address, balance: 0n });
    expect(await chain.ownerOf(paid.tokenId)).toBe(bob.address);
    expect(await chain.balance(seller.address)).toBe(sellerShare(20n * USDC, 500));
    expect(await tick()).toEqual({});
    expect((await chain.read(selling)).phase).toBe("open");
    // The change from Chainlink's fee came back, so a draw costs well under a hundredth of an ETH.
    expect(await chain.client.getBalance({ address: runner.address })).toBeGreaterThan(99n * 10n ** 18n);
  });

  it("does no harm when runs overlap, on one server or on several", async () => {
    const { alice, bob, carol, runner } = chain.people;
    const ids = [await list({ minEntrants: 3 }), await list(), await list({ minEntrants: 3 })];
    for (const id of ids) await buy(id, alice, bob);
    await buy(ids[1], carol);
    await chain.warp(3600);
    const other = await anotherServer();
    const together = async (...runs: (typeof run)[]) => {
      vi.setSystemTime(Date.now() + 60_000);
      await Promise.all(runs.map(one => one()));
      await chain.rpc("evm_mine");
    };
    // One server sends each step once while the first is still on its way.
    const sent = () => chain.client.getTransactionCount({ address: runner.address, blockTag: "pending" });
    await chain.rpc("evm_setAutomine", [false]);
    const before = await sent();
    const first = await run();
    expect(first.outcomes.map(({ result }) => result)).toEqual(["sent", "sent", "sent"]);
    expect(await run()).toEqual(first);
    expect((await sent()) - before).toBe(3);
    await chain.rpc("evm_mine");
    await chain.rpc("evm_setAutomine", [true]);
    await together(run, other, other);
    await chain.answer(5n);
    await together(run, other);
    expect(await tick()).toEqual({});
    for (const id of [ids[0], ids[2]]) expect(await chain.read(id)).toMatchObject({ phase: "cancelled", balance: 0n, nftHeld: false });
    expect(await chain.read(ids[1])).toMatchObject({ phase: "settled", balance: 0n });
    expect(await chain.balance(chain.deployment.raffle)).toBe(0n);
  });

  it("moves the others along when one raffle cannot be read, and leaves none behind when time runs out", async () => {
    const { alice, bob } = chain.people;
    const [first, second, third] = [await list(), await list(), await list()];
    for (const id of [first, second, third]) await buy(id, alice, bob);
    await chain.warp(3600);
    const real = globalThis.fetch;
    const unreadable = encodeFunctionData({ abi: raffleAbi, functionName: "getRaffle", args: [second] });
    // The node answers every question but the one about the second raffle. A hiccup only touches the latest block.
    let hiccup = true;
    await tenMinutesPass();
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await real(input, init);
      if (!String(init?.body).includes(unreadable.slice(2))) return response;
      const asked = [JSON.parse(String(init?.body))].flat() as { id: number; method: string; params: [{ data: Hex }, string] }[];
      const answers = [await response.json()].flat() as { id: number; result: Hex }[];
      return Response.json(
        answers.map(answer => {
          const question = asked.find(({ id }) => id === answer.id)!;
          if (question.method !== "eth_call" || !question.params[0].data.includes(unreadable.slice(2))) return answer;
          if (hiccup && question.params[1] !== "latest") return answer;
          const [calls] = decodeFunctionData({ abi: multicall3Abi, data: question.params[0].data }).args as unknown as [
            { callData: Hex }[]
          ];
          const results = decodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", data: answer.result });
          const result = results.map((one, index) =>
            calls[index].callData === unreadable ? { success: false, returnData: "0x" as Hex } : one
          );
          return { ...answer, result: encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result }) };
        })
      );
    });
    // Each draw also takes most of a run's time.
    wrongBooks.slow = 30_000;
    expect(await tick()).toEqual({ [first.toString()]: "draw sent", [third.toString()]: "draw sent" });
    // Nobody is told about one hiccup, but LABx is when it lasts, also by a server that has only just started.
    const unread = () => mails.filter(({ key }) => key.includes(`unread/${second}`)).map(({ subject }) => subject);
    expect(unread()).toEqual([]);
    hiccup = false;
    run = await anotherServer();
    await tick();
    expect(unread()).toEqual([`LABx: Raffle ${second} can't be read`]);
    vi.stubGlobal("fetch", real);
    await chain.rpc("evm_revert", [snapshot]);
    snapshot = (await chain.rpc("evm_snapshot")) as string;
    run = await anotherServer();

    const waiting = [await list(), await list(), await list()];
    for (const id of waiting) await buy(id, alice, bob);
    await chain.warp(3600);
    vi.setSystemTime(Date.now() + 60_000);
    expect(await run()).toMatchObject({ result: "out-of-time", outcomes: [{ id: waiting[0].toString() }, { id: waiting[1].toString() }] });
    await chain.rpc("evm_mine");
    expect(await tick()).toEqual({ [waiting[2].toString()]: "draw sent" });
  });

  it("refunds a raffle with more buyers than fit in one transaction", async () => {
    const id = await list({ minEntrants: 100 });
    const { mnemonicToAccount } = await import("viem/accounts");
    const crowd = Array.from({ length: 53 }, (_, addressIndex) =>
      mnemonicToAccount("legal winner thank year wave sausage worth useful legal winner thank yellow", { addressIndex })
    );
    for (const buyer of crowd) await chain.rpc("anvil_setBalance", [buyer.address, toHex(10n ** 18n)]);
    for (const buyer of crowd) await buy(id, buyer as unknown as PrivateKeyAccount);
    await chain.warp(3600);
    await tick();
    expect(await tick()).toEqual({ [id.toString()]: "refund sent" });
    expect(await chain.read(id)).toMatchObject({ balance: 0n });
    for (const buyer of crowd) expect(await chain.balance(buyer.address)).toBe(10n * USDC);
  }, 30_000);

  it("keeps trying a prize that cannot be delivered, refunds everyone after three days, and never holds up another raffle", async () => {
    const { seller, alice, bob } = chain.people;
    const nft = await chain.deploy("Collections.sol", "MoodyNft");
    const wallet = chain.wallet(seller);
    const mood = async (next: number) =>
      chain.mined(await wallet.writeContract({ address: nft, abi: moody, functionName: "set", args: [next] }));
    await chain.mined(await wallet.writeContract({ address: nft, abi: moody, functionName: "mint", args: [seller.address, 1n] }));
    const fine = await list();
    const stuck = await chain.listOwned(seller, nft, 1n, await terms());
    for (const id of [stuck, fine]) await buy(id, alice, bob);
    await chain.warp(3600);
    await tick();
    // Chainlink only answers the last request, which was for the newer raffle.
    await chain.answer(0n);
    expect((await chain.read(stuck)).phase).toBe("drawn");
    await mood(REFUSE);
    expect(await tick()).toMatchObject({ [stuck.toString()]: "settle sent" });
    expect(await chain.read(stuck)).toMatchObject({ phase: "drawn", deliveryFailed: true });
    expect(await tick()).toMatchObject({ [stuck.toString()]: "settle waiting" });
    expect(mails.find(({ key }) => key.includes(`waiting/${stuck}/settle`))?.text).toContain("The NFT cannot be sent to the winner.");
    await chain.warp(RECOVERY_DELAY);
    expect(await tick()).toMatchObject({ [stuck.toString()]: "settle sent" });
    expect(await chain.read(stuck)).toMatchObject({ phase: "cancelled", nftHeld: true });
    expect(await tick()).toMatchObject({ [stuck.toString()]: "refund sent" });
    expect(await tick()).toMatchObject({ [stuck.toString()]: "return-nft waiting" });
    await mood(NORMAL);
    expect(await tick()).toMatchObject({ [stuck.toString()]: "return-nft sent" });
    expect(await chain.read(stuck)).toMatchObject({ balance: 0n, nftHeld: false });
    // The other raffle's draw was never answered, so it ended in refunds too, on its own.
    expect(await chain.read(fine)).toMatchObject({ phase: "cancelled", balance: 0n, nftHeld: false });
  });

  it("never draws a raffle whose books do not add up", async () => {
    const { alice, bob } = chain.people;
    const [bad, good] = [await list(), await list()];
    for (const id of [bad, good]) await buy(id, alice, bob);
    wrongBooks.id = bad;
    await chain.warp(3600);
    expect(await tick()).toEqual({ [bad.toString()]: "draw books-wrong", [good.toString()]: "draw sent" });
    expect((await chain.read(bad)).phase).toBe("open");
    expect(mails.find(({ key }) => key.includes(`books-wrong/${bad}`))?.text).toContain("the money held");
    wrongBooks.id = 0n;
    expect(await tick()).toEqual({ [bad.toString()]: "draw sent" });
  });

  it("carries on with the others when one raffle goes wrong in a way nobody thought of, and tells LABx if it lasts", async () => {
    const { alice, bob } = chain.people;
    const [first, broken, last] = [await list(), await list(), await list()];
    for (const id of [first, broken, last]) await buy(id, alice, bob);
    Object.assign(wrongBooks, { id: broken, crash: true });
    await chain.warp(3600);
    expect(await tick()).toEqual({
      [last.toString()]: "draw sent",
      [broken.toString()]: "draw failed",
      [first.toString()]: "draw sent"
    });
    expect(mails.filter(({ key }) => key.includes("late"))).toEqual([]);
    await chain.warp(11 * 60);
    expect(await tick()).toEqual({ [broken.toString()]: "draw failed" });
    const mail = mails.find(({ key }) => key.includes(`late/${broken}/draw`));
    expect(mail?.subject).toBe(`LABx: Raffle ${broken} is late`);
    expect(mail?.text).toContain("It failed again just now (TypeError)");
    wrongBooks.crash = false;
    wrongBooks.id = 0n;
    expect(await tick()).toEqual({ [broken.toString()]: "draw sent" });
  });

  it("lets no raffle wait for a mail", async () => {
    const { alice, bob } = chain.people;
    const [bad, good] = [await list(), await list()];
    for (const id of [bad, good]) await buy(id, alice, bob);
    wrongBooks.id = bad;
    await chain.warp(3600);
    const stubbed = globalThis.fetch;
    let deliver = () => {};
    const slow = new Promise<void>(done => (deliver = done));
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).startsWith("https://api.resend.com/")) await slow;
      return stubbed(input, init);
    });
    const running = run();
    // The first one that is due causes a mail, and nobody takes that mail for now.
    for (let i = 0; i < 40 && (await chain.read(good)).phase === "open"; i++) await new Promise(done => setTimeout(done, 100));
    const { phase } = await chain.read(good);
    deliver();
    await running;
    vi.stubGlobal("fetch", stubbed);
    expect(phase).toBe("drawing");
    expect(mails.some(({ key }) => key.includes(`books-wrong/${bad}`))).toBe(true);
  });

  it("stops and asks for ETH when it has too little", async () => {
    const { alice, bob, runner } = chain.people;
    const id = await list();
    await buy(id, alice, bob);
    await chain.warp(3600);
    await chain.rpc("anvil_setBalance", [runner.address, toHex(10n ** 16n - 1n)]);
    expect((await run()).result).toBe("low-funds");
    expect((await chain.read(id)).phase).toBe("open");
    expect(mails.find(({ subject }) => subject === "LABx: The draw runner is out of ETH")?.text).toContain(runner.address);
    // With a little more it draws and refunds again, and says that it cannot do more than that.
    await chain.rpc("anvil_setBalance", [runner.address, toHex(10n ** 16n)]);
    expect(await tick()).toEqual({ [id.toString()]: "draw sent" });
    expect(mails.find(({ subject }) => subject === "LABx: The draw runner is low on ETH")?.text).toContain("no longer pays for purchases");
  });

  describe("tells LABx about trouble that lasts", () => {
    const real = globalThis.fetch;
    afterEach(() => void vi.stubGlobal("fetch", stubbed));
    let stubbed = real;
    beforeEach(() => void (stubbed = globalThis.fetch));
    /** Runs once a minute for a while, each time on a server that has just started. The chain's clock goes along. */
    async function minutes(count: number) {
      for (let minute = 0; minute < count; minute++) {
        await chain.rpc("anvil_mine", [toHex(5), toHex(12)]);
        vi.setSystemTime(Date.now() + 60_000);
        await (await anotherServer())().catch(() => {});
      }
    }
    const about = (id: bigint) =>
      mails.filter(({ key }) => key.includes(`/${id}`) && !key.includes("listed")).map(({ subject }) => subject);

    it("when a raffle was called off long before its end date and its refunds fail", async () => {
      const { alice, seller } = chain.people;
      const id = await list({ endsAt: (await chain.now()) + 60 * 86_400 });
      await buy(id, alice);
      await chain.call(seller, "cancel", [id]);
      vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        String(init?.body).includes("eth_sendRawTransaction") ? Promise.reject(new TypeError("fetch failed")) : stubbed(input, init)
      );
      await minutes(3);
      expect(about(id)).toEqual([]);
      await minutes(10);
      expect(new Set(about(id))).toEqual(new Set([`LABx: Raffle ${id} is late`]));
    }, 30_000);

    it("when what it sends never reaches a block", async () => {
      const { alice, bob } = chain.people;
      const id = await list();
      await buy(id, alice, bob);
      await chain.warp(3600);
      // The node takes every transaction and loses it.
      vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (!String(init?.body).includes("eth_sendRawTransaction")) return stubbed(input, init);
        const asked = JSON.parse(String(init?.body)) as { id: number }[] | { id: number };
        const taken = [asked]
          .flat()
          .map(question => ({ jsonrpc: "2.0", id: question.id, result: keccak256(toHex(Math.random().toString())) }));
        return Response.json(Array.isArray(asked) ? taken : taken[0]);
      });
      await minutes(8);
      expect(about(id)).toEqual([]);
      await minutes(4);
      expect((await chain.read(id)).phase).toBe("open");
      expect(mails.find(({ key }) => key.includes(`late/${id}/draw`))?.text).toContain("isn't reaching the chain");
    }, 30_000);
  });

  it("tells LABx about a new raffle, under one key however often it runs", async () => {
    const id = await list({ endsAt: null });
    await run();
    await run();
    const listed = mails.filter(({ subject }) => subject.startsWith("LABx: new raffle"));
    expect(new Set(listed.map(({ key }) => key))).toEqual(new Set([`${chain.deployment.raffle}/listed/${id}`]));
    expect(listed[0].text).toContain("Entry: 10 USDC, 1 entries, 100 for sale");
    expect(listed[0].text).toContain("If everything sells: 1000 USDC");
    expect(listed[0].text).toContain("No end date");
    const endless = await list({ packages: [{ price: 10n * USDC, entries: 1, supply: UNLIMITED }] });
    await run();
    const text = mails.find(({ key }) => key.endsWith(`/listed/${endless}`))?.text;
    expect(text).toContain("Entry: 10 USDC, 1 entries, no limit");
    expect(text).not.toContain("If everything sells");
    await chain.warp(16 * 60);
    mails.length = 0;
    await run();
    expect(mails).toEqual([]);
  });

  describe("its address on the site", () => {
    const call = async (authorization?: string) => {
      const { GET } = await import("@/app/api/cron/raffles/route");
      return GET(new Request("http://localhost/api/cron/raffles", { headers: authorization ? { authorization } : {} }));
    };

    it("answers only to the scheduler", async () => {
      for (const wrong of [undefined, "", "Bearer ", "Bearer wrong", "Bearer undefined", "test cron secret"]) {
        expect((await call(wrong)).status).toBe(401);
      }
      const right = await call("Bearer test cron secret");
      expect(right.status).toBe(200);
      expect(await right.json()).toMatchObject({ result: "done" });
      // Without a secret nobody gets in, not even by guessing what "nothing" looks like.
      for (const missing of ["", undefined]) {
        vi.stubEnv("CRON_SECRET", missing);
        for (const guess of ["Bearer ", "Bearer", "Bearer undefined"]) expect((await call(guess)).status).toBe(401);
      }
      vi.stubEnv("CRON_SECRET", "test cron secret");
    });

    it("tells LABx when it cannot run at all", async () => {
      vi.stubEnv("LABX_KEEPER_PRIVATE_KEY", "not a key");
      expect((await call("Bearer test cron secret")).status).toBe(503);
      expect(mails.map(({ subject }) => subject)).toEqual(["LABx: The draw runner can't run"]);
      expect(JSON.stringify(mails)).not.toContain("not a key");
      const { testKey } = await import("../raffle/keys");
      vi.stubEnv("LABX_KEEPER_PRIVATE_KEY", testKey("runner"));
      expect((await call("Bearer test cron secret")).status).toBe(200);
    }, 15_000);
  });
});
