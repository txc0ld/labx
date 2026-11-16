/**
 * P3 regression: submit built the prepared transaction a second time before the wallet prompt. Every read a build makes is
 * pinned to its block, so while the prepared block is still the latest, the second build read exactly what the first had
 * read. A new or replaced block is still built again, so the wallet only gets what a fresh build at the latest block makes.
 *
 * Drives the real raffle service and a real WalletSession the way TransactionFlow and the outcome owner call them: prepare,
 * then submit. The RPC is a fake node whose state depends on the block a call is pinned to, and the wallet's injected
 * provider is a fake that records what it is asked to send.
 */
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  erc721Abi,
  keccak256,
  numberToHex,
  toBytes,
  toHex,
  zeroAddress,
  zeroHash,
  type Abi,
  type Address,
  type Hex,
  type PublicClient
} from "viem";
import { describe, expect, it } from "vitest";
import { raffleAbi } from "../../lib/chain/abi";
import { memoryPendingJournal } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import { SubmissionNotDispatchedError } from "../../lib/chain/submission-errors";
import { WalletSession } from "../../lib/chain/wallet-session";
import type { DeploymentManifest, SubmissionCheckpoint, WalletProvider, WorkflowAction } from "../../lib/chain/types";
import { fixtureTrust } from "../fixtures/deployment";

const LABX: Address = "0x1111111111111111111111111111111111111111";
const USDC: Address = "0x2222222222222222222222222222222222222222";
const NFT: Address = "0x3333333333333333333333333333333333333333";
const SELLER: Address = "0x5555555555555555555555555555555555555555";
const BUYER: Address = "0x7777777777777777777777777777777777777777";
const CODE: Hex = "0x600160005260206000f3";
const SENT: Hex = `0x${"ab".repeat(32)}`;
const ID = 7n;
const PACKS = 5;
/** The exact approval for one 5 USDC membership and its 2.5 USDC minimum fee. */
const APPROVE: WorkflowAction = { kind: "approveUsdc", id: ID, packId: 0, quantity: 1 };
const APPROVE_DATA = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [LABX, 7_500_000n] });

const TARGETS: Record<Address, { name: string; abi: Abi }> = {
  [LABX]: { name: "raffle", abi: raffleAbi },
  [USDC]: { name: "usdc", abi: erc20Abi },
  [NFT]: { name: "nft", abi: erc721Abi }
};
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;
const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 31337,
  address: LABX,
  runtimeCodeHash: keccak256(CODE),
  version: 3,
  deploymentBlock: 1n,
  usdc: USDC
};

/**
 * A node at `head` with a base fee of 1 gwei. The first tier has sold `head - 100` memberships at each block, sales are
 * paused from block `pausedFrom`, and while `replaced` is set block 100 has another hash and sales are paused in it.
 * `requests` lists each request as its method and the block or tag it reads, with each eth_call's target and function.
 */
function fakeNode() {
  const node = { head: 100n, replaced: false, pausedFrom: null as bigint | null, requests: [] as string[] };
  const blockHash = (number: bigint) => keccak256(toBytes(number === 100n && node.replaced ? "block-100-replacement" : `block-${number}`));
  function answer(target: { name: string; abi: Abi }, data: Hex, number: bigint): Hex {
    const { functionName, args = [] } = decodeFunctionData({ abi: target.abi, data });
    const label = `${target.name}.${functionName}`;
    const replaced = number === 100n && node.replaced;
    const value = (() => {
      switch (label) {
        case "raffle.contractVersion":
          return 3n;
        case "raffle.usdc":
          return USDC;
        case "raffle.getRaffle":
          return {
            seller: SELLER,
            nft: NFT,
            tokenId: ID,
            salesEnd: blockTime(10_000n),
            createdAt: blockTime(1n),
            drawnAt: 0n,
            vrfRequestedAt: 0n,
            phase: 1,
            escrowed: true,
            snapshotted: false,
            revealed: false,
            reserveNonce: zeroHash,
            reserveCommit: zeroHash,
            publicHash: zeroHash,
            lotCursor: 0n,
            snapshotTotal: 0n,
            principalEscrow: 0n,
            feeEscrow: 0n,
            vrfRequestId: 0n,
            randomWord: 0n,
            winner: zeroAddress,
            packCount: PACKS,
            title: "Raffle 7"
          };
        case "raffle.paused":
          return replaced || (node.pausedFrom !== null && number >= node.pausedFrom);
        case "raffle.owner":
          return fixtureTrust.expectedOwner;
        case "raffle.pendingOwner":
          return zeroAddress;
        case "raffle.ethPathEnabled":
          return false;
        case "raffle.DRAW_START_GRACE":
        case "raffle.VRF_ABORT_AFTER":
        case "raffle.REVEAL_GRACE":
          return 604_800n;
        case "raffle.getRafflePolicy":
          return fixtureTrust.expectedPolicy;
        case "raffle.lotCount":
          return 0n;
        case "raffle.getRaffleAccounting":
          return { grossPrincipal: 0n, buyerFees: 0n };
        case "raffle.getPack":
          return {
            name: `Tier ${args[1]}`,
            priceUsdc: 5_000_000n,
            bonusEntries: 1,
            maxSupply: 500,
            sold: args[1] !== 0 ? 0 : Number(number - 100n),
            active: true
          };
        case "raffle.getRaffleAdmission":
          return { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: fixtureTrust.expectedOwner, approvedAtOpening: true };
        case "raffle.principalOf":
        case "raffle.feeOf":
          return 0n;
        case "usdc.balanceOf":
          return 50_000_000n;
        case "usdc.allowance":
          return 0n;
        // The buyer's simulated approval.
        case "usdc.approve":
          return true;
        case "nft.ownerOf":
          return LABX;
        case "nft.getApproved":
          return zeroAddress;
        case "nft.isApprovedForAll":
          return false;
        default:
          throw new Error(`Unexpected call ${label}`);
      }
    })();
    return encodeFunctionResult({ abi: target.abi, functionName, result: value } as never);
  }
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          const args = (params ?? []) as readonly unknown[];
          switch (method) {
            case "eth_chainId":
              node.requests.push(method);
              return numberToHex(31337);
            case "eth_getBlockByNumber": {
              node.requests.push(`${method} ${String(args[0])}`);
              const number = args[0] === "latest" ? node.head : BigInt(args[0] as Hex);
              return number > node.head
                ? null
                : {
                    number: numberToHex(number),
                    hash: blockHash(number),
                    timestamp: numberToHex(blockTime(number)),
                    baseFeePerGas: numberToHex(1_000_000_000n)
                  };
            }
            case "eth_getCode":
              node.requests.push(`${method} ${String(args[0])} ${String(args[1])}`);
              return args[0] === BUYER ? "0x" : CODE;
            case "eth_call": {
              const { to, data } = args[0] as { to: Address; data: Hex };
              const target = TARGETS[to];
              node.requests.push(
                `${method} ${target.name}.${decodeFunctionData({ abi: target.abi, data }).functionName} ${String(args[1])}`
              );
              return answer(target, data, BigInt(args[1] as Hex));
            }
            case "eth_maxPriorityFeePerGas":
              node.requests.push(method);
              return numberToHex(1_000_000_000n);
            case "eth_getBalance":
              node.requests.push(`${method} ${String(args[1])}`);
              return numberToHex(10n ** 18n);
            case "eth_estimateGas":
              node.requests.push(`${method} ${String(args[1])}`);
              return numberToHex(46_000n);
            case "eth_getTransactionCount":
              node.requests.push(`${method} ${String(args[1])}`);
              return numberToHex(4);
            default:
              throw new Error(`Unexpected RPC ${method}`);
          }
        }
      },
      { retryCount: 0 }
    )
  });
  return { node, blockHash, client };
}

/** The buyer's wallet: a WalletSession over an injected provider that records each eth_sendTransaction and returns SENT. */
async function buyerWallet() {
  const sent: unknown[] = [];
  const provider: WalletProvider = {
    async request({ method, params }) {
      if (method === "eth_chainId") return numberToHex(31337);
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [BUYER];
      if (method === "wallet_switchEthereumChain") return null;
      if (method === "eth_sendTransaction") {
        sent.push(params?.[0]);
        return SENT;
      }
      throw new Error(`Unexpected wallet request ${method}`);
    }
  };
  const session = new WalletSession(provider, 31337);
  await session.connect();
  return { session, sent };
}

/** Prepare, then submit, as a Buy click does: the service's own journal, and the checkpoint it records before the prompt. */
async function prepareAndSubmit(client: PublicClient, node: ReturnType<typeof fakeNode>["node"], beforeSubmit: () => void = () => {}) {
  const service = createRaffleService(client, manifest, memoryPendingJournal());
  const wallet = await buyerWallet();
  const prepared = await service.prepare({ action: APPROVE, wallet: wallet.session });
  const prepareRequests = node.requests.length;
  beforeSubmit();
  const checkpoints: SubmissionCheckpoint[] = [];
  const outcome = await service
    .submit({
      prepared,
      wallet: wallet.session,
      beforeRequest: checkpoint => {
        checkpoints.push(checkpoint);
      }
    })
    .then(
      value => value,
      (error: unknown) => error
    );
  return { prepared, outcome, checkpoints, sent: wallet.sent, prepareRequests, submitRequests: node.requests.slice(prepareRequests) };
}

/** What a fresh build at the latest block hands the wallet: a new service's own prepare, without this test's earlier reads. */
async function freshBuild(client: PublicClient) {
  const wallet = await buyerWallet();
  return createRaffleService(client, manifest, memoryPendingJournal()).prepare({ action: APPROVE, wallet: wallet.session });
}

function tally(values: readonly string[]) {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}
/** The eth_sendTransaction the WalletSession makes for `transaction` at the node's nonce 4, with the fees it suggests. */
const walletRequest = (transaction: { to: Address; data: Hex; value: bigint }) => ({
  from: BUYER,
  to: transaction.to,
  data: transaction.data,
  value: toHex(transaction.value),
  chainId: "0x7a69",
  nonce: "0x4",
  maxFeePerGas: toHex(3_000_000_000n),
  maxPriorityFeePerGas: toHex(1_000_000_000n)
});
const refusal = (outcome: unknown) => (outcome instanceof SubmissionNotDispatchedError ? outcome.message : outcome);

describe("P3 the build before each wallet prompt", () => {
  it("a submit at the prepared block sends the prepared transaction without building it again", async () => {
    const { node, client, blockHash } = fakeNode();
    const run = await prepareAndSubmit(client, node);
    expect(run.outcome).toEqual({ hash: SENT, account: BUYER, chainId: 31337, to: USDC, data: APPROVE_DATA, value: 0n });
    expect(run.sent).toEqual([walletRequest({ to: USDC, data: APPROVE_DATA, value: 0n })]);
    expect(run.checkpoints.map(checkpoint => checkpoint.startedBlock)).toEqual(["100"]);
    // The account's code, the latest block and the network, the fee check and the nonce: no contract read or simulation.
    expect(tally(run.submitRequests)).toEqual({
      [`eth_getCode ${BUYER} latest`]: 1,
      "eth_getBlockByNumber latest": 2,
      eth_chainId: 1,
      eth_maxPriorityFeePerGas: 1,
      "eth_getBalance 0x64": 1,
      "eth_estimateGas 0x64": 1,
      "eth_getTransactionCount pending": 1
    });
    // Prepare's build, then the submit.
    expect([run.prepareRequests, run.submitRequests.length]).toEqual([42, 8]);
    const fresh = await freshBuild(client);
    expect(fresh.block).toEqual({ number: 100n, hash: blockHash(100n), timestamp: blockTime(100n) });
    expect(fresh).toEqual(run.prepared);
    expect(run.sent).toEqual([walletRequest(fresh)]);
  });

  it("control: a submit after the head moved builds again at the new block and sends what a fresh build there makes", async () => {
    const { node, client, blockHash } = fakeNode();
    const run = await prepareAndSubmit(client, node, () => {
      node.head = 101n;
    });
    expect(run.prepared.block.number).toBe(100n);
    expect(run.outcome).toEqual({ hash: SENT, account: BUYER, chainId: 31337, to: USDC, data: APPROVE_DATA, value: 0n });
    // The simulation and the fee estimate at block 101, and the journal record starts there.
    expect(run.submitRequests.filter(request => /^eth_call usdc\.approve|^eth_estimateGas/.test(request))).toEqual([
      "eth_call usdc.approve 0x65",
      "eth_estimateGas 0x65"
    ]);
    expect(run.checkpoints.map(checkpoint => checkpoint.startedBlock)).toEqual(["101"]);
    const fresh = await freshBuild(client);
    expect(fresh.block).toEqual({ number: 101n, hash: blockHash(101n), timestamp: blockTime(101n) });
    expect(run.sent).toEqual([walletRequest(fresh)]);
  });

  it("control: a submit after the head moved to a block that pauses sales stops before the wallet", async () => {
    const { node, client } = fakeNode();
    const run = await prepareAndSubmit(client, node, () => {
      node.head = 101n;
      node.pausedFrom = 101n;
    });
    expect(refusal(run.outcome)).toBe("Membership sales are not open.");
    expect(run.sent).toEqual([]);
    expect(run.checkpoints).toEqual([]);
    await expect(freshBuild(client)).rejects.toThrow("Membership sales are not open.");
  });

  it("control: a submit after the prepared block was replaced at the same height builds again and stops before the wallet", async () => {
    const { node, client } = fakeNode();
    const run = await prepareAndSubmit(client, node, () => {
      node.replaced = true;
    });
    expect(run.prepared.block).toEqual({ number: 100n, hash: keccak256(toBytes("block-100")), timestamp: blockTime(100n) });
    expect(refusal(run.outcome)).toBe("Membership sales are not open.");
    expect(run.submitRequests).toContain("eth_call raffle.paused 0x64");
    expect(run.sent).toEqual([]);
    expect(run.checkpoints).toEqual([]);
    await expect(freshBuild(client)).rejects.toThrow("Membership sales are not open.");
  });
});
