import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createPublicClient,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  getAbiItem,
  keccak256,
  numberToHex,
  toBytes,
  zeroAddress,
  zeroHash,
  type Abi,
  type AbiFunction,
  type AbiParameter,
  type Address,
  type Hex
} from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import { browserReadTransport } from "../../lib/chain/history-rpc";
import { NETWORKS } from "../../lib/chain/networks";
import { parseOwnerExecutionIntent, serializeOwnerExecutionIntent } from "../../lib/chain/owner-execution";
import { createRaffleService } from "../../lib/chain/service";
import type { DeploymentManifest, OwnerExecutionIntent } from "../../lib/chain/types";
import { fixtureTrust } from "../fixtures/deployment";

// AA-04: confirming or discovering a Safe execution re-attests the deployment at the saved review block, which needs
// contract state there. An RPC that keeps only recent state serves the review block's header but not its state.

const LABX: Address = "0x1000000000000000000000000000000000000001";
const USDC: Address = "0x2000000000000000000000000000000000000002";
const SAFE: Address = "0x3000000000000000000000000000000000000003";
const SELLER: Address = "0x4000000000000000000000000000000000000004";
const NFT: Address = "0x5000000000000000000000000000000000000005";
const CO_SIGNER: Address = "0x6000000000000000000000000000000000000006";
const CODE: Hex = "0x600160005260206000f3";
const ID = 7n;
const REVIEW_HASH = keccak256(toBytes("draft review"));
const DEPLOYMENT = 21_000_000n;
const HEAD = 21_200_000n;
/** Blocks of state the configured RPC keeps behind its head, as a geth path-scheme full node does. */
const STATE_BLOCKS = 128n;
/** The block where the Safe's co-signers executed the approval, and that transaction. */
const EXECUTED = HEAD - 5n;
const EXECUTION = keccak256(toBytes("safe execution"));

const OLD_ROOT = keccak256(toBytes("pruned state root"));
/** The refusal measured from a Vercel function on 19 October 2026, as in test/mainnet-history-rpc.test.ts. */
const ARCHIVE_REFUSAL = "Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode";
/** How the configured RPC refuses a call or code read at a block whose state it no longer keeps. */
const REFUSALS = [
  {
    name: "a geth full node's missing trie node error",
    status: 200,
    message: `missing trie node ${OLD_ROOT.slice(2)} (path ) state ${OLD_ROOT} is not available`
  },
  { name: "publicnode's HTTP 403 archive refusal", status: 403, message: ARCHIVE_REFUSAL }
];
let refusal = REFUSALS[0]!;

const blockHash = (number: bigint) => keccak256(toBytes(`mainnet-block-${number}`));
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;
const header = (number: bigint) => ({
  number: numberToHex(number),
  hash: blockHash(number),
  parentHash: blockHash(number - 1n),
  timestamp: numberToHex(blockTime(number))
});
const blockParam = (tag: unknown) => (tag === "latest" ? HEAD : BigInt(tag as Hex));

const approval = {
  address: LABX,
  topics: encodeEventTopics({
    abi: raffleAbi,
    eventName: "RaffleApproved",
    args: { id: ID, approver: SAFE, reviewHash: REVIEW_HASH }
  }) as Hex[],
  data: "0x",
  blockNumber: numberToHex(EXECUTED),
  blockHash: blockHash(EXECUTED),
  transactionHash: EXECUTION,
  transactionIndex: "0x0",
  logIndex: "0x0",
  removed: false
};
const receipt = {
  transactionHash: EXECUTION,
  transactionIndex: "0x0",
  blockHash: blockHash(EXECUTED),
  blockNumber: numberToHex(EXECUTED),
  from: CO_SIGNER,
  to: SAFE,
  status: "0x1",
  type: "0x2",
  cumulativeGasUsed: "0x30d40",
  gasUsed: "0x30d40",
  effectiveGasPrice: "0x3b9aca00",
  contractAddress: null,
  logsBloom: `0x${"00".repeat(256)}`,
  logs: [approval]
};
type Filter = { fromBlock: Hex; toBlock: Hex; topics?: readonly (Hex | null)[] };
const logsIn = ({ fromBlock, toBlock, topics = [] }: Filter) =>
  BigInt(fromBlock) <= EXECUTED &&
  EXECUTED <= BigInt(toBlock) &&
  topics.every((topic, index) => topic === null || topic === approval.topics[index])
    ? [approval]
    : [];

/** Raffle 7 after the Safe's approval: a draft the Safe owns and approved. Every getter not listed answers zero. */
const STATE: Record<string, unknown> = {
  contractVersion: 3n,
  usdc: USDC,
  owner: SAFE,
  ownerGeneration: 1n,
  openingPolicyGeneration: 1n,
  draftReviewHash: REVIEW_HASH,
  getRaffle: { seller: SELLER, nft: NFT, tokenId: 1n, packCount: 1, title: "Studio proof" },
  getRaffleAdmission: { reviewRevision: 4n, approvedReviewHash: REVIEW_HASH, approvedBy: SAFE, approvedAtOpening: false }
};
function zero(param: AbiParameter): unknown {
  if ("components" in param) return Object.fromEntries(param.components.map(part => [part.name, zero(part)]));
  return param.type === "address"
    ? zeroAddress
    : param.type === "bool"
      ? false
      : param.type === "string"
        ? ""
        : param.type === "bytes32"
          ? zeroHash
          : 0n;
}
function getterResult(data: Hex): Hex {
  const { functionName } = decodeFunctionData({ abi: raffleAbi, data });
  const { outputs } = getAbiItem({ abi: raffleAbi as Abi, name: functionName }) as AbiFunction;
  const output = outputs[0]!;
  return encodeAbiParameters(outputs, [
    "components" in output
      ? { ...(zero(output) as object), ...(STATE[functionName] as object | undefined) }
      : (STATE[functionName] ?? zero(output))
  ]);
}

type Answer = { result: unknown } | { status: number; error: { code: number; message: string } };
/** A JSON-RPC node over HTTP. A refusal carries its HTTP status, as publicnode answers archive requests with 403. */
function node(answer: (method: string, params: readonly unknown[]) => Answer): Server {
  return createServer((request, response) => {
    let raw = "";
    request.on("data", chunk => {
      raw += chunk;
    });
    request.on("end", () => {
      const { id, method, params } = JSON.parse(raw) as { id: number; method: string; params: readonly unknown[] };
      const reply = answer(method, params);
      response.statusCode = "status" in reply ? reply.status : 200;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id, ...("status" in reply ? { error: reply.error } : { result: reply.result }) }));
    });
  });
}
/** The browser's configured RPC: headers, receipts and logs for every block, contract state only for the latest STATE_BLOCKS blocks. */
const configured = node((method, params) => {
  switch (method) {
    case "eth_chainId":
      return { result: "0x1" };
    case "eth_blockNumber":
      return { result: numberToHex(HEAD) };
    case "eth_getBlockByNumber":
      return { result: header(blockParam(params[0])) };
    case "eth_getTransactionReceipt":
      return { result: params[0] === EXECUTION ? receipt : null };
    case "eth_getLogs":
      return { result: logsIn(params[0] as Filter) };
    case "eth_getCode":
    case "eth_call": {
      if (HEAD - blockParam(params[1]) >= STATE_BLOCKS)
        return { status: refusal.status, error: { code: -32000, message: refusal.message } };
      if (method === "eth_getCode") return { result: params[0] === LABX ? CODE : "0x" };
      const { to, data } = params[0] as { to: Address; data: Hex };
      return to === LABX ? { result: getterResult(data) } : { status: 200, error: { code: 3, message: "execution reverted" } };
    }
    default:
      return { status: 200, error: { code: -32601, message: `the method ${method} does not exist` } };
  }
});
/** The full-history RPC the browser asks only for logs the configured RPC has pruned. */
const archive = node((method, params) =>
  method === "eth_getLogs"
    ? { result: logsIn(params[0] as Filter) }
    : { status: 403, error: { code: -32000, message: `the full-history RPC was asked for ${method}` } }
);
let urls: Record<"configured" | "archive", string>;

beforeAll(async () => {
  for (const server of [configured, archive]) await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  urls = { configured: url(configured), archive: url(archive) };
});
afterAll(async () => {
  for (const server of [configured, archive]) await new Promise(resolve => server.close(resolve));
});
beforeEach(() => {
  refusal = REFUSALS[0]!;
});

const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 1,
  address: LABX,
  runtimeCodeHash: keccak256(CODE),
  version: 3,
  deploymentBlock: DEPLOYMENT,
  usdc: USDC
};
/** The browser's raffle service as browser.ts builds it for mainnet, over the stub nodes. */
function browser() {
  const client = createPublicClient({ transport: browserReadTransport(urls.configured, { ...NETWORKS[1].history!, rpc: urls.archive }) });
  return { client, service: createRaffleService(client, manifest) };
}
/** The owner execution the page saved when the Safe owner pressed Approve at block `reviewed`, read back as the page restores it. */
function savedIntent(reviewed: bigint, reviewedHash = blockHash(reviewed)): OwnerExecutionIntent {
  return parseOwnerExecutionIntent(
    serializeOwnerExecutionIntent({
      action: {
        kind: "approveRaffle",
        id: ID,
        expectedReviewHash: REVIEW_HASH,
        attestations: { canonicalProvenance: true, transferRestrictions: true, drawFunding: true }
      },
      runtimeCodeHash: manifest.runtimeCodeHash,
      chainId: 1,
      from: SAFE,
      to: LABX,
      value: 0n,
      data: encodeFunctionData({ abi: raffleAbi, functionName: "approveRaffle", args: [ID, REVIEW_HASH] }),
      reviewBlock: { number: reviewed, hash: reviewedHash, timestamp: blockTime(reviewed) },
      ownerGeneration: 1n,
      openingPolicyGeneration: 1n,
      reviewRevision: 4n
    }),
    manifest,
    SAFE
  );
}

describe("AA-04 Safe execution recovery on an RPC that keeps only recent state", () => {
  it("control: finds the execution and records the approval while the review block's state is still kept", async () => {
    const { service } = browser();
    const intent = savedIntent(HEAD - 10n);

    await expect(service.discoverOwnerExecutions({ intent, timeoutMs: 10_000 })).resolves.toMatchObject({
      candidates: [EXECUTION],
      scanned: { fromBlock: HEAD - 10n, toBlock: HEAD },
      caughtUp: true,
      reset: false
    });
    await expect(service.confirmOwnerExecution({ intent, hash: EXECUTION, timeoutMs: 2_000 })).resolves.toMatchObject({
      kind: "executed",
      hash: EXECUTION,
      blockNumber: EXECUTED,
      state: "approved"
    });
  });

  it("still refuses a saved review whose block was replaced", async () => {
    const { service } = browser();
    const intent = savedIntent(HEAD - 200n, keccak256(toBytes("replaced block")));

    await expect(service.discoverOwnerExecutions({ intent, timeoutMs: 10_000 })).rejects.toThrow(
      "Chain state changed. Refresh before continuing."
    );
    await expect(service.confirmOwnerExecution({ intent, hash: EXECUTION, timeoutMs: 2_000 })).rejects.toThrow(
      "Chain state changed. Refresh before continuing."
    );
  });

  describe.each(REFUSALS)("after the review block's state is dropped, on $name", current => {
    const reviewed = HEAD - 200n;
    beforeEach(() => {
      refusal = current;
    });

    it("discovery finds the Safe's execution", async () => {
      const { client, service } = browser();
      // The page loads the review at the head, then polls for the saved execution.
      await expect(service.readAdmission({ id: ID })).resolves.toMatchObject({
        snapshot: { block: { number: HEAD }, admission: { status: "approved" } }
      });
      await expect(client.getBlock({ blockNumber: reviewed })).resolves.toMatchObject({ hash: blockHash(reviewed) });
      await expect(client.getCode({ address: LABX, blockNumber: reviewed })).rejects.toThrow(current.message);

      await expect(service.discoverOwnerExecutions({ intent: savedIntent(reviewed), timeoutMs: 10_000 })).resolves.toMatchObject({
        candidates: [EXECUTION],
        scanned: { fromBlock: reviewed, toBlock: HEAD },
        caughtUp: true,
        reset: false
      });
    });

    it("confirmation records the approval", async () => {
      const { service } = browser();
      await service.readAdmission({ id: ID });

      await expect(
        service.confirmOwnerExecution({ intent: savedIntent(reviewed), hash: EXECUTION, timeoutMs: 2_000 })
      ).resolves.toMatchObject({ kind: "executed", hash: EXECUTION, blockNumber: EXECUTED, state: "approved" });
    });
  });
});
