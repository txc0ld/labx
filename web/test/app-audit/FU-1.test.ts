/**
 * FU-1 regression (review of AA-22): buyer account reads fail on a transient or halting NFT read.
 *
 * AA-22 made readAccount (lib/chain/reader.ts) reject when the NFT's ownerOf, getApproved or isApprovedForAll read fails
 * without the collection answering. Only a draft's NFT steps use those values (approvePrize and escrow in workflow.ts, and
 * Create's custody checks in create-flow.ts), but every account read made the three reads, so the raffle page, BuyerRaffles
 * and the profile failed for an open or finished raffle whose NFT reads fail. Expected: a raffle past its draft makes no NFT
 * read and resolves with no NFT owner and no approval, as the synthetic accounts in decide.ts and seller-card.ts do; a
 * draft's read still rejects when an NFT read fails (control).
 *
 * The real raffle service reads over browserReadTransport, built as browser.ts builds the browser's client, against a
 * JSON-RPC stub on 127.0.0.1 that answers HTTP 429 to the NFT reads named in `failing`.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createPublicClient,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  erc721Abi,
  keccak256,
  numberToHex,
  toBytes,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex
} from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import { browserReadTransport } from "../../lib/chain/history-rpc";
import { NETWORKS } from "../../lib/chain/networks";
import { createRaffleService } from "../../lib/chain/service";
import type { DeploymentManifest, Pack, Raffle } from "../../lib/chain/types";
import { sameAddress } from "../../lib/chain/validation";
import { fixtureTrust } from "../fixtures/deployment";

const LABX: Address = "0x1111111111111111111111111111111111111111";
const USDC: Address = "0x2222222222222222222222222222222222222222";
const NFT: Address = "0x3333333333333333333333333333333333333333";
const SELLER: Address = "0x5555555555555555555555555555555555555555";
const BUYER: Address = "0x7777777777777777777777777777777777777777";
const CODE = "0x600160005260206000f3";
const HEAD = 500n;
const TOKEN = 77n;
/** Raffle 10 + phase is in that phase: raffle 10 is a draft, raffle 11 is open, raffle 16 is cancelled. */
const raffleIn = (phase: number) => 10n + BigInt(phase);
const blockHash = (number: bigint) => keccak256(toBytes(`block-${number}`));
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;
const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 31337,
  version: 3,
  address: LABX,
  usdc: USDC,
  runtimeCodeHash: keccak256(CODE),
  deploymentBlock: 1n
};
const PACK: Pack = { name: "Entry", priceUsdc: 25_000_000n, bonusEntries: 1, maxSupply: 10, sold: 2, active: true };
const raffle = (id: bigint): Raffle => ({
  seller: SELLER,
  nft: NFT,
  tokenId: TOKEN,
  salesEnd: blockTime(HEAD) + 86_400n,
  createdAt: blockTime(HEAD - 10n),
  drawnAt: 0n,
  vrfRequestedAt: 0n,
  phase: Number(id - 10n),
  escrowed: id > 10n,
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
  title: `Raffle ${id}`
});

function raffleResult(data: Hex): Hex {
  const { functionName, args = [] } = decodeFunctionData({ abi: raffleAbi, data });
  const value = (() => {
    switch (functionName) {
      case "contractVersion":
        return 3n;
      case "usdc":
        return USDC;
      case "getRaffle":
        return raffle(args[0] as bigint);
      case "paused":
        return false;
      case "owner":
        return fixtureTrust.expectedOwner;
      case "ethPathEnabled":
        return false;
      case "DRAW_START_GRACE":
      case "VRF_ABORT_AFTER":
        return 86_400n;
      case "REVEAL_GRACE":
        return 604_800n;
      case "getRafflePolicy":
        return fixtureTrust.expectedPolicy;
      case "lotCount":
        return 2n;
      case "getRaffleAccounting":
        return { grossPrincipal: 50_000_000n, buyerFees: 5_000_000n };
      case "getPack":
        return PACK;
      case "getRaffleAdmission":
        return { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: fixtureTrust.expectedOwner, approvedAtOpening: true };
      case "draftReviewHash":
        return keccak256(toBytes("review"));
      case "principalOf":
        return 25_000_000n;
      case "feeOf":
        return 2_500_000n;
      default:
        throw new Error(`unexpected raffle read ${functionName}`);
    }
  })();
  return encodeFunctionResult({ abi: raffleAbi, functionName, result: value } as never);
}
function usdcResult(data: Hex): Hex {
  const { functionName } = decodeFunctionData({ abi: erc20Abi, data });
  if (functionName === "balanceOf") return encodeFunctionResult({ abi: erc20Abi, functionName, result: 40_000_000n });
  if (functionName === "allowance") return encodeFunctionResult({ abi: erc20Abi, functionName, result: 27_500_000n });
  throw new Error(`unexpected USDC read ${functionName}`);
}
/** On chain the seller owns the token and has approved the raffle for it. */
function nftResult(data: Hex): Hex {
  const { functionName } = decodeFunctionData({ abi: erc721Abi, data });
  if (functionName === "ownerOf") return encodeFunctionResult({ abi: erc721Abi, functionName, result: SELLER });
  if (functionName === "getApproved") return encodeFunctionResult({ abi: erc721Abi, functionName, result: LABX });
  if (functionName === "isApprovedForAll") return encodeFunctionResult({ abi: erc721Abi, functionName, result: false });
  throw new Error(`unexpected NFT read ${functionName}`);
}

/** NFT reads the stub answers with HTTP 429, as a rate limiter in front of a node does. */
const failing = new Set<string>();
/** The NFT reads the stub received, one entry per HTTP request, so a read viem retried appears twice. */
const nftRequests: string[] = [];
/** Requests the stub could not answer. Any entry means the setup, not the reader, failed a read. */
const unexpected: string[] = [];
const stub = createServer((request, response) => {
  let raw = "";
  request.on("data", chunk => {
    raw += chunk;
  });
  request.on("end", () => {
    const { id, method, params } = JSON.parse(raw) as { id: number; method: string; params: readonly unknown[] };
    const rpc = (payload: { result: unknown } | { error: { code: number; message: string } }) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id, ...payload }));
    };
    try {
      if (method === "eth_chainId") return rpc({ result: numberToHex(31337) });
      if (method === "eth_getBlockByNumber") {
        const number = params[0] === "latest" ? HEAD : BigInt(params[0] as Hex);
        return rpc({ result: { number: numberToHex(number), hash: blockHash(number), timestamp: numberToHex(blockTime(number)) } });
      }
      if (method === "eth_getCode") return rpc({ result: CODE });
      if (method !== "eth_call") throw new Error(`unexpected method ${method}`);
      const call = params[0] as { to: Address; data?: Hex; input?: Hex };
      const data = call.data ?? call.input ?? "0x";
      if (sameAddress(call.to, LABX)) return rpc({ result: raffleResult(data) });
      if (sameAddress(call.to, USDC)) return rpc({ result: usdcResult(data) });
      if (!sameAddress(call.to, NFT)) throw new Error(`unexpected call to ${call.to}`);
      const { functionName } = decodeFunctionData({ abi: erc721Abi, data });
      nftRequests.push(functionName);
      if (failing.has(functionName)) {
        response.writeHead(429, { "content-type": "text/plain" });
        return response.end("Too Many Requests");
      }
      return rpc({ result: nftResult(data) });
    } catch (error) {
      unexpected.push(error instanceof Error ? error.message : String(error));
      rpc({ error: { code: -32000, message: "stub could not answer" } });
    }
  });
});
let stubUrl = "";
/** The raffle service over the browser's read client, as browser.ts builds it for a chain without a full-history RPC. */
const service = () =>
  createRaffleService(createPublicClient({ transport: browserReadTransport(stubUrl, NETWORKS[31337].history) }), manifest);

/** The account state a page shows for `account` in raffle `id`, or the name of the error its read failed with. */
async function accountView(id: bigint, account: Address) {
  return service()
    .readAccount({ id, account })
    .then(
      state => ({
        phase: state.snapshot.raffle.phase,
        principal: state.principal,
        fee: state.fee,
        usdcBalance: state.usdcBalance,
        usdcAllowance: state.usdcAllowance,
        nftOwner: state.nftOwner,
        nftApproved: state.nftApproved
      }),
      (error: unknown) => ({ failed: error instanceof Error ? error.name : String(error) })
    );
}

describe("FU-1: readAccount's NFT reads outside a draft", () => {
  beforeAll(async () => {
    await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
    stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    stub.closeAllConnections();
    await new Promise(resolve => stub.close(resolve));
  });
  beforeEach(() => {
    failing.clear();
    nftRequests.length = 0;
    unexpected.length = 0;
  });
  afterEach(() => {
    expect(unexpected).toEqual([]);
  });

  it.each([1, 2, 3, 4, 5, 6])("reads a buyer's account in a phase %i raffle without NFT reads while every NFT read fails", async phase => {
    for (const read of ["ownerOf", "getApproved", "isApprovedForAll"]) failing.add(read);
    expect(await accountView(raffleIn(phase), BUYER)).toEqual({
      phase,
      principal: 25_000_000n,
      fee: 2_500_000n,
      usdcBalance: 40_000_000n,
      usdcAllowance: 27_500_000n,
      nftOwner: null,
      nftApproved: false
    });
    expect(nftRequests).toEqual([]);
  });

  it("control: a draft's account read shows the seller's NFT and its approval", async () => {
    expect(await accountView(raffleIn(0), SELLER)).toEqual({
      phase: 0,
      principal: 25_000_000n,
      fee: 2_500_000n,
      usdcBalance: 40_000_000n,
      usdcAllowance: 27_500_000n,
      nftOwner: SELLER,
      nftApproved: true
    });
    expect([...nftRequests].sort()).toEqual(["getApproved", "isApprovedForAll", "ownerOf"]);
  });

  it.each(["ownerOf", "getApproved", "isApprovedForAll"])(
    "control: a draft's account read still fails when the RPC answers 429 to %s",
    async read => {
      failing.add(read);
      expect(await accountView(raffleIn(0), SELLER)).toEqual({ failed: expect.any(String) });
      expect(nftRequests.filter(name => name === read)).toEqual([read, read]);
    }
  );
});
