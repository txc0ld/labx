import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keccak256, toBytes, toHex, type Address, type Hex } from "viem";
import { raffleAbi } from "../lib/chain/abi";
import { createRaffleService } from "../lib/chain/service";
import { memoryPendingJournal, transactionIntent, type PendingIntent } from "../lib/chain/pending-journal";
import { EarlierSendError, NotSentError } from "../lib/chain/submission-errors";
import { startSavedHashCheck } from "../components/workflow/useTransactionOutcomes";
import { createTransactionOutcomes, type OutcomeStorage, type TransactionOutcomes } from "../lib/chain/transaction-outcomes";
import { WalletSession } from "../lib/chain/wallet-session";
import type { RaffleService } from "../lib/chain/ports";
import type { SubmissionCheckpoint, WalletProvider } from "../lib/chain/types";
import { localChain, type LocalChain } from "./fixtures/local-chain";

const run = process.env.RUN_CHAIN_INTEGRATION === "1" ? describe : describe.skip;

type SendParams = {
  from: Address;
  to: Address;
  data: Hex;
  value: Hex;
  chainId: Hex;
  nonce?: Hex;
  maxFeePerGas?: Hex;
  maxPriorityFeePerGas?: Hex;
};

run("buyer sends: fee suggestion, gas pre-check and pending records on isolated Anvil", () => {
  let chain: LocalChain;
  let id: bigint;

  beforeAll(async () => {
    chain = await localChain();
    await chain.write(chain.nft, "mint", [chain.seller, 1n]);
    const block = await chain.client.getBlock();
    const reserve = keccak256(toBytes("pending-send"));
    await chain.write(
      chain.raffle,
      "createRaffle",
      [
        chain.nft.address,
        1n,
        block.timestamp + 3600n,
        reserve,
        reserve,
        "Pending send",
        [{ name: "Entry", priceUsdc: 1_000_000n, bonusEntries: 1, maxSupply: 100 }]
      ],
      chain.seller
    );
    id = (await chain.client.readContract({ address: chain.raffle.address, abi: raffleAbi, functionName: "nextId" })) - 1n;
    await chain.write(chain.nft, "approve", [chain.raffle.address, 1n], chain.seller);
    await chain.write(chain.raffle, "escrow", [id], chain.seller);
    await chain.admit(id);
    const policy = await chain.service.openingPolicy();
    await chain.write(chain.raffle, "openWithPolicy", [id, policy.hash], chain.seller);
    await chain.write(chain.usdc, "mint", [chain.buyer, 100_000_000n]);
  }, 60_000);

  afterAll(() => chain?.close());

  /** A wallet whose eth_sendTransaction is `send`; every other request goes to Anvil. */
  async function wallet(account: Address, send: (params: SendParams) => Promise<unknown>) {
    const requests: SendParams[] = [];
    const provider: WalletProvider = {
      async request({ method, params }) {
        if (method === "eth_chainId") return "0x7a69";
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [account];
        if (method === "wallet_switchEthereumChain") return null;
        if (method === "eth_sendTransaction") {
          const call = params?.[0] as SendParams;
          requests.push(call);
          return send(call);
        }
        return chain.rpc(method, params);
      }
    };
    const session = new WalletSession(provider, 31337);
    await session.connect();
    return { session, requests };
  }
  const broadcast = (params: SendParams) => chain.rpc("eth_sendTransaction", [params]);
  const approval = () => ({ kind: "approveUsdc" as const, id, packId: 0, quantity: 1 });

  async function fresh() {
    const journal = memoryPendingJournal();
    return { journal, service: createRaffleService(chain.client, chain.manifest, journal) as RaffleService };
  }

  it("sends the network's EIP-1559 fee suggestion with the exact reviewed call and nonce", async () => {
    const { service, journal } = await fresh();
    const buyer = await wallet(chain.buyer, broadcast);
    const prepared = await service.prepare({ action: approval(), wallet: buyer.session });
    const nonce = await chain.client.getTransactionCount({ address: chain.buyer, blockTag: "pending" });
    const block = await chain.client.getBlock();
    const transaction = await service.submit({ prepared, wallet: buyer.session });
    expect(buyer.requests).toHaveLength(1);
    const [sent] = buyer.requests;
    expect({ from: sent.from, to: sent.to, data: sent.data, value: sent.value, chainId: sent.chainId, nonce: sent.nonce }).toEqual({
      from: chain.buyer,
      to: prepared.to,
      data: prepared.data,
      value: "0x0",
      chainId: "0x7a69",
      nonce: `0x${nonce.toString(16)}`
    });
    const maxFee = BigInt(sent.maxFeePerGas ?? "0x0"),
      tip = BigInt(sent.maxPriorityFeePerGas ?? "0x0");
    expect(tip).toBeGreaterThanOrEqual(1_000_000n);
    expect(maxFee).toBeGreaterThanOrEqual(tip + (block.baseFeePerGas ?? 0n));
    await chain.mine();
    await chain.mine();
    expect(await service.confirm({ transaction, timeoutMs: 3_000 })).toMatchObject({ kind: "confirmed" });
    expect(journal.read(chain.buyer)).toBeNull();
  });

  it("does not open the wallet or write a pending record when the account cannot pay the network fee", async () => {
    const { service, journal } = await fresh();
    await chain.rpc("anvil_setBalance", [chain.stranger, "0x3e8"]);
    try {
      const poor = await wallet(chain.stranger, broadcast);
      const prepared = await service.prepare({ action: approval(), wallet: poor.session });
      const refused = service.submit({ prepared, wallet: poor.session });
      await expect(refused).rejects.toThrow(/^Your wallet needs about \d+(\.\d+)? ETH for the network fee\.$/);
      await expect(refused).rejects.toMatchObject({ cause: expect.any(NotSentError) });
      expect(poor.requests).toEqual([]);
      expect(journal.read(chain.stranger)).toBeNull();
    } finally {
      await chain.rpc("anvil_setBalance", [chain.stranger, "0x21e19e0c9bab2400000"]);
    }
  });

  it("retires a wallet's own pre-broadcast failure when nothing is pending at its nonce, and says why", async () => {
    const { service, journal } = await fresh();
    const failing = await wallet(chain.buyer, async () => {
      throw {
        code: -32603,
        message: "Internal JSON-RPC error.",
        data: { code: -32000, message: "insufficient funds for gas * price + value" }
      };
    });
    const prepared = await service.prepare({ action: approval(), wallet: failing.session });
    const retired: SubmissionCheckpoint[] = [];
    let written: SubmissionCheckpoint | null = null;
    await expect(
      service.submit({
        prepared,
        wallet: failing.session,
        beforeRequest: checkpoint => {
          written = checkpoint;
        },
        onNotDispatched: checkpoint => {
          retired.push(checkpoint);
        }
      })
    ).rejects.toThrow(new NotSentError("Your wallet doesn't have enough ETH for its network fee. Nothing was sent."));
    expect(failing.requests).toHaveLength(1);
    expect(retired).toEqual([written]);
    expect(journal.read(chain.buyer)).toBeNull();
    // The wallet's own message is proof enough: the next send needs no earlier-request check.
    expect(journal.readCleared(chain.buyer)).toBeNull();
  });

  it("keeps the record when a pre-broadcast-looking failure left a send at its nonce, then clears it once that send is mined", async () => {
    const { service, journal } = await fresh();
    const lying = await wallet(chain.buyer, async params => {
      await broadcast(params);
      throw { code: -32603, message: "Internal JSON-RPC error." };
    });
    const prepared = await service.prepare({ action: approval(), wallet: lying.session });
    await chain.rpc("evm_setAutomine", [false]);
    try {
      await expect(service.submit({ prepared, wallet: lying.session })).rejects.toThrow(/uncertain/);
      const pending = await service.pending({ wallet: lying.session });
      expect(pending).toMatchObject({ hash: null });
      if (!pending) throw new Error("The record was not kept.");
      expect(await service.settlePending({ wallet: lying.session, expected: pending, continueUnsent: true })).toEqual({ kind: "waiting" });
      await chain.mine();
      // One confirmation is not yet a canonical receipt's two.
      expect(await service.settlePending({ wallet: lying.session, expected: pending })).toEqual({ kind: "waiting" });
      await chain.mine();
      expect(await service.settlePending({ wallet: lying.session, expected: pending })).toEqual({ kind: "spent" });
      expect(journal.read(chain.buyer)).toBeNull();
    } finally {
      await chain.rpc("evm_setAutomine", [true]);
    }
  });

  it("keeps a code-only failure whose send reaches LABx's RPC shortly after the error, and no second send can start", async () => {
    const { service, journal } = await fresh();
    await chain.rpc("evm_setAutomine", [false]);
    try {
      // WalletConnect reports any wallet exception as -32000; this wallet's own RPC took the send and it arrives 50 ms later.
      const late = await wallet(chain.buyer, async params => {
        setTimeout(() => {
          void broadcast(params);
        }, 50);
        throw { code: -32000, message: "request failed" };
      });
      const prepared = await service.prepare({ action: approval(), wallet: late.session });
      await expect(service.submit({ prepared, wallet: late.session })).rejects.toThrow(/uncertain/);
      const pending = await service.pending({ wallet: late.session });
      expect(pending).toMatchObject({ hash: null });
      if (!pending) throw new Error("The record was not kept.");
      expect(await chain.client.getTransactionCount({ address: chain.buyer, blockTag: "pending" })).toBe(pending.nonce + 1);
      await expect(
        service.submit({ prepared: await service.prepare({ action: approval(), wallet: late.session }), wallet: late.session })
      ).rejects.toThrow(/unresolved/);
      expect(late.requests).toHaveLength(1);
      expect(await service.settlePending({ wallet: late.session, expected: pending, continueUnsent: true })).toEqual({ kind: "waiting" });
      await chain.mine();
      await chain.mine();
      expect(await service.settlePending({ wallet: late.session, expected: pending })).toEqual({ kind: "spent" });
      expect(journal.read(chain.buyer)).toBeNull();
    } finally {
      await chain.rpc("evm_setAutomine", [true]);
    }
  }, 20_000);

  it("retires a code-only failure only after the pending nonce stays quiet for a few seconds", async () => {
    const { service, journal } = await fresh();
    const failing = await wallet(chain.buyer, async () => {
      throw { code: -32603, message: "Internal error" };
    });
    const prepared = await service.prepare({ action: approval(), wallet: failing.session });
    const started = Date.now();
    await expect(service.submit({ prepared, wallet: failing.session })).rejects.toThrow(
      new NotSentError("Your wallet couldn't send this transaction. Nothing was sent.")
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(3_500);
    expect(journal.read(chain.buyer)).toBeNull();
  }, 20_000);

  it("leaves another tab's record alone when its own wallet fails before broadcast", async () => {
    const { service, journal } = await fresh();
    const other = (nonce: number): PendingIntent => ({
      id: "other-tab-send",
      intentHash: keccak256(toBytes("other-tab")),
      nonce,
      startedBlock: "1",
      hash: null
    });
    const failing = await wallet(chain.buyer, async params => {
      // While this request was open, another tab's record took the nonce.
      journal.write(chain.buyer, other(Number(BigInt(params.nonce ?? "0x0"))));
      throw { code: -32603, data: { message: "insufficient funds for gas * price + value" } };
    });
    const prepared = await service.prepare({ action: approval(), wallet: failing.session });
    await expect(service.submit({ prepared, wallet: failing.session })).rejects.toThrow(/uncertain/);
    expect(journal.read(chain.buyer)?.id).toBe("other-tab-send");
  });

  it("checks and clears its pre-broadcast failure only inside the journal lock", async () => {
    const { service, journal } = await fresh();
    let release!: () => void, failed!: () => void;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const thrown = new Promise<void>(resolve => {
      failed = resolve;
    });
    let otherTab: Promise<void> | null = null;
    const failing = await wallet(chain.buyer, async params => {
      // Another tab holds the journal lock as the wallet fails, then retires this record and writes its own send.
      otherTab = journal.exclusive(chain.buyer, async () => {
        await held;
        journal.write(chain.buyer, {
          id: "other-tab-send",
          intentHash: keccak256(toBytes("other-tab")),
          nonce: Number(BigInt(params.nonce ?? "0x0")),
          startedBlock: "1",
          hash: null
        });
      });
      failed();
      throw { code: -32603, data: { message: "insufficient funds for gas * price + value" } };
    });
    const prepared = await service.prepare({ action: approval(), wallet: failing.session });
    let settled = false;
    const sending = service.submit({ prepared, wallet: failing.session }).finally(() => {
      settled = true;
    });
    await thrown;
    const ours = journal.read(chain.buyer);
    for (let index = 0; index < 10; index++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    expect(journal.read(chain.buyer)).toEqual(ours);
    release();
    await otherTab;
    await expect(sending).rejects.toThrow(/uncertain/);
    expect(journal.read(chain.buyer)?.id).toBe("other-tab-send");
  });

  it("never lets another tab settle a record while this tab's wallet request is open, and keeps the hash it returns", async () => {
    const { service: tabA, journal } = await fresh();
    const tabB = createRaffleService(chain.client, chain.manifest, journal) as RaffleService;
    let approve!: () => void, opened!: () => void;
    const approved = new Promise<void>(resolve => {
      approve = resolve;
    });
    const open = new Promise<void>(resolve => {
      opened = resolve;
    });
    const slow = await wallet(chain.buyer, async params => {
      opened();
      await approved;
      return broadcast(params);
    });
    const prepared = await tabA.prepare({ action: approval(), wallet: slow.session });
    const sending = tabA.submit({ prepared, wallet: slow.session });
    await open;
    const pending = await tabB.pending({ wallet: slow.session });
    if (!pending) throw new Error("The record was not written before the wallet opened.");
    for (let block = 0; block < 26; block++) await chain.mine();
    expect(await tabB.settlePending({ wallet: slow.session, expected: pending, continueUnsent: true })).toEqual({ kind: "waiting" });
    expect(journal.read(chain.buyer)?.id).toBe(pending.id);
    approve();
    const transaction = await sending;
    expect(journal.read(chain.buyer)).toMatchObject({ id: pending.id, hash: transaction.hash });
    await chain.mine();
    await chain.mine();
    expect(await tabA.confirm({ transaction, timeoutMs: 3_000 })).toMatchObject({ kind: "confirmed" });
    expect(journal.read(chain.buyer)).toBeNull();
  }, 20_000);

  it("records the hash a wallet returns after its record was removed, so the send is still tracked", async () => {
    const { service, journal } = await fresh();
    const cleared = await wallet(chain.buyer, async params => {
      journal.remove(chain.buyer);
      return broadcast(params);
    });
    const prepared = await service.prepare({ action: approval(), wallet: cleared.session });
    const transaction = await service.submit({ prepared, wallet: cleared.session });
    expect(journal.read(chain.buyer)).toMatchObject({ hash: transaction.hash });
    await chain.mine();
    await chain.mine();
    expect(await service.confirm({ transaction, timeoutMs: 3_000 })).toMatchObject({ kind: "confirmed" });
    expect(journal.read(chain.buyer)).toBeNull();
  });

  it("keeps an uncertain failure that is not pre-broadcast until the chain or the person settles it", async () => {
    const { service, journal } = await fresh();
    const silent = await wallet(chain.buyer, async () => {
      throw new Error("provider timed out");
    });
    const prepared = await service.prepare({ action: approval(), wallet: silent.session });
    await expect(service.submit({ prepared, wallet: silent.session })).rejects.toThrow(/uncertain/);
    const pending = await service.pending({ wallet: silent.session });
    if (!pending) throw new Error("The record was not kept.");
    expect(await service.settlePending({ wallet: silent.session, expected: pending })).toEqual({ kind: "unsent" });
    expect(journal.read(chain.buyer)?.id).toBe(pending.id);
    expect(await service.settlePending({ wallet: silent.session, expected: pending, continueUnsent: true })).toEqual({ kind: "dropped" });
    expect(journal.read(chain.buyer)).toBeNull();
  });

  it("never settles this tab's own open wallet request from the chain", async () => {
    const { service, journal } = await fresh();
    let reject!: () => void, opened!: () => void;
    const answered = new Promise<never>((_resolve, fail) => {
      reject = () => fail({ code: 4001, message: "User rejected the request." });
    });
    const open = new Promise<void>(resolve => {
      opened = resolve;
    });
    const slow = await wallet(chain.buyer, async () => {
      opened();
      return answered;
    });
    const prepared = await service.prepare({ action: approval(), wallet: slow.session });
    const sending = service.submit({ prepared, wallet: slow.session });
    await open;
    const pending = await service.pending({ wallet: slow.session });
    if (!pending) throw new Error("The record was not written before the wallet opened.");
    expect(await service.settlePending({ wallet: slow.session, expected: pending, continueUnsent: true })).toEqual({ kind: "waiting" });
    expect(journal.read(chain.buyer)?.id).toBe(pending.id);
    reject();
    await expect(sending).rejects.toMatchObject({ code: 4001 });
    expect(journal.read(chain.buyer)).toBeNull();
  });

  /** A plain transfer from `from` at an explicit nonce, as a wallet or another app sends it. */
  const transfer = (from: Address, nonce: number, to: Address = from, value = 0n) =>
    chain.rpc("eth_sendTransaction", [{ from, to, value: toHex(value), gas: "0x5208", nonce: toHex(nonce) }]) as Promise<Hex>;
  const queuedCount = async () => Number(((await chain.rpc("txpool_status")) as { queued: string }).queued);

  it.each([true, false])(
    "keeps the record of a send queued behind a dropped earlier nonce until it is mined and two blocks deep, Continue=%s",
    async continueUnsent => {
      const { service, journal } = await fresh();
      const buyer = await wallet(chain.buyer, broadcast);
      const nonce = await chain.client.getTransactionCount({ address: chain.buyer, blockTag: "pending" });
      await chain.rpc("evm_setAutomine", [false]);
      try {
        // The earlier send drops while the wallet is open; the wallet's send at the next nonce then waits in the node's queue.
        await chain.rpc("anvil_dropTransaction", [await transfer(chain.buyer, nonce)]);
        const queued = await transfer(chain.buyer, nonce + 1, chain.stranger, 1n);
        const record = {
          id: "queued-send",
          nonce: nonce + 1,
          startedBlock: (await chain.client.getBlockNumber()).toString(),
          hash: null,
          intentHash: transactionIntent({ to: chain.stranger, data: "0x", value: 1n })
        };
        journal.write(chain.buyer, record);
        expect(await chain.client.getTransactionCount({ address: chain.buyer, blockTag: "latest" })).toBe(nonce);
        expect(await chain.client.getTransactionCount({ address: chain.buyer, blockTag: "pending" })).toBe(nonce);
        expect(await queuedCount()).toBe(1);
        if (!continueUnsent) await chain.rpc("anvil_mine", ["0x19"]);
        expect(await service.settlePending({ wallet: buyer.session, expected: record, continueUnsent })).toEqual({ kind: "waiting" });
        expect(journal.read(chain.buyer)?.id).toBe("queued-send");
        // Filling the gap mines the queued send, which the record still guards.
        await transfer(chain.buyer, nonce);
        await chain.mine();
        expect((await chain.client.getTransactionReceipt({ hash: queued })).status).toBe("success");
        expect(await service.settlePending({ wallet: buyer.session, expected: record })).toEqual({ kind: "waiting" });
        await chain.mine();
        expect(await service.settlePending({ wallet: buyer.session, expected: record })).toEqual({ kind: "spent" });
        expect(journal.read(chain.buyer)).toBeNull();
      } finally {
        await chain.rpc("evm_setAutomine", [true]);
      }
    }
  );

  it("keeps the record after a pre-broadcast-looking failure when an earlier nonce dropped and the send waits queued", async () => {
    const { service, journal } = await fresh();
    const nonce = await chain.client.getTransactionCount({ address: chain.buyer, blockTag: "pending" });
    await chain.rpc("evm_setAutomine", [false]);
    try {
      const earlier = await transfer(chain.buyer, nonce);
      let queued: Hex | null = null;
      // While the wallet is open the earlier send drops. The wallet's RPC still takes this send, then the wallet reports a fee error.
      const failing = await wallet(chain.buyer, async params => {
        await chain.rpc("anvil_dropTransaction", [earlier]);
        queued = (await broadcast(params)) as Hex;
        throw {
          code: -32603,
          message: "Internal JSON-RPC error.",
          data: { code: -32000, message: "insufficient funds for gas * price + value" }
        };
      });
      const prepared = await service.prepare({ action: approval(), wallet: failing.session });
      await expect(service.submit({ prepared, wallet: failing.session })).rejects.toThrow(/uncertain/);
      expect(failing.requests.map(request => request.nonce)).toEqual([toHex(nonce + 1)]);
      expect(await queuedCount()).toBe(1);
      const pending = await service.pending({ wallet: failing.session });
      expect(pending).toMatchObject({ nonce: nonce + 1, hash: null });
      if (!pending || !queued) throw new Error("The record was not kept.");
      expect(await service.settlePending({ wallet: failing.session, expected: pending, continueUnsent: true })).toEqual({
        kind: "waiting"
      });
      await transfer(chain.buyer, nonce);
      await chain.mine();
      expect((await chain.client.getTransactionReceipt({ hash: queued })).status).toBe("success");
      await chain.mine();
      expect(await service.settlePending({ wallet: failing.session, expected: pending })).toEqual({ kind: "spent" });
      expect(journal.read(chain.buyer)).toBeNull();
    } finally {
      await chain.rpc("evm_setAutomine", [true]);
    }
  });

  it("clears a record whose nonce was mined only once the send has a canonical receipt's two confirmations", async () => {
    const { service, journal } = await fresh();
    const stranger = await wallet(chain.stranger, broadcast);
    const nonce = await chain.client.getTransactionCount({ address: chain.stranger });
    const record = {
      id: "mined-once",
      nonce,
      startedBlock: (await chain.client.getBlockNumber()).toString(),
      hash: null,
      intentHash: transactionIntent({ to: chain.stranger, data: "0x", value: 0n })
    };
    journal.write(chain.stranger, record);
    const tx = await transfer(chain.stranger, nonce);
    await chain.client.waitForTransactionReceipt({ hash: tx });
    expect(await service.inspectOutcome({ hash: tx, account: chain.stranger })).toMatchObject({ kind: "pending", reason: "confirmations" });
    expect(await service.settlePending({ wallet: stranger.session, expected: record })).toEqual({ kind: "waiting" });
    expect(journal.read(chain.stranger)?.id).toBe("mined-once");
    await chain.mine();
    expect(await service.inspectOutcome({ hash: tx, account: chain.stranger })).toMatchObject({ kind: "confirmed" });
    expect(await service.settlePending({ wallet: stranger.session, expected: record })).toEqual({ kind: "spent" });
    expect(journal.read(chain.stranger)).toBeNull();
  });

  it("retires a dropped saved hash's outcome checkpoint with its record, so a reload can buy", async () => {
    const { service, journal } = await fresh();
    const buyer = await wallet(chain.buyer, broadcast);
    const nonce = await chain.client.getTransactionCount({ address: chain.buyer, blockTag: "pending" });
    await chain.rpc("evm_setAutomine", [false]);
    let dropped: Hex;
    try {
      dropped = await transfer(chain.buyer, nonce);
      await chain.rpc("anvil_dropTransaction", [dropped]);
    } finally {
      await chain.rpc("evm_setAutomine", [true]);
    }
    const record = {
      id: "dropped-saved",
      nonce,
      startedBlock: (await chain.client.getBlockNumber()).toString(),
      hash: dropped,
      intentHash: transactionIntent({ to: chain.buyer, data: "0x", value: 0n })
    };
    journal.write(chain.buyer, record);
    const prefix = `labx:outcome:v1:${chain.manifest.chainId}:${chain.manifest.address.toLowerCase()}:${chain.manifest.runtimeCodeHash.toLowerCase()}:${chain.buyer.toLowerCase()}:`;
    const unrelated = keccak256(toBytes("unrelated-outcome"));
    const map = new Map([
      [`${prefix}${dropped.toLowerCase()}`, dropped.toLowerCase()],
      [`${prefix}${unrelated}`, unrelated]
    ]);
    const storage: OutcomeStorage = {
      get length() {
        return map.size;
      },
      key: index => [...map.keys()][index] ?? null,
      getItem: key => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, value);
      },
      removeItem: key => {
        map.delete(key);
      }
    };
    const kinds = (owner: ReturnType<typeof createTransactionOutcomes>) =>
      owner.getSnapshot(chain.buyer).map(item => `${item.kind}:${"hash" in item ? item.hash.toLowerCase() : ""}`);
    const tab = createTransactionOutcomes(service, () => storage);
    await tab.recover(chain.buyer);
    expect(kinds(tab)).toEqual([`unverified:${dropped.toLowerCase()}`, `unverified:${unrelated}`]);
    await chain.rpc("anvil_mine", ["0x19"]);
    expect(await tab.settlePending({ wallet: buyer.session, expected: record })).toEqual({ kind: "dropped" });
    expect(journal.read(chain.buyer)).toBeNull();
    expect([...map.keys()]).toEqual([`${prefix}${unrelated}`]);
    expect(kinds(tab)).toEqual([`unverified:${unrelated}`]);
    const reloaded = createTransactionOutcomes(service, () => storage);
    await reloaded.recover(chain.buyer);
    expect(kinds(reloaded)).toEqual([`unverified:${unrelated}`]);
  });

  /** A wallet that keeps its first request open and reports `failure` for it; later requests broadcast normally. */
  async function staleFirst(failure: unknown) {
    const state: { stale: SendParams | null } = { stale: null };
    const buyer = await wallet(chain.buyer, async params => {
      if (state.stale) return broadcast(params);
      state.stale = params;
      throw failure;
    });
    return { ...buyer, state };
  }
  const earlier = "Your wallet sent an earlier LABx request. Check the page before trying again.";
  const quantity = (count: number) => ({ kind: "approveUsdc" as const, id, packId: 0, quantity: count });

  it("stops the next send before the wallet when a request cleared by Continue lands first, then sends on the next click", async () => {
    const { service, journal } = await fresh();
    const buyer = await staleFirst(new Error("provider timed out"));
    await expect(
      service.submit({ prepared: await service.prepare({ action: approval(), wallet: buyer.session }), wallet: buyer.session })
    ).rejects.toThrow(/uncertain/);
    const pending = await service.pending({ wallet: buyer.session });
    if (!pending) throw new Error("The record was not kept.");
    const startedBlock = journal.read(chain.buyer)?.startedBlock;
    expect(await service.settlePending({ wallet: buyer.session, expected: pending, continueUnsent: true })).toEqual({ kind: "dropped" });
    expect(journal.readCleared(chain.buyer)).toEqual({ nonce: pending.nonce, startedBlock });
    // The person still approves the old request in the wallet, and it is mined at its nonce.
    if (!buyer.state.stale) throw new Error("The wallet never saw the first request.");
    await chain.client.waitForTransactionReceipt({ hash: (await broadcast(buyer.state.stale)) as Hex });
    const retry = service.submit({ prepared: await service.prepare({ action: approval(), wallet: buyer.session }), wallet: buyer.session });
    await expect(retry).rejects.toThrow(earlier);
    await expect(retry).rejects.toMatchObject({ cause: expect.any(EarlierSendError) });
    expect(buyer.requests).toHaveLength(1);
    expect(journal.read(chain.buyer)).toBeNull();
    expect(journal.readCleared(chain.buyer)).toBeNull();
    const transaction = await service.submit({
      prepared: await service.prepare({ action: approval(), wallet: buyer.session }),
      wallet: buyer.session
    });
    expect(buyer.requests.map(request => request.nonce)).toEqual([toHex(pending.nonce), toHex(pending.nonce + 1)]);
    await chain.mine();
    await chain.mine();
    expect(await service.confirm({ transaction, timeoutMs: 3_000 })).toMatchObject({ kind: "confirmed" });
  });

  it("sends at the same nonce after Continue, and reports the old request as a replacement when it lands instead", async () => {
    const { service, journal } = await fresh();
    const buyer = await staleFirst(new Error("provider timed out"));
    await expect(
      service.submit({ prepared: await service.prepare({ action: quantity(1), wallet: buyer.session }), wallet: buyer.session })
    ).rejects.toThrow(/uncertain/);
    const pending = await service.pending({ wallet: buyer.session });
    if (!pending) throw new Error("The record was not kept.");
    expect(await service.settlePending({ wallet: buyer.session, expected: pending, continueUnsent: true })).toEqual({ kind: "dropped" });
    await chain.rpc("evm_setAutomine", [false]);
    try {
      const transaction = await service.submit({
        prepared: await service.prepare({ action: quantity(2), wallet: buyer.session }),
        wallet: buyer.session
      });
      expect(buyer.requests.map(request => request.nonce)).toEqual([toHex(pending.nonce), toHex(pending.nonce)]);
      // The page watches the new send. The old request is approved after all, with a higher fee, and takes the nonce first.
      const watching = service.confirm({ transaction, timeoutMs: 15_000 });
      await new Promise(resolve => setTimeout(resolve, 1_000));
      const stale = buyer.state.stale;
      if (!stale?.maxFeePerGas || !stale.maxPriorityFeePerGas) throw new Error("The wallet never saw the first request's fees.");
      await broadcast({
        ...stale,
        maxFeePerGas: toHex(BigInt(stale.maxFeePerGas) * 3n),
        maxPriorityFeePerGas: toHex(BigInt(stale.maxPriorityFeePerGas) * 3n)
      });
      // New blocks keep arriving, as on a live network, so the watch sees the replacement and its confirmations.
      const blocks = setInterval(() => {
        void chain.mine();
      }, 500);
      try {
        expect(await watching).toMatchObject({ kind: "replaced" });
      } finally {
        clearInterval(blocks);
      }
      expect(journal.read(chain.buyer)).toBeNull();
      expect(journal.readCleared(chain.buyer)).toBeNull();
    } finally {
      await chain.rpc("evm_setAutomine", [true]);
    }
  }, 20_000);

  it("after a code-only failure is retired, a send the wallet's own RPC delivers later stops the retry before the wallet", async () => {
    const { service, journal } = await fresh();
    const buyer = await staleFirst({ code: -32603, message: "Internal error" });
    await expect(
      service.submit({ prepared: await service.prepare({ action: approval(), wallet: buyer.session }), wallet: buyer.session })
    ).rejects.toThrow(new NotSentError("Your wallet couldn't send this transaction. Nothing was sent."));
    const cleared = journal.readCleared(chain.buyer);
    expect(cleared).toMatchObject({ nonce: await chain.client.getTransactionCount({ address: chain.buyer, blockTag: "pending" }) });
    if (!buyer.state.stale || !cleared) throw new Error("The wallet never saw the first request.");
    await chain.rpc("evm_setAutomine", [false]);
    try {
      // The send reaches LABx's RPC after the retirement and waits to be mined: the retry stops and the check stays.
      await broadcast(buyer.state.stale);
      await expect(
        service.submit({ prepared: await service.prepare({ action: approval(), wallet: buyer.session }), wallet: buyer.session })
      ).rejects.toThrow(earlier);
      expect(journal.readCleared(chain.buyer)).toEqual(cleared);
      await chain.mine();
      await expect(
        service.submit({ prepared: await service.prepare({ action: approval(), wallet: buyer.session }), wallet: buyer.session })
      ).rejects.toThrow(earlier);
      expect(journal.readCleared(chain.buyer)).toBeNull();
      expect(buyer.requests).toHaveLength(1);
    } finally {
      await chain.rpc("evm_setAutomine", [true]);
    }
    await service.submit({ prepared: await service.prepare({ action: approval(), wallet: buyer.session }), wallet: buyer.session });
    expect(buyer.requests.map(request => request.nonce)).toEqual([toHex(cleared.nonce), toHex(cleared.nonce + 1)]);
  }, 20_000);

  /** A page's automatic check of the journal's saved hash (useSavedHashCheck), run until it reports. */
  function savedHashCheck(owner: TransactionOutcomes, service: RaffleService, session: WalletSession, hash: Hex) {
    return new Promise<"attention" | "settled" | "replaced">(resolve => {
      const run = { stop: undefined as (() => void) | undefined, done: false };
      const report = (status: "attention" | "settled" | "replaced") => {
        run.done = true;
        run.stop?.();
        resolve(status);
      };
      run.stop = startSavedHashCheck({
        owner,
        service,
        wallet: session,
        account: chain.buyer,
        hash,
        onAttention: () => report("attention"),
        onSettled: replaced => report(replaced ? "replaced" : "settled"),
        visibility: { visible: () => true, onVisible: () => () => {} }
      });
      if (run.done) run.stop();
    });
  }

  it("stops the next send before the wallet after another tab retires its row of a saved hash cleared as dropped", async () => {
    const { service, journal } = await fresh();
    const buyer = await wallet(chain.buyer, broadcast);
    const map = new Map<string, string>();
    const storage: OutcomeStorage = {
      get length() {
        return map.size;
      },
      key: index => [...map.keys()][index] ?? null,
      getItem: key => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, value);
      },
      removeItem: key => {
        map.delete(key);
      }
    };
    await chain.rpc("evm_setAutomine", [false]);
    try {
      const sent = await service.submit({
        prepared: await service.prepare({ action: approval(), wallet: buyer.session }),
        wallet: buyer.session
      });
      const record = journal.read(chain.buyer);
      if (!record?.hash) throw new Error("The send's hash was not saved.");
      // The page saved the send's outcome checkpoint, and two tabs recovered it while it waited in the pool.
      map.set(
        `labx:outcome:v1:${chain.manifest.chainId}:${chain.manifest.address.toLowerCase()}:${chain.manifest.runtimeCodeHash.toLowerCase()}:${chain.buyer.toLowerCase()}:${sent.hash.toLowerCase()}`,
        sent.hash.toLowerCase()
      );
      const tabA = createTransactionOutcomes(service, () => storage),
        tabB = createTransactionOutcomes(service, () => storage);
      await tabA.recover(chain.buyer);
      await tabB.recover(chain.buyer);
      expect(tabB.getSnapshot(chain.buyer).map(item => item.kind)).toEqual(["unverified"]);
      // LABx's node drops it and 26 blocks pass with nothing at its nonce, so tab A's check clears the record as dropped.
      await chain.rpc("anvil_dropTransaction", [sent.hash]);
      await chain.rpc("anvil_mine", ["0x1a"]);
      expect(await savedHashCheck(tabA, service, buyer.session, sent.hash)).toBe("replaced");
      expect(journal.readCleared(chain.buyer)).toEqual({ nonce: record.nonce, startedBlock: record.startedBlock });
      // The wallet then broadcasts its speed-up of the same approval, mined two deep, and tab B's check retires its row.
      const [first] = buyer.requests;
      await broadcast({
        ...first,
        nonce: toHex(record.nonce),
        maxFeePerGas: toHex(BigInt(first.maxFeePerGas ?? "0x0") * 3n),
        maxPriorityFeePerGas: toHex(BigInt(first.maxPriorityFeePerGas ?? "0x0") * 3n)
      });
      await chain.mine();
      await chain.mine();
      const tabBCheck = await savedHashCheck(tabB, service, buyer.session, sent.hash);
      // The buyer presses the button again in either tab: the send stops before the wallet, so the page can show what landed.
      const retry = await service
        .submit({ prepared: await service.prepare({ action: approval(), wallet: buyer.session }), wallet: buyer.session })
        .then(
          () => null,
          (error: unknown) => error
        );
      expect({
        tabBCheck,
        tabB: tabB.getSnapshot(chain.buyer),
        stopped: retry instanceof Error && retry.cause instanceof EarlierSendError ? retry.message : retry,
        walletRequests: buyer.requests.length
      }).toEqual({ tabBCheck: "replaced", tabB: [], stopped: earlier, walletRequests: 1 });
    } finally {
      await chain.rpc("evm_setAutomine", [true]);
      await chain.mine();
    }
  }, 60_000);

  /** A wallet that first sends a transfer of its own, which LABx can't know about, then sends LABx's request at the next nonce. */
  async function ownNonceWallet() {
    return wallet(chain.buyer, async params => {
      const own = BigInt(params.nonce ?? "0x0");
      await transfer(chain.buyer, Number(own));
      return broadcast({ ...params, nonce: toHex(own + 1n) });
    });
  }

  it.each([true, false])(
    "moves the record to the nonce a wallet chose for its returned hash, so it settles when that hash mines (watched: %s)",
    async watched => {
      const { service, journal } = await fresh();
      const buyer = await ownNonceWallet();
      const nonce = await chain.client.getTransactionCount({ address: chain.buyer, blockTag: "pending" });
      const transaction = await service.submit({
        prepared: await service.prepare({ action: approval(), wallet: buyer.session }),
        wallet: buyer.session
      });
      expect(journal.read(chain.buyer)).toMatchObject({ nonce, hash: transaction.hash });
      await chain.mine();
      await chain.mine();
      const confirmed = await service.confirm({ transaction, timeoutMs: 3_000, ...(watched ? { beforeJournalWatch: () => {} } : {}) });
      expect(confirmed).toMatchObject({ kind: "confirmed", receipt: { nonce: nonce + 1 } });
      expect(journal.read(chain.buyer)).toBeNull();
    }
  );

  it("after a reload, checks a saved hash that a wallet sent at its own nonce and clears the record", async () => {
    const { service, journal } = await fresh();
    const buyer = await ownNonceWallet();
    const nonce = await chain.client.getTransactionCount({ address: chain.buyer, blockTag: "pending" });
    const transaction = await service.submit({
      prepared: await service.prepare({ action: approval(), wallet: buyer.session }),
      wallet: buyer.session
    });
    await chain.mine();
    await chain.mine();
    const reloaded = createRaffleService(chain.client, chain.manifest, journal) as RaffleService;
    const pending = await reloaded.pending({ wallet: buyer.session });
    expect(pending).toEqual({ id: expect.any(String), hash: transaction.hash, nonce });
    const resumed = await reloaded.resume({ hash: transaction.hash, wallet: buyer.session, expectedJournal: pending ?? undefined });
    expect(resumed?.hash).toBe(transaction.hash);
    expect(journal.read(chain.buyer)).toMatchObject({ nonce: nonce + 1, hash: transaction.hash });
    if (!resumed) throw new Error("The saved hash was not resumed.");
    expect(await reloaded.confirm({ transaction: resumed, timeoutMs: 3_000 })).toMatchObject({ kind: "confirmed" });
    expect(journal.read(chain.buyer)).toBeNull();
  });

  it("still refuses a pasted hash at another nonce than the record's", async () => {
    const { service, journal } = await fresh();
    const silent = await wallet(chain.buyer, async () => {
      throw new Error("provider timed out");
    });
    await expect(
      service.submit({ prepared: await service.prepare({ action: approval(), wallet: silent.session }), wallet: silent.session })
    ).rejects.toThrow(/uncertain/);
    const pending = await service.pending({ wallet: silent.session });
    if (!pending) throw new Error("The record was not kept.");
    const other = await transfer(chain.buyer, pending.nonce);
    await chain.client.waitForTransactionReceipt({ hash: other });
    const later = await transfer(chain.buyer, pending.nonce + 1);
    await chain.client.waitForTransactionReceipt({ hash: later });
    await expect(service.resume({ hash: later, wallet: silent.session, expectedJournal: pending })).rejects.toThrow(/unrelated/);
    expect(journal.read(chain.buyer)).toMatchObject({ nonce: pending.nonce, hash: null });
  });
});
