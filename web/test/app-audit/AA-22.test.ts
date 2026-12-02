/**
 * App audit 2026-11-14, candidate AA-22: transient RPC failures on the NFT approval and owner reads are read as "not approved"
 * and "no owner".
 *
 * readAccount (lib/chain/reader.ts) wraps ownerOf, getApproved and isApprovedForAll in catch-all defaults of null, the zero
 * address and false. The defaults stand in for a collection that reverts, but they also absorb an RPC that answers HTTP 429 to
 * both attempts of the browser's read transport, or a lagging backend's "header not found". Expected: a read that failed
 * rejects, so the caller can say it could not check; a collection's own revert keeps its default (control rows); Create never
 * calls a mined approval or escrow unconfirmed and never asks the wallet for a second approval of the same draft.
 *
 * The first block drives the real reader over browserReadTransport, built as browser.ts builds the browser's client, against a
 * JSON-RPC stub on 127.0.0.1. The second block, gated on RUN_CHAIN_INTEGRATION, presses Create (finishCreate, as CompleteCreate
 * calls it) with the real chain service and seller wallet over Anvil. Only the service's read RPC is perturbed: it answers
 * HTTP 429 to the named NFT reads from the moment the approval or the escrow is mined. From web/:
 *   npx vitest run test/app-audit/AA-22.test.ts
 *   RUN_CHAIN_INTEGRATION=1 npx vitest run test/app-audit/AA-22.test.ts
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BaseError,
  ContractFunctionRevertedError,
  HttpRequestError,
  InvalidInputRpcError,
  LimitExceededRpcError,
  createPublicClient,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  erc721Abi,
  http,
  keccak256,
  numberToHex,
  toBytes,
  toFunctionSelector,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex
} from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import { encodeDraft, finishCreate, type CreateRecord } from "../../lib/chain/create-flow";
import { browserReadTransport } from "../../lib/chain/history-rpc";
import { NETWORKS } from "../../lib/chain/networks";
import { createReader } from "../../lib/chain/reader";
import { createRaffleService } from "../../lib/chain/service";
import type { DeploymentManifest, DraftInput, Pack, Raffle } from "../../lib/chain/types";
import { sameAddress } from "../../lib/chain/validation";
import { availableActions } from "../../lib/chain/workflow";
import { STANDARD_MEMBERSHIP_TIERS } from "../../lib/membership-tiers";
import { fixtureTrust } from "../fixtures/deployment";
import { localChain, type LocalChain } from "../fixtures/local-chain";

type NftRead = "ownerOf" | "getApproved" | "isApprovedForAll";
/**
 * How the RPC answers an NFT read. "429": HTTP 429 with a plain-text body, as a rate limiter in front of a node answers.
 * "429-json": HTTP 429 with a JSON-RPC limit error. "header-not-found": a load-balanced backend that is behind the read's
 * block. "revert": the collection's own revert, which is a chain answer, as are "revert-no-data", geth's answer to a revert
 * without return data, and "empty", a call that returns no data.
 */
type Fault = "429" | "429-json" | "header-not-found" | "revert" | "revert-no-data" | "empty";

// ---------------------------------------------------------------------------------------------------------------------
// The reader over the browser's read transport

const LABX: Address = "0x1111111111111111111111111111111111111111";
const USDC: Address = "0x2222222222222222222222222222222222222222";
const NFT: Address = "0x3333333333333333333333333333333333333333";
const OPERATOR: Address = "0x4444444444444444444444444444444444444444";
const SELLER: Address = "0x5555555555555555555555555555555555555555";
const CODE = "0x600160005260206000f3";
const HEAD = 500n;
const RAFFLE_ID = 9n;
const TOKEN = 77n;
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
/** The seller's draft, not yet escrowed and before its deadline. */
const RAFFLE: Raffle = {
  seller: SELLER,
  nft: NFT,
  tokenId: TOKEN,
  salesEnd: blockTime(HEAD) + 86_400n,
  createdAt: blockTime(HEAD - 10n),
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
  title: "AA-22 draft"
};
const PACK: Pack = { name: "Entry", priceUsdc: 25_000_000n, bonusEntries: 1, maxSupply: 10, sold: 0, active: true };

function raffleResult(data: Hex): Hex {
  const { functionName } = decodeFunctionData({ abi: raffleAbi, data });
  switch (functionName) {
    case "contractVersion":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: 3n });
    case "usdc":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: USDC });
    case "getRaffle":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: RAFFLE });
    case "paused":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: false });
    case "owner":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: OPERATOR });
    case "ethPathEnabled":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: false });
    case "DRAW_START_GRACE":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: 86_400n });
    case "VRF_ABORT_AFTER":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: 86_400n });
    case "REVEAL_GRACE":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: 604_800n });
    case "getRafflePolicy":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: fixtureTrust.expectedPolicy });
    case "lotCount":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: 0n });
    case "getRaffleAccounting":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: { grossPrincipal: 0n, buyerFees: 0n } });
    case "getPack":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: PACK });
    case "getRaffleAdmission":
      return encodeFunctionResult({
        abi: raffleAbi,
        functionName,
        result: { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: zeroAddress, approvedAtOpening: false }
      });
    case "draftReviewHash":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: keccak256(toBytes("review")) });
    case "principalOf":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: 0n });
    case "feeOf":
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: 0n });
    default:
      throw new Error(`unexpected raffle read ${functionName}`);
  }
}
function usdcResult(data: Hex): Hex {
  const { functionName } = decodeFunctionData({ abi: erc20Abi, data });
  if (functionName === "balanceOf") return encodeFunctionResult({ abi: erc20Abi, functionName, result: 0n });
  if (functionName === "allowance") return encodeFunctionResult({ abi: erc20Abi, functionName, result: 0n });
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

const faults = new Map<string, Fault>();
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
    const send = (status: number, body: string, type = "application/json") => {
      response.writeHead(status, { "content-type": type });
      response.end(body);
    };
    const rpc = (payload: { result: unknown } | { error: { code: number; message: string; data?: Hex } }, status = 200) =>
      send(status, JSON.stringify({ jsonrpc: "2.0", id, ...payload }));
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
      switch (faults.get(functionName)) {
        case "429":
          return send(429, "Too Many Requests", "text/plain");
        case "429-json":
          return rpc({ error: { code: -32005, message: "Too Many Requests" } }, 429);
        case "header-not-found":
          return rpc({ error: { code: -32000, message: "header not found" } });
        case "revert":
          return rpc({ error: { code: 3, message: "execution reverted", data: "0x" } });
        case "revert-no-data":
          return rpc({ error: { code: -32000, message: "execution reverted" } });
        case "empty":
          return rpc({ result: "0x" });
        default:
          return rpc({ result: nftResult(data) });
      }
    } catch (error) {
      unexpected.push(error instanceof Error ? error.message : String(error));
      rpc({ error: { code: -32000, message: "stub could not answer" } });
    }
  });
});
let stubUrl = "";
/** The browser's read client, as browser.ts builds it for a chain without a full-history RPC. */
const browserClient = () => createPublicClient({ transport: browserReadTransport(stubUrl, NETWORKS[31337].history) });

/** What readAccount tells the seller's raffle page about the NFT and which NFT steps the page offers, or that the read failed. */
async function sellerView() {
  return createReader(browserClient(), manifest)
    .readAccount({ id: RAFFLE_ID, account: SELLER })
    .then(
      state => {
        const actions = availableActions(state.snapshot, state);
        const enabled = (kind: string) => actions.find(action => action.kind === kind)?.enabled ?? false;
        return {
          nftOwner: state.nftOwner,
          nftApproved: state.nftApproved,
          approveNft: enabled("approvePrize"),
          lockNft: enabled("escrow")
        };
      },
      (error: unknown) => ({ failed: error instanceof Error ? error.name : String(error) })
    );
}

describe("AA-22: readAccount's NFT reads over the browser read transport", () => {
  beforeAll(async () => {
    await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
    stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    stub.closeAllConnections();
    await new Promise(resolve => stub.close(resolve));
  });
  beforeEach(() => {
    faults.clear();
    nftRequests.length = 0;
    unexpected.length = 0;
  });
  afterEach(() => {
    expect(unexpected).toEqual([]);
  });

  it.each([
    { fault: "429", cause: HttpRequestError, requests: 2 },
    { fault: "429-json", cause: LimitExceededRpcError, requests: 2 },
    { fault: "header-not-found", cause: InvalidInputRpcError, requests: 1 },
    { fault: "revert", cause: ContractFunctionRevertedError, requests: 1 }
  ] as const)(
    "control: a $fault answer to getApproved reaches viem as its error after $requests request(s)",
    async ({ fault, cause, requests }) => {
      faults.set("getApproved", fault);
      const error = await browserClient()
        .readContract({ address: NFT, abi: erc721Abi, functionName: "getApproved", args: [TOKEN] })
        .then(
          () => null,
          (failure: unknown) => failure
        );
      expect(error instanceof BaseError && error.walk(inner => inner instanceof cause) !== null).toBe(true);
      expect(nftRequests).toEqual(Array<string>(requests).fill("getApproved"));
    }
  );

  it("control: a healthy RPC shows the seller's approved NFT, ready to lock", async () => {
    expect(await sellerView()).toEqual({ nftOwner: SELLER, nftApproved: true, approveNft: false, lockNft: true });
  });

  it.each([
    { reads: ["getApproved", "isApprovedForAll"], view: { nftOwner: SELLER, nftApproved: false, approveNft: true, lockNft: false } },
    { reads: ["ownerOf"], view: { nftOwner: null, nftApproved: true, approveNft: false, lockNft: true } }
  ] as const)("control: a collection that reverts $reads keeps the read's default", async ({ reads, view }) => {
    for (const read of reads) faults.set(read, "revert");
    expect(await sellerView()).toEqual(view);
  });

  it.each(["revert-no-data", "empty"] as const)(
    "control: a collection's %s answer to getApproved and isApprovedForAll keeps the read's default",
    async fault => {
      faults.set("getApproved", fault);
      faults.set("isApprovedForAll", fault);
      expect(await sellerView()).toEqual({ nftOwner: SELLER, nftApproved: false, approveNft: true, lockNft: false });
    }
  );

  it.each(["429", "429-json", "header-not-found"] as const)(
    "fails the read, instead of reporting the approval missing, when the RPC answers %s to getApproved and isApprovedForAll",
    async fault => {
      faults.set("getApproved", fault);
      faults.set("isApprovedForAll", fault);
      expect(await sellerView()).toEqual({ failed: expect.any(String) });
    }
  );

  it("fails the read, instead of reporting no owner, when the RPC answers 429 to ownerOf", async () => {
    faults.set("ownerOf", "429");
    expect(await sellerView()).toEqual({ failed: expect.any(String) });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Create over Anvil

const chainRun = process.env.RUN_CHAIN_INTEGRATION === "1" ? describe : describe.skip;
const SELECTOR: Record<NftRead, Hex> = {
  ownerOf: toFunctionSelector("ownerOf(uint256)"),
  getApproved: toFunctionSelector("getApproved(uint256)"),
  isApprovedForAll: toFunctionSelector("isApprovedForAll(address,address)")
};
const FALSE_APPROVAL = "The NFT approval could not be confirmed.";
const FALSE_CUSTODY = "NFT custody could not be confirmed.";

chainRun("AA-22: Create after a mined step whose NFT reads fail, over Anvil", () => {
  let chain: LocalChain, checkpoint: unknown;
  beforeAll(async () => {
    chain = await localChain();
    await chain.write(chain.nft, "mint", [chain.seller, 1n]);
  }, 60_000);
  beforeEach(async () => {
    checkpoint = await chain.rpc("evm_snapshot");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await chain.rpc("evm_revert", [checkpoint]);
  });
  afterAll(() => chain?.close());

  /**
   * The seller's page pressing Create on a new draft for token 1. The chain service reads through an RPC that answers HTTP 429
   * to `reads` on the NFT from the moment the `after` transaction is mined until recover().
   */
  async function sellerPage({ after, reads }: { after: "approvePrize" | "escrow"; reads: readonly NftRead[] }) {
    const failing = new Set<string>();
    const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { method: string; params?: readonly unknown[] };
      const call =
        request.method === "eth_call" ? (request.params?.[0] as { to?: string; data?: Hex; input?: Hex } | undefined) : undefined;
      const data = call?.data ?? call?.input;
      if (call?.to && data && sameAddress(call.to, chain.nft.address) && failing.has(data.slice(0, 10))) {
        return new Response("Too Many Requests", { status: 429, headers: { "content-type": "text/plain" } });
      }
      return fetch(input, init);
    };
    // The browser's read transport settings (lib/chain/history-rpc.ts), with the fixture's fast polling.
    const client = createPublicClient({
      transport: http(chain.url, { timeout: 15_000, retryCount: 1, fetchFn }),
      pollingInterval: 20,
      cacheTime: 0
    });
    const service = createRaffleService(client, chain.manifest);
    const wallet = chain.wallet(chain.seller);
    await wallet.session.connect();
    const draft: DraftInput = {
      nft: chain.nft.address,
      tokenId: 1n,
      salesEnd: (await chain.client.getBlock()).timestamp + 86_400n,
      reserveNonce: keccak256("0x12"),
      reserveCommit: keccak256("0x34"),
      title: "AA-22 create",
      packs: STANDARD_MEMBERSHIP_TIERS.map(name => ({ name, priceUsdc: 1_000_000n, bonusEntries: 1, maxSupply: 10 }))
    };
    let record: Extract<CreateRecord, { kind: "draft" }> = {
      kind: "draft",
      data: encodeDraft(draft),
      creationHash: null,
      id: null,
      pending: null
    };
    const sent: string[] = [];
    const submit = service.submit;
    vi.spyOn(service, "submit").mockImplementation(async input => {
      const transaction = await submit(input);
      sent.push(input.prepared.action.kind);
      await chain.client.waitForTransactionReceipt({ hash: transaction.hash });
      await chain.mine();
      if (input.prepared.action.kind === after) for (const read of reads) failing.add(SELECTOR[read]);
      return transaction;
    });
    return {
      sent,
      recover: () => failing.clear(),
      /** One press of Create, as CompleteCreate runs finishCreate: the result, or the message the seller sees. */
      press: () =>
        finishCreate({
          service,
          wallet: wallet.session,
          draft,
          record,
          save: next => {
            record = next;
          },
          assertIntent: () => {},
          onStep: () => {}
        }).then(
          snapshot => ({ escrowed: snapshot.raffle.escrowed }),
          (error: unknown) => ({ message: error instanceof Error ? error.message : String(error) })
        )
    };
  }

  it("never calls the mined approval unconfirmed or asks the wallet to approve again while the approval reads fail", async () => {
    const page = await sellerPage({ after: "approvePrize", reads: ["getApproved", "isApprovedForAll"] });
    const first = await page.press();
    // Control: the approval was sent once and is mined, so a missing approval can only come from the failed reads.
    expect(page.sent).toEqual(["createDraft", "approvePrize"]);
    expect(await chain.client.readContract({ address: chain.nft.address, abi: erc721Abi, functionName: "getApproved", args: [1n] })).toBe(
      chain.raffle.address
    );
    const second = await page.press();
    expect.soft([first, second]).not.toContainEqual({ message: FALSE_APPROVAL });
    expect.soft(page.sent.filter(kind => kind === "approvePrize")).toEqual(["approvePrize"]);
    // Once the RPC answers again, Create finishes from the one approval.
    page.recover();
    expect(await page.press()).toEqual({ escrowed: true });
    expect(page.sent).toEqual(["createDraft", "approvePrize", "escrow"]);
  });

  it("never calls mined custody unconfirmed while the owner read fails", async () => {
    const page = await sellerPage({ after: "escrow", reads: ["ownerOf"] });
    const press = await page.press();
    // Control: every step was sent once and the raffle holds the NFT.
    expect(page.sent).toEqual(["createDraft", "approvePrize", "escrow"]);
    expect(await chain.client.readContract({ address: chain.nft.address, abi: erc721Abi, functionName: "ownerOf", args: [1n] })).toBe(
      chain.raffle.address
    );
    expect([press]).not.toContainEqual({ message: FALSE_CUSTODY });
    // Once the RPC answers again, Create confirms custody without another send.
    page.recover();
    expect(await page.press()).toEqual({ escrowed: true });
    expect(page.sent).toEqual(["createDraft", "approvePrize", "escrow"]);
  });
});
