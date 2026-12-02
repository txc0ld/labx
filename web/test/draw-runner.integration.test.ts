import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionData,
  maxUint256,
  parseAbi,
  parseEther,
  parseGwei,
  toHex,
  type Address,
  type Hex
} from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { localChain, type LocalChain } from "./fixtures/local-chain";
import { raffleAbi } from "../lib/chain/abi";
import { serverWorkflow } from "../lib/chain/server";
import { createDrawChain, SAFE_SENTINEL } from "../lib/draw-runner/chain";
import { createDrawCronHandler } from "../lib/draw-runner/http";
import { GAS_CAP, LEASE_BUCKET_MS, RUN_MS, runDraw } from "../lib/draw-runner/run";
import { activeStore, MemoryStore } from "../lib/store";
import { createReserve, readReserveRecord } from "../lib/reserve";
import { PUBLISHED_TERMS_HASH } from "../lib/published-terms";
import { STANDARD_MEMBERSHIP_TIERS } from "../lib/membership-tiers";
import type { DraftInput, WorkflowAction } from "../lib/chain/types";
import type { WalletSessionPort } from "../lib/chain/ports";
import { GET } from "../app/api/cron/draw/route";

// Anvil's public test mnemonic. Index 0 is the fixture owner; index 5 is unused by the fixture.
const anvilMnemonic = "test test test test test test test test test test test junk";
function anvilKey(index: number): Hex {
  const key = mnemonicToAccount(anvilMnemonic, { addressIndex: index }).getHdKey().privateKey;
  if (!key) throw new Error("Anvil key missing.");
  return toHex(key);
}
const runner = mnemonicToAccount(anvilMnemonic, { addressIndex: 5 }).address;
const secret = "draw-runner-integration-secret";
const PRIVILEGED = "The draw runner key must not belong to the LABx owner, a Safe signer or the treasury.";
const UNCHECKED = "The draw runner could not check the deployment.";

/** Runtime code that answers getOwners() and getModulesPaginated(address,uint256) with fixed lists, as a Safe does. */
function safeStub(owners: readonly Address[], modules: readonly Address[] = [], next: Address = SAFE_SENTINEL): Hex {
  const answers = [
    encodeAbiParameters([{ type: "address[]" }], [owners]),
    encodeAbiParameters([{ type: "address[]" }, { type: "address" }], [modules, next])
  ];
  const word = (value: number) => value.toString(16).padStart(4, "0");
  const [ownersLength, modulesLength] = answers.map(answer => (answer.length - 2) / 2);
  const body = 0x3b;
  const copyAndReturn = (length: number, offset: number) => `5b61${word(length)}8061${word(offset)}6000396000f3`;
  // Dispatch on the selector to 0x1f (getOwners) or 0x2d (getModulesPaginated); revert otherwise. Answers start at 0x3b.
  const code =
    "0x60003560e01c8063a0e67e2b1461001f5763cc2f84521461002d57600080fd" +
    copyAndReturn(ownersLength, body) +
    copyAndReturn(modulesLength, body + ownersLength) +
    answers.map(answer => answer.slice(2)).join("");
  return code as Hex;
}

/** Runtime code that reverts every call with `data`. */
function revertWith(data: Hex): Hex {
  const length = ((data.length - 2) / 2).toString(16).padStart(4, "0");
  return `0x61${length}8061000d6000396000fd${data.slice(2)}`;
}

type Item = { id: string; action: string; hash: Hex | null; outcome: string; error: string | null };
type Body = { ok: boolean; status?: string; runner?: Address; sends?: number; items?: Item[]; error?: string };

const run = process.env.RUN_DRAW_RUNNER_INTEGRATION === "1" ? describe : describe.skip;
run("draw runner on a local chain", () => {
  let chain: LocalChain;
  let seller: WalletSessionPort;
  let offset = 0;
  const realNow = Date.now.bind(Date);

  beforeAll(async () => {
    chain = await localChain();
    seller = chain.wallet(chain.seller).session;
    await seller.connect();
    await chain.write(chain.usdc, "mint", [chain.buyer, 100_000_000_000n]);
    await chain.write(chain.usdc, "approve", [chain.raffle.address, maxUint256], chain.buyer);
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("LABX_STORE", "memory");
    vi.stubEnv("CRON_SECRET", secret);
    vi.stubEnv("LABX_KEEPER_PRIVATE_KEY", anvilKey(5));
    vi.stubEnv("NEXT_PUBLIC_LOCAL_RPC_URL", chain.url);
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "http://127.0.0.1:3113");
    vi.stubEnv(
      "NEXT_PUBLIC_LOCAL_RAFFLE_MANIFEST",
      JSON.stringify({
        ...chain.manifest,
        deploymentBlock: chain.manifest.deploymentBlock.toString(),
        expectedPolicy: {
          ...chain.manifest.expectedPolicy,
          subscriptionId: chain.manifest.expectedPolicy.subscriptionId.toString(),
          minBuyerFeeUsdc: chain.manifest.expectedPolicy.minBuyerFeeUsdc.toString()
        }
      })
    );
    // Each run starts two five-minute lease buckets later, so it never shares a lease with the run before it.
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
  }, 60_000);
  afterAll(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    chain?.close();
  });

  async function invoke(handler: (request: Request) => Promise<Response> = GET): Promise<{ status: number; body: Body }> {
    offset += 600_000;
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const response = await handler(
        new Request("http://127.0.0.1:3113/api/cron/draw", { headers: { Authorization: `Bearer ${secret}` } })
      );
      const body = await response.json();
      const output = `${JSON.stringify(body)}\n${JSON.stringify(logged.mock.calls)}`.toLowerCase();
      expect(output).not.toContain(process.env.LABX_KEEPER_PRIVATE_KEY!.slice(2).toLowerCase());
      expect(output).not.toContain(secret);
      return { status: response.status, body };
    } finally {
      logged.mockRestore();
    }
  }
  async function act(action: WorkflowAction) {
    const prepared = await chain.service.prepare({ action, wallet: seller });
    const transaction = await chain.service.submit({ prepared, wallet: seller });
    await chain.client.waitForTransactionReceipt({ hash: transaction.hash });
    await chain.mine();
    expect((await chain.service.confirm({ transaction, timeoutMs: 3000 })).kind).toBe("confirmed");
  }
  async function listed(tokenId: bigint, lots: number) {
    await chain.write(chain.nft, "mint", [chain.seller, tokenId]);
    const store = new MemoryStore();
    const commitment = await createReserve(store, {
      nft: chain.nft.address,
      tokenId: String(tokenId),
      seller: chain.seller,
      publicSummary: "The escrowed token is the prize.",
      privateCommitment: `Runner fixture ${tokenId}`,
      chainId: 31337n,
      labx: chain.raffle.address
    });
    const reveal = await readReserveRecord(store, commitment.commit);
    const latest = await chain.client.getBlock();
    const draft: DraftInput = {
      nft: chain.nft.address,
      tokenId,
      title: `Runner ${tokenId}`,
      salesEnd: latest.timestamp + 1000n,
      reserveNonce: commitment.nonce,
      reserveCommit: commitment.commit,
      packs: STANDARD_MEMBERSHIP_TIERS.map((name, index) => ({
        name,
        priceUsdc: 5_000_000n + BigInt(index) * 1_000_000n,
        bonusEntries: 1 + index,
        maxSupply: 500
      }))
    };
    const id = await chain.client.readContract({ address: chain.raffle.address, abi: raffleAbi, functionName: "nextId" });
    await act({ kind: "createDraft", draft });
    await act({ kind: "approvePrize", id });
    await act({ kind: "escrow", id });
    await chain.admit(id);
    await act({ kind: "open", id, expectedPolicyHash: (await chain.service.openingPolicy()).hash });
    for (let index = 0; index < lots; index++)
      await chain.write(chain.raffle, "buyPack", [id, index % 5, 1, PUBLISHED_TERMS_HASH], chain.buyer);
    return { id, salesEnd: draft.salesEnd, reveal };
  }
  const phase = async (id: bigint) => (await chain.service.readRaffle({ id })).raffle.phase;
  const outcomes = (items: Item[], ids: bigint[] = []) =>
    items
      .filter(item => !ids.length || ids.map(String).includes(item.id))
      .map(item => `${item.id}:${item.action}:${item.outcome}:${item.error}`);
  async function isolated(work: () => Promise<void>) {
    const saved = await chain.rpc("evm_snapshot");
    try {
      await work();
    } finally {
      await chain.rpc("evm_revert", [saved]);
    }
  }
  const runnerNonce = () => chain.client.getTransactionCount({ address: runner });
  async function expectRunnerCalls(items: Item[]) {
    for (const item of items) {
      const transaction = await chain.client.getTransaction({ hash: item.hash! });
      expect(transaction.from.toLowerCase()).toBe(runner.toLowerCase());
      expect(transaction.to?.toLowerCase()).toBe(chain.raffle.address.toLowerCase());
      expect(transaction.value).toBe(0n);
      expect(decodeFunctionData({ abi: raffleAbi, data: transaction.input }).functionName).toBe(item.action);
    }
  }

  let first: Awaited<ReturnType<typeof listed>>;
  const measured: string[] = [];
  /** What the runner's own slots record for `nonce`, in slot order up to the first empty slot. */
  async function recorded(store: MemoryStore, nonce: number) {
    const sends: { hash: Hex; maxFeePerGas: string; maxPriorityFeePerGas: string }[] = [];
    for (let slot = 1; ; slot++) {
      const value = await store.get(`draw-runner:send:${runner.toLowerCase()}:${nonce}:${slot}`);
      if (value === null) return sends;
      sends.push(JSON.parse(value));
    }
  }
  /** Runs the runner once with a close that stays pending, then calls `then` with its record and a second run at higher fees. */
  async function stuckClose(
    then: (saved: { nonce: number; sends: { hash: Hex }[] }, rerun: () => ReturnType<typeof runDraw>, store: MemoryStore) => Promise<void>
  ) {
    await isolated(async () => {
      const raffle = await listed(500n, 1);
      await chain.warp(raffle.salesEnd);
      const drawChain = createDrawChain({ client: chain.client, manifest: chain.manifest, account: privateKeyToAccount(anvilKey(5)) });
      const store = new MemoryStore();
      drawChain.quote = async () => ({ gasLimit: 100_000n, maxFeePerGas: parseGwei("2"), maxPriorityFeePerGas: parseGwei("1") });
      drawChain.wait = async () => {
        throw new Error("still pending");
      };
      const start = realNow();
      await chain.rpc("evm_setAutomine", [false]);
      try {
        const nonce = await runnerNonce();
        expect((await runDraw({ chain: drawChain, store, now: () => start, deadline: start + RUN_MS })).sends).toBe(1);
        const saved = { nonce, sends: await recorded(store, nonce) };
        expect(saved.sends).toHaveLength(1);
        drawChain.quote = async () => ({ gasLimit: 100_000n, maxFeePerGas: parseGwei("20"), maxPriorityFeePerGas: parseGwei("3") });
        // Two buckets on, so the second run never shares a lease bucket with the first.
        const next = start + 2 * LEASE_BUCKET_MS;
        await then(saved, () => runDraw({ chain: drawChain, store, now: () => next, deadline: next + RUN_MS }), store);
      } finally {
        await chain.rpc("evm_setAutomine", [true]);
      }
    });
  }

  it("replaces its own close at the same nonce once fees rise past it", async () => {
    await stuckClose(async (saved, rerun, store) => {
      expect(await rerun()).toMatchObject({ sends: 1 });
      const replacement = await recorded(store, saved.nonce);
      expect(replacement).toMatchObject([saved.sends[0], { maxFeePerGas: parseGwei("20").toString() }]);
      expect(replacement[1].hash).not.toBe(saved.sends[0].hash);
      const sent = await chain.client.getTransaction({ hash: replacement[1].hash });
      expect(sent.nonce).toBe(saved.nonce);
      expect(decodeFunctionData({ abi: raffleAbi, data: sent.input }).functionName).toBe("close");
    });
  }, 30_000);

  it("waits instead of replacing a transaction that took its close's place, such as an operator's cancellation", async () => {
    await stuckClose(async (saved, rerun, store) => {
      await chain.rpc("eth_sendTransaction", [
        {
          from: runner,
          to: runner,
          value: "0x0",
          nonce: toHex(saved.nonce),
          gas: "0x5208",
          maxFeePerGas: toHex(parseGwei("4")),
          maxPriorityFeePerGas: toHex(parseGwei("2"))
        }
      ]);
      expect(await rerun()).toMatchObject({ ok: false, status: "pending-transaction", sends: 0 });
      expect(await recorded(store, saved.nonce)).toEqual(saved.sends);
    });
  }, 30_000);

  it("leaves an open raffle alone until its sales deadline, then closes, counts in batches and starts the draw", async () => {
    first = await listed(1n, 101);
    const early = await invoke();
    expect(early).toEqual({ status: 200, body: { ok: true, status: "complete", runner, sends: 0, items: [], nextCursor: "1" } });

    await chain.warp(first.salesEnd);
    const before = await runnerNonce();
    const started = await invoke();
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ ok: true, status: "complete", runner, sends: 4 });
    expect(started.body.items!.map(item => `${item.id}:${item.action}:${item.outcome}`)).toEqual([
      "1:close:succeeded",
      "1:snapshot:succeeded",
      "1:snapshot:succeeded",
      "1:requestRandomness:succeeded"
    ]);
    await expectRunnerCalls(started.body.items!);
    for (const item of started.body.items!) {
      const { gasUsed } = await chain.client.getTransactionReceipt({ hash: item.hash! });
      measured.push(`${item.action}:${gasUsed}`);
      expect((gasUsed * 6n) / 5n).toBeLessThan(GAS_CAP[item.action as keyof typeof GAS_CAP]);
    }
    expect(await runnerNonce()).toBe(before + 4);
    expect(await phase(first.id)).toBe(3);
    const snapshot = await chain.service.readRaffle({ id: first.id });
    expect(snapshot.raffle.snapshotted).toBe(true);
    expect(snapshot.raffle.lotCursor).toBe(101n);

    const idle = await invoke();
    expect(idle.body).toMatchObject({ ok: true, status: "complete", sends: 0, items: [] });
  }, 120_000);

  it("waits for the seller to confirm the draw, then finishes the raffle", async () => {
    const drawing = await chain.service.readRaffle({ id: first.id });
    await chain.write(chain.vrf, "fulfill", [chain.raffle.address, drawing.raffle.vrfRequestId, 4n]);
    expect(await phase(first.id)).toBe(4);
    const waiting = await invoke();
    expect(waiting.body).toMatchObject({ ok: true, status: "complete", sends: 0, items: [] });

    await act({
      kind: "reveal",
      id: first.id,
      publicHash: first.reveal.publicHash,
      privateHash: first.reveal.privateHash,
      salt: first.reveal.salt
    });
    const settled = await invoke();
    expect(settled.body).toMatchObject({ ok: true, status: "complete", sends: 1 });
    expect(settled.body.items!.map(item => `${item.id}:${item.action}:${item.outcome}`)).toEqual(["1:settle:succeeded"]);
    await expectRunnerCalls(settled.body.items!);
    const { gasUsed } = await chain.client.getTransactionReceipt({ hash: settled.body.items![0].hash! });
    measured.push(`settle:${gasUsed}`);
    expect((gasUsed * 6n) / 5n).toBeLessThan(GAS_CAP.settle);
    console.log(`draw runner gas used: ${measured.join(", ")}`);
    expect(await phase(first.id)).toBe(5);
  }, 60_000);

  it("skips a step a stranger already took and sends nothing for it", async () => {
    const raced = await listed(2n, 1);
    await chain.warp(raced.salesEnd);
    const racing = createDrawCronHandler({
      store: activeStore,
      async chain(account) {
        const { client, manifest } = await serverWorkflow();
        const real = createDrawChain({ client, manifest, account });
        return {
          ...real,
          async prepare(action) {
            if (action.kind === "close") await chain.write(chain.raffle, "close", [action.id], chain.stranger);
            return real.prepare(action);
          }
        };
      }
    });
    const before = await runnerNonce();
    const skipped = await invoke(racing);
    expect(skipped.body).toMatchObject({ ok: true, status: "complete", sends: 0 });
    expect(skipped.body.items).toEqual([{ id: raced.id.toString(), action: "close", hash: null, outcome: "skipped", error: null }]);
    expect(await runnerNonce()).toBe(before);
    expect(await phase(raced.id)).toBe(2);

    const resumed = await invoke();
    expect(resumed.body.items!.map(item => `${item.id}:${item.action}:${item.outcome}`)).toEqual([
      "2:snapshot:succeeded",
      "2:requestRandomness:succeeded"
    ]);
    expect(await phase(raced.id)).toBe(3);
  }, 60_000);

  it("does not close a raffle with no memberships", async () => {
    const empty = await listed(3n, 0);
    await chain.warp(empty.salesEnd + 1n);
    const result = await invoke();
    expect(result.body).toMatchObject({ ok: true, status: "complete", sends: 0, items: [] });
    expect(await phase(empty.id)).toBe(1);
  }, 60_000);

  it("skips without counting a step a stranger took after the pinned simulation, then does the next raffle", async () => {
    await isolated(async () => {
      const raced = await listed(5n, 1),
        next = await listed(6n, 1);
      await chain.warp(next.salesEnd);
      const racing = createDrawCronHandler({
        store: activeStore,
        async chain(account) {
          const { client, manifest } = await serverWorkflow();
          const real = createDrawChain({ client, manifest, account });
          return {
            ...real,
            async quote(prepared) {
              const call = decodeFunctionData({ abi: raffleAbi, data: prepared.data });
              if (call.functionName === "close" && call.args[0] === raced.id)
                await chain.write(chain.raffle, "close", [raced.id], chain.stranger);
              return real.quote(prepared);
            }
          };
        }
      });
      const before = await runnerNonce();
      const result = await invoke(racing);
      expect(result.body).toMatchObject({ ok: true, status: "complete", sends: 3 });
      expect(outcomes(result.body.items!)).toEqual([
        `${raced.id}:close:skipped:EstimateGasRevert`,
        `${next.id}:close:succeeded:null`,
        `${next.id}:snapshot:succeeded:null`,
        `${next.id}:requestRandomness:succeeded:null`
      ]);
      expect(await runnerNonce()).toBe(before + 3);
      expect(await phase(raced.id)).toBe(2);
      expect(await phase(next.id)).toBe(3);
    });
  }, 60_000);

  it("leaves a step the balance cannot cover, sends nothing for it, and still does cheaper work", async () => {
    await isolated(async () => {
      const large = await listed(5n, 101),
        small = await listed(6n, 1);
      await chain.warp(small.salesEnd);
      await chain.write(chain.raffle, "close", [large.id], chain.stranger);
      await chain.rpc("anvil_setBalance", [runner, toHex(parseEther("0.05"))]);
      // 20 gwei: twice the base fee stays under the runner's 50 gwei cap, so only the balance decides.
      await chain.rpc("anvil_setNextBlockBaseFeePerGas", [toHex(parseGwei("20"))]);
      await chain.mine();
      const before = await runnerNonce();
      const result = await invoke();
      expect(result.body).toMatchObject({ ok: false, status: "complete", sends: 3 });
      expect(outcomes(result.body.items!)).toEqual([
        `${large.id}:snapshot:low-funds:null`,
        `${small.id}:close:succeeded:null`,
        `${small.id}:snapshot:succeeded:null`,
        `${small.id}:requestRandomness:succeeded:null`
      ]);
      expect(await runnerNonce()).toBe(before + 3);
      expect((await chain.service.readRaffle({ id: large.id })).raffle.lotCursor).toBe(0n);
    });
  }, 120_000);

  let pending: Awaited<ReturnType<typeof listed>>;
  it("refuses to run with the owner's key and sends nothing", async () => {
    vi.stubEnv("LABX_KEEPER_PRIVATE_KEY", anvilKey(0));
    pending = await listed(4n, 1);
    await chain.warp(pending.salesEnd);
    const before = await chain.client.getTransactionCount({ address: chain.operator });
    const refused = await invoke();
    expect(refused).toEqual({ status: 503, body: { ok: false, error: PRIVILEGED } });
    expect(await chain.client.getTransactionCount({ address: chain.operator })).toBe(before);
    expect(await phase(pending.id)).toBe(1);
    vi.stubEnv("LABX_KEEPER_PRIVATE_KEY", anvilKey(5));
  }, 60_000);

  const nested: Address = "0x00000000000000000000000000000000000d0e01";
  const delegate: Address = "0x00000000000000000000000000000000000d0e02";
  it.each([
    [
      "the pending owner",
      PRIVILEGED,
      async () => {
        await chain.write(chain.raffle, "transferOwnership", [runner]);
      }
    ],
    [
      "an enabled module of the treasury Safe",
      PRIVILEGED,
      async () => {
        await chain.rpc("anvil_setCode", [chain.treasury, safeStub([chain.stranger], [runner])]);
      }
    ],
    [
      "a signer of a treasury Safe that is not the owner",
      PRIVILEGED,
      async () => {
        await chain.rpc("anvil_setCode", [chain.treasury, safeStub([chain.stranger, runner])]);
      }
    ],
    [
      "a module of a Safe that signs for the treasury Safe",
      PRIVILEGED,
      async () => {
        await chain.rpc("anvil_setCode", [chain.treasury, safeStub([nested])]);
        await chain.rpc("anvil_setCode", [nested, safeStub([chain.stranger], [runner])]);
      }
    ],
    [
      "an enabled module of a treasury that is an EIP-7702 account delegated to a Safe",
      PRIVILEGED,
      async () => {
        await chain.rpc("anvil_setCode", [delegate, safeStub([chain.stranger], [runner])]);
        await chain.rpc("anvil_setCode", [chain.treasury, concat(["0xef0100", delegate])]);
      }
    ],
    [
      "a signer of a treasury that is an EIP-7702 account delegated to a Safe",
      PRIVILEGED,
      async () => {
        await chain.rpc("anvil_setCode", [delegate, safeStub([chain.stranger, runner])]);
        await chain.rpc("anvil_setCode", [chain.treasury, concat(["0xef0100", delegate])]);
      }
    ],
    [
      "unknown, because the treasury Safe has more modules than one page",
      UNCHECKED,
      async () => {
        await chain.rpc("anvil_setCode", [chain.treasury, safeStub([chain.stranger], [chain.buyer], chain.buyer)]);
      }
    ],
    [
      "unknown, because the treasury is an EIP-7702 account delegated to code that reverts every call",
      UNCHECKED,
      async () => {
        await chain.rpc("anvil_setCode", [delegate, "0x60006000fd"]);
        await chain.rpc("anvil_setCode", [chain.treasury, concat(["0xef0100", delegate])]);
      }
    ]
  ] as const)(
    "refuses with 503 and sends nothing when the runner is %s",
    async (_, error, setup) => {
      await isolated(async () => {
        await setup();
        expect(await phase(pending.id)).toBe(1);
        const before = await runnerNonce();
        const refused = await invoke();
        expect(refused).toEqual({ status: 503, body: { ok: false, error } });
        expect(await runnerNonce()).toBe(before);
        expect(await phase(pending.id)).toBe(1);
      });
    },
    60_000
  );

  it("treats a treasury that is an EIP-7702 account delegated to an address without code as a wallet and runs", async () => {
    await isolated(async () => {
      await chain.rpc("anvil_setCode", [delegate, "0x"]);
      await chain.rpc("anvil_setCode", [chain.treasury, concat(["0xef0100", delegate])]);
      expect(await chain.client.getCode({ address: chain.treasury })).toBe(concat(["0xef0100", delegate]).toLowerCase());
      expect(await phase(pending.id)).toBe(1);
      const result = await invoke();
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ ok: true, status: "complete" });
      expect(outcomes(result.body.items!, [pending.id])).toEqual([
        `${pending.id}:close:succeeded:null`,
        `${pending.id}:snapshot:succeeded:null`,
        `${pending.id}:requestRandomness:succeeded:null`
      ]);
    });
  }, 60_000);

  it("answers like a Safe from the stub used above", async () => {
    await isolated(async () => {
      await chain.rpc("anvil_setCode", [chain.treasury, safeStub([chain.stranger, runner], [chain.buyer])]);
      const read = (functionName: "getOwners" | "getModulesPaginated") =>
        chain.client.readContract({
          address: chain.treasury,
          abi: [
            { type: "function", name: "getOwners", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] },
            {
              type: "function",
              name: "getModulesPaginated",
              stateMutability: "view",
              inputs: [{ type: "address" }, { type: "uint256" }],
              outputs: [{ type: "address[]" }, { type: "address" }]
            }
          ],
          functionName,
          args: functionName === "getOwners" ? [] : [SAFE_SENTINEL, 50n]
        } as never);
      expect(await read("getOwners")).toEqual([chain.stranger, runner]);
      expect(await read("getModulesPaginated")).toEqual([[chain.buyer], SAFE_SENTINEL]);
    });
  }, 60_000);

  it("never follows an off-chain lookup from the treasury, and refuses", async () => {
    let hits = 0;
    // The gateway fails every request, so a client that follows the lookup makes one request and stops.
    const gateway = createServer((_, response) => {
      hits++;
      response.writeHead(500).end();
    });
    await new Promise<void>(done => gateway.listen(0, "127.0.0.1", done));
    try {
      await isolated(async () => {
        const url = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/{sender}/{data}`;
        const lookup = encodeErrorResult({
          abi: parseAbi(["error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)"]),
          errorName: "OffchainLookup",
          args: [chain.treasury, [url], "0x", "0x12345678", "0x"]
        });
        await chain.rpc("anvil_setCode", [chain.treasury, revertWith(lookup)]);
        const before = await runnerNonce();
        expect(await invoke()).toEqual({ status: 503, body: { ok: false, error: UNCHECKED } });
        expect(await runnerNonce()).toBe(before);
        expect(hits).toBe(0);
        // A default viem call does follow the same revert to the gateway, so the fixture is a live lookup.
        await expect(chain.client.call({ to: chain.treasury, data: "0xa0e67e2b" })).rejects.toThrow();
        expect(hits).toBe(1);
      });
    } finally {
      gateway.close();
    }
  }, 60_000);

  it("refuses when the owner is a contract whose signers cannot be read", async () => {
    const executor = await chain.deploy("Mocks.sol", "OwnerExecutorFixture");
    await chain.write(chain.raffle, "transferOwnership", [executor.address]);
    await chain.write(executor, "execute", [chain.raffle.address, encodeFunctionData({ abi: raffleAbi, functionName: "acceptOwnership" })]);
    expect((await chain.service.readOwner()).owner).toBe(executor.address);
    const before = await runnerNonce();
    const refused = await invoke();
    expect(refused).toEqual({ status: 503, body: { ok: false, error: "The draw runner could not check the deployment." } });
    expect(await runnerNonce()).toBe(before);
  }, 60_000);
});
