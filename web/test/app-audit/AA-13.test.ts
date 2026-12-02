import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { encodeFunctionData, keccak256, type Address, type Hex } from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import { memoryPendingJournal } from "../../lib/chain/pending-journal";
import type { RaffleService } from "../../lib/chain/ports";
import { createRaffleService } from "../../lib/chain/service";
import type { PreparedAction, WalletProvider } from "../../lib/chain/types";
import { WalletSession } from "../../lib/chain/wallet-session";
import { sameAddress } from "../../lib/chain/validation";
import { availableActions } from "../../lib/chain/workflow";
import { localChain, type LocalChain } from "../fixtures/local-chain";

const run = process.env.RUN_CHAIN_INTEGRATION === "1" ? describe : describe.skip;

// AA-13. The public raffle page renders a Cancel control for an enabled "cancel" in availableActions unless the viewer is a
// seller who cancels from the seller page (RaffleWorkspace.tsx publicRecoveryActions), and availableActions enables it for the
// LABx owner on an empty draft or an Open raffle with no memberships. Both approved manifests name a Safe as that owner, and the
// contract accepts cancel from it. Whatever LABx offers the Safe, one of LABx's send paths has to carry out. None carries out a
// cancel from a Safe (a Safe cancel path is out of scope), so the page reads whether the owner is a contract wallet and offers
// a Safe owner no Cancel.
run("AA-13: the public raffle page offers the LABx owner's Safe no Cancel that LABx cannot carry out", () => {
  let c: LocalChain;
  let safe: Awaited<ReturnType<LocalChain["deploy"]>>;
  beforeAll(async () => {
    c = await localChain();
  }, 30_000);
  afterAll(() => c?.close());

  const cancelData = (id: bigint) => encodeFunctionData({ abi: raffleAbi, functionName: "cancel", args: [id] });
  /** An escrowed draft with one tier, as the seller leaves it after Create. */
  async function draft(title: string) {
    const id = await c.client.readContract({ address: c.raffle.address, abi: raffleAbi, functionName: "nextId" });
    await c.write(c.nft, "mint", [c.seller, id]);
    const now = (await c.client.getBlock()).timestamp,
      digest = keccak256("0x12");
    const commitment = await c.client.readContract({
      address: c.raffle.address,
      abi: raffleAbi,
      functionName: "hashCommitment",
      args: [digest, c.nft.address, id, digest, digest, digest]
    });
    await c.write(
      c.raffle,
      "createRaffle",
      [
        c.nft.address,
        id,
        now + 86400n,
        digest,
        commitment,
        title,
        [{ name: "Entry", priceUsdc: 25_000_000n, bonusEntries: 1, maxSupply: 100 }]
      ],
      c.seller
    );
    await c.write(c.nft, "approve", [c.raffle.address, id], c.seller);
    await c.write(c.raffle, "escrow", [id], c.seller);
    return id;
  }
  /** The cancel entry the page's action model gives this account: its state and, for the LABx owner, whether it is a contract wallet. */
  async function offeredCancel(service: RaffleService, id: bigint, account: Address) {
    const state = await service.readAccount({ id, account });
    const contractOwner = sameAddress(account, state.snapshot.owner) && (await service.contractWallet({ account }));
    return availableActions(state.snapshot, state, null, contractOwner).find(action => action.kind === "cancel");
  }
  /** The Safe connected through Safe WalletConnect: the Safe is the account, and a Safe signer executes what it is asked to send. */
  function safeWallet() {
    const provider: WalletProvider = {
      async request({ method, params = [] }) {
        if (method === "eth_chainId") return "0x7a69";
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [safe.address];
        if (method === "wallet_switchEthereumChain") return null;
        if (method === "eth_sendTransaction") {
          const [request] = params as readonly { to: Address; data: Hex }[];
          return (await c.write(safe, "execute", [request.to, request.data], c.stranger)).transactionHash;
        }
        return c.rpc(method, params);
      }
    };
    return new WalletSession(provider, 31337);
  }
  /**
   * Tries each way LABx sends a reviewed action until the raffle is cancelled: the direct send that the public page's
   * TransactionFlow uses for every action, the Safe WalletConnect request that the review page uses for Approve, and the
   * exported owner payload that a Safe signer executes. Returns the final phase and every refusal on the way.
   */
  async function cancelThroughLabx(service: RaffleService, wallet: WalletSession, id: bigint) {
    const refusals: string[] = [];
    const paths: Record<string, (prepared: PreparedAction) => Promise<unknown>> = {
      submit: async prepared => {
        await c.client.waitForTransactionReceipt({ hash: (await service.submit({ prepared, wallet })).hash });
      },
      requestOwnerExecution: prepared =>
        service.requestOwnerExecution({ prepared, wallet, beforeRequest: async () => {}, assertIntent: () => {} }),
      exportOwnerExecution: async prepared => {
        const intent = await service.exportOwnerExecution({ prepared, wallet });
        await c.write(safe, "execute", [intent.to, intent.data], c.stranger);
      }
    };
    for (const [path, send] of Object.entries(paths)) {
      const prepared = await service.prepare({ action: { kind: "cancel", id }, wallet });
      try {
        await send(prepared);
      } catch (error) {
        refusals.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const { phase } = (await service.readRaffle({ id })).raffle;
      if (phase === 6) return { phase, refusals };
    }
    return { phase: (await service.readRaffle({ id })).raffle.phase, refusals };
  }

  it("control: an EOA owner's Cancel draft goes through the page's direct send", async () => {
    const id = await draft("EOA owner draft");
    expect(await offeredCancel(c.service, id, c.operator)).toEqual({ kind: "cancel", label: "Cancel draft", enabled: true, reason: "" });
    const wallet = c.wallet(c.operator).session;
    await wallet.connect();
    expect(await cancelThroughLabx(c.service, wallet, id)).toEqual({ phase: 6, refusals: [] });
  });

  describe("with ownership moved to a Safe, as in both approved manifests", () => {
    let service: RaffleService, wallet: WalletSession;
    beforeAll(async () => {
      safe = await c.deploy("Mocks.sol", "OwnerExecutorFixture");
      await c.write(c.raffle, "transferOwnership", [safe.address]);
      await c.write(
        safe,
        "execute",
        [c.raffle.address, encodeFunctionData({ abi: raffleAbi, functionName: "acceptOwnership" })],
        c.stranger
      );
      c.manifest.expectedOwner = safe.address;
      // A Safe signer pays for execution; the Safe gets 1 ETH anyway so a network-fee check on its own balance cannot decide the outcome.
      await c.rpc("anvil_setBalance", [safe.address, "0xde0b6b3a7640000"]);
      wallet = safeWallet();
      await wallet.connect();
    }, 30_000);
    // Each case gets its own pending journal, so a send in one case cannot block the next.
    beforeEach(() => {
      service = createRaffleService(c.client, c.manifest, memoryPendingJournal());
    });

    it("control: the Safe cancels an empty draft once a request for it reaches the Safe", async () => {
      const id = await draft("Safe control draft");
      const session = wallet.getSnapshot();
      if (session.kind !== "connected") throw new Error("The Safe is not connected.");
      await wallet.requestExternalExecution(
        session,
        { to: c.raffle.address, data: cancelData(id), value: 0n },
        async () => {},
        () => {}
      );
      expect((await service.readRaffle({ id })).raffle.phase).toBe(6);
    });

    it("offers the Safe owner no Cancel draft on an empty draft, which none of LABx's send paths carries out", async () => {
      const id = await draft("Safe owner draft");
      expect((await service.readOwner()).owner).toBe(safe.address);
      expect(await offeredCancel(service, id, safe.address)).toEqual({
        kind: "cancel",
        label: "Cancel draft",
        enabled: false,
        reason: "This page can’t send from a contract wallet."
      });
      // LABx's own review simulates the cancel from the Safe, so the contract accepts it from the owner.
      expect(await service.prepare({ action: { kind: "cancel", id }, wallet })).toMatchObject({
        account: safe.address,
        to: c.raffle.address,
        value: 0n,
        data: cancelData(id)
      });
      const outcome = await cancelThroughLabx(service, wallet, id);
      expect(outcome.phase, outcome.refusals.join("\n")).toBe(0);
    });

    it("offers the Safe owner no Cancel raffle on an Open raffle with no memberships, which none of LABx's send paths carries out", async () => {
      const id = await draft("Safe owner open raffle");
      const reviewHash = await c.client.readContract({
        address: c.raffle.address,
        abi: raffleAbi,
        functionName: "draftReviewHash",
        args: [id]
      });
      await c.write(
        safe,
        "execute",
        [c.raffle.address, encodeFunctionData({ abi: raffleAbi, functionName: "approveRaffle", args: [id, reviewHash] })],
        c.stranger
      );
      await c.write(c.raffle, "open", [id], c.seller);
      const snapshot = await service.readRaffle({ id });
      expect({ phase: snapshot.raffle.phase, lotCount: snapshot.lotCount }).toEqual({ phase: 1, lotCount: 0n });
      expect(await offeredCancel(service, id, safe.address)).toEqual({
        kind: "cancel",
        label: "Cancel raffle",
        enabled: false,
        reason: "This page can’t send from a contract wallet."
      });
      expect(await service.prepare({ action: { kind: "cancel", id }, wallet })).toMatchObject({
        account: safe.address,
        to: c.raffle.address,
        value: 0n,
        data: cancelData(id)
      });
      const outcome = await cancelThroughLabx(service, wallet, id);
      expect(outcome.phase, outcome.refusals.join("\n")).toBe(1);
    });
  });
});
