/**
 * AA-15 regression: a seller-chosen NFT contract cannot make a visitor's browser fetch URLs it names through an
 * off-chain lookup (CCIP-Read). Anyone can create a draft naming any contract, the home catalog shows drafts, and the
 * browser reads that contract (tokenURI for the artwork, ownerOf for the owner's review, ownerOf and approvals for a
 * connected visitor) through the client lib/chain/browser.ts configures. That client keeps viem's default lookup, so a
 * read that reverts with OffchainLookup sends the browser to the URLs in the revert, outside the metadata URL policy.
 * Server clients set ccipRead: false (lib/chain/server.ts) for this reason.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPublicClient,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionResult,
  erc20Abi,
  erc721Abi,
  http,
  keccak256,
  numberToHex,
  parseAbi,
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
import type { RaffleService } from "../../lib/chain/ports";
import type { BlockRef, Raffle } from "../../lib/chain/types";
import { fixtureTrust } from "../fixtures/deployment";

const LABX: Address = "0x1111111111111111111111111111111111111111";
const USDC: Address = "0x2222222222222222222222222222222222222222";
/** The NFT contract the draft names. Every read of it reverts with OffchainLookup naming itself, as anyone's contract can. */
const NFT: Address = "0x3333333333333333333333333333333333333333";
const SELLER: Address = "0x4444444444444444444444444444444444444444";
const VISITOR: Address = "0x5555555555555555555555555555555555555555";
/** The registered Sepolia deployment. */
const SEPOLIA_RAFFLE: Address = "0x8b0332D0ca48908e174F42eA1b3123e63f3F4327";
const CODE: Hex = "0x600160005260206000f3";
const BLOCK: BlockRef = { number: 11_942_999n, hash: keccak256(toBytes("block-11942999")), timestamp: 1_800_000_000n };
const DRAFT: Raffle = {
  seller: SELLER,
  nft: NFT,
  tokenId: 7n,
  salesEnd: BLOCK.timestamp + 86_400n,
  createdAt: BLOCK.timestamp,
  drawnAt: 0n,
  vrfRequestedAt: 0n,
  phase: 0,
  escrowed: false,
  snapshotted: false,
  revealed: false,
  reserveNonce: keccak256(toBytes("nonce")),
  reserveCommit: keccak256(toBytes("commit")),
  publicHash: zeroHash,
  lotCursor: 0n,
  snapshotTotal: 0n,
  principalEscrow: 0n,
  feeEscrow: 0n,
  vrfRequestId: 0n,
  randomWord: 0n,
  winner: zeroAddress,
  packCount: 1,
  title: "Draft prize"
};
const offchainLookup = parseAbi([
  "error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)"
]);
/** The LABx contract's reads and the payment token's balance and allowance reads. */
const READS = [...raffleAbi, ...erc20Abi] as const;

let rpc: Server,
  sink: Server,
  rpcUrl = "",
  lookup: Hex = "0x";
/** The chain ID the stub node reports, set by each build. */
let chainId = 31337;
/** Functions the stub node was asked to run on the NFT contract. */
const nftCalls: string[] = [];
/** Requests the URLs in the revert received, as "METHOD path". */
const sinkRequests: string[] = [];

/** The zero value of an ABI parameter. Every read the stub node does not answer explicitly returns zeros. */
function zero(param: AbiParameter): unknown {
  if (param.type.endsWith("]")) return [];
  if ("components" in param) return Object.fromEntries(param.components.map(component => [component.name, zero(component)]));
  if (param.type === "address") return zeroAddress;
  if (param.type === "bool") return false;
  if (param.type === "string") return "";
  if (param.type === "bytes") return "0x";
  if (param.type.startsWith("bytes")) return `0x${"00".repeat(Number(param.type.slice(5)))}`;
  return 0n;
}

type Answer = { result: unknown } | { error: { code: number; message: string; data?: Hex } };
function answer(method: string, params: readonly unknown[]): Answer {
  switch (method) {
    case "eth_chainId":
      return { result: numberToHex(chainId) };
    case "eth_getBlockByNumber":
      return { result: { number: numberToHex(BLOCK.number), hash: BLOCK.hash, timestamp: numberToHex(BLOCK.timestamp) } };
    case "eth_getCode":
      return { result: CODE };
    case "eth_call": {
      const { to, data } = params[0] as { to: Address; data: Hex };
      if (to.toLowerCase() === NFT.toLowerCase()) {
        nftCalls.push(decodeFunctionData({ abi: erc721Abi, data }).functionName);
        return { error: { code: 3, message: "execution reverted", data: lookup } };
      }
      const call = decodeFunctionData({ abi: READS, data });
      switch (call.functionName) {
        case "contractVersion":
          return { result: encodeFunctionResult({ abi: raffleAbi, functionName: "contractVersion", result: 3n }) };
        case "usdc":
          return { result: encodeFunctionResult({ abi: raffleAbi, functionName: "usdc", result: USDC }) };
        case "getRaffle":
          return { result: encodeFunctionResult({ abi: raffleAbi, functionName: "getRaffle", result: DRAFT }) };
        default: {
          const read = (READS as Abi).find(item => item.type === "function" && item.name === call.functionName) as AbiFunction;
          return { result: encodeAbiParameters(read.outputs, read.outputs.map(zero)) };
        }
      }
    }
    default:
      return { error: { code: -32601, message: `unsupported ${method}` } };
  }
}

beforeAll(async () => {
  sink = createServer((request, response) => {
    sinkRequests.push(`${request.method} ${request.url}`);
    response.end("{}");
  });
  await new Promise<void>(resolve => sink.listen(0, "127.0.0.1", resolve));
  const sinkUrl = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;
  // One URL viem fetches with GET and one it POSTs JSON to.
  lookup = encodeErrorResult({
    abi: offchainLookup,
    errorName: "OffchainLookup",
    args: [NFT, [`${sinkUrl}/{sender}/{data}`, `${sinkUrl}/lookup`], "0x1234", "0x12345678", "0x"]
  });
  rpc = createServer((request, response) => {
    let raw = "";
    request.on("data", chunk => {
      raw += chunk;
    });
    request.on("end", () => {
      const { id, method, params } = JSON.parse(raw) as { id: number; method: string; params: readonly unknown[] };
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id, ...answer(method, params) }));
    });
  });
  await new Promise<void>(resolve => rpc.listen(0, "127.0.0.1", resolve));
  rpcUrl = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const server of [rpc, sink]) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
beforeEach(() => {
  vi.resetModules();
  for (const name of [
    "NEXT_PUBLIC_CHAIN_ID",
    "NEXT_PUBLIC_RAFFLE_ADDRESS",
    "NEXT_PUBLIC_RPC_URL",
    "NEXT_PUBLIC_LOCAL_RAFFLE_MANIFEST",
    "NEXT_PUBLIC_LOCAL_RPC_URL",
    "NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID"
  ])
    vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  nftCalls.length = 0;
  sinkRequests.length = 0;
});

function stubWindow(hostname: string) {
  const storage = (values = new Map<string, string>()) => ({
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    }
  });
  vi.stubGlobal("window", {
    location: { hostname, origin: `http://${hostname}` },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    localStorage: storage(),
    sessionStorage: storage()
  });
}

const builds = [
  {
    name: "a local fixture build, with no full-history RPC",
    async configure() {
      chainId = 31337;
      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv("NEXT_PUBLIC_LOCAL_RPC_URL", rpcUrl);
      vi.stubEnv(
        "NEXT_PUBLIC_LOCAL_RAFFLE_MANIFEST",
        JSON.stringify({
          version: 3,
          chainId: 31337,
          address: LABX,
          usdc: USDC,
          runtimeCodeHash: keccak256(CODE),
          deploymentBlock: "1",
          expectedOwner: fixtureTrust.expectedOwner,
          expectedPolicy: {
            ...fixtureTrust.expectedPolicy,
            subscriptionId: fixtureTrust.expectedPolicy.subscriptionId.toString(),
            minBuyerFeeUsdc: fixtureTrust.expectedPolicy.minBuyerFeeUsdc.toString()
          }
        })
      );
      stubWindow("127.0.0.1");
    }
  },
  {
    name: "the Sepolia build, with its full-history RPC",
    async configure() {
      chainId = 11155111;
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("NEXT_PUBLIC_RAFFLE_ADDRESS", SEPOLIA_RAFFLE);
      vi.stubEnv("NEXT_PUBLIC_RPC_URL", rpcUrl);
      stubWindow("labx.example");
      // The stub node cannot serve the reviewed Sepolia bytecode, so only the bytecode attestation is answered here.
      const deployment = await import("../../lib/chain/deployment");
      vi.spyOn(deployment, "attestDeployment").mockImplementation(async (_client, manifest) => ({
        kind: "verified",
        manifest,
        block: BLOCK
      }));
    }
  }
];

it("control: a client with viem's default lookup fetches both URLs in the revert", async () => {
  const client = createPublicClient({ transport: http(rpcUrl, { retryCount: 0 }) });
  await expect(client.readContract({ address: NFT, abi: erc721Abi, functionName: "tokenURI", args: [7n] })).rejects.toThrow();
  expect(nftCalls).toEqual(["tokenURI"]);
  expect(sinkRequests).toEqual([`GET /${NFT}/0x1234`, "POST /lookup"]);
});

describe.each(builds)("browser reads of a draft's NFT contract in $name", build => {
  let service: RaffleService;
  beforeEach(async () => {
    await build.configure();
    const { configuredBrowserService } = await import("../../lib/chain/browser");
    const browser = configuredBrowserService();
    if (browser.kind !== "configured") throw new Error(browser.reason);
    service = browser.service;
  });

  it("shows the home catalog's artwork as the recorded title without fetching the URLs the contract names", async () => {
    // As RaffleArtwork asks for each raffle the home catalog lists, drafts included.
    await expect(service.readArtwork({ id: 1n, block: BLOCK })).resolves.toEqual({ title: "Draft prize", description: "", image: null });
    expect(nftCalls).toEqual(["tokenURI"]);
    expect(sinkRequests).toEqual([]);
  });

  it("opens the owner's review of the draft without fetching them", async () => {
    // As OwnerReview reads the draft named by the "Draft awaiting review" alert.
    const review = await service.readAdmission({ id: 1n });
    expect(review.custody).toEqual({ kind: "unknown" });
    expect(nftCalls).toEqual(["ownerOf"]);
    expect(sinkRequests).toEqual([]);
  });

  it("reads a connected visitor's state on the draft's page without fetching them", async () => {
    // As RaffleWorkspace reads the connected wallet's state on /piece/<id>.
    const state = await service.readAccount({ id: 1n, account: VISITOR, block: BLOCK });
    expect(state).toMatchObject({ account: VISITOR, nftOwner: null, nftApproved: false });
    expect([...nftCalls].sort()).toEqual(["getApproved", "isApprovedForAll", "ownerOf"]);
    expect(sinkRequests).toEqual([]);
  });
});
