/**
 * AA-16: a request without a valid signature should cost the server little. Today every signed route runs serverWorkflow,
 * whose deployment attestation makes five RPC reads (lib/chain/deployment.ts:62-69), before it checks the signature, and
 * /api/agreements adds a getRafflePolicy read. The public feed caches pages only by exact cursor and nothing limits a
 * client, so each distinct before.N cursor costs a fresh deployment check and range scan.
 *
 * The app's routes run unchanged through serverWorkflow's local-fixture branch (development mode, local manifest) against a
 * counting JSON-RPC node on loopback. Any fetch to another host is refused, so no mail provider or public RPC is reached.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  keccak256,
  numberToHex,
  parseAbiParameters,
  size,
  toBytes,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { raffleAbi } from "@/lib/chain/abi";
import type { WorkflowContext } from "@/lib/chain/api-types";
import { workflowMessage } from "@/lib/chain/messages";
import { agreementMessage } from "@/lib/agreement-record";
import { receiptAuthorizationMessage } from "@/lib/receipt-delivery";
import { createNotificationsHandler } from "@/lib/notifications/http";
import { readRecentNotificationsCached } from "@/lib/notifications/public-feed";
import { PUBLISHED_TERMS_HASH, TERMS_VERSION } from "@/lib/published-terms";
import { POST as agreementsRoute } from "@/app/api/agreements/route";
import { POST as receiptRoute } from "@/app/api/email/receipt/route";
import { POST as recordsRoute } from "@/app/api/records/route";
import { POST as reserveRoute } from "@/app/api/reserve/route";
import { POST as revealRoute } from "@/app/api/reserve/reveal/route";
import { POST as preparationRoute } from "@/app/api/reserve/preparation/route";
import { GET as notificationsRoute } from "@/app/api/notifications/route";
import { fixtureTrust } from "../fixtures/deployment";

const SITE = "http://127.0.0.1:3113";
const RAFFLE: Address = "0x5555555555555555555555555555555555555555";
const USDC: Address = "0x6666666666666666666666666666666666666666";
const NFT: Address = "0x2222222222222222222222222222222222222222";
/** Any runtime code: the local manifest pins its hash. */
const CODE: Hex = "0x6080604052600436106100";
const DEPLOYMENT_BLOCK = 1_000n;
/** Latest and finalized head. Every feed page below scans four empty 25,000-block ranges. */
const HEAD = 101_000n;
const context: WorkflowContext = {
  origin: SITE,
  chainId: 31337,
  contract: RAFFLE,
  termsHash: PUBLISHED_TERMS_HASH,
  termsVersion: TERMS_VERSION
};
const seller = privateKeyToAccount(generatePrivateKey()),
  stranger = privateKeyToAccount(generatePrivateKey());
/** The ERC-8010 suffix alone, as in signature-verifier.test.ts: it passes the envelope check, but no wallet can have made it. */
const NEVER_VALID: Hex = `0x${"8010".repeat(16)}`;
/** One client, as the Vercel edge and a generic proxy would name it. */
const CLIENT = { "x-vercel-forwarded-for": "203.0.113.7", "x-forwarded-for": "203.0.113.7" };

// ---------------------------------------------------------------------------------------------------------------------
// Counting JSON-RPC node. Each request is recorded as a label, such as "eth_getCode" or "eth_call:usdc".
const rpc: string[] = [];
/** How the node answers a signature check: the claimed wallet's contract accepts it, refuses it, or the call fails. */
let validator: "valid" | "invalid" | "unanswered" = "invalid";
type JsonRpcRequest = { id: number | string; method: string; params?: readonly unknown[] };
const blockHash = (n: bigint) => keccak256(toBytes(`aa16-block-${n}`));
const emptyRoot = "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421";
function header(n: bigint) {
  return {
    number: numberToHex(n),
    hash: blockHash(n),
    parentHash: blockHash(n - 1n),
    nonce: "0x0000000000000000",
    sha3Uncles: "0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347",
    logsBloom: `0x${"00".repeat(256)}`,
    transactionsRoot: emptyRoot,
    stateRoot: blockHash(n + 1_000_000_000n),
    receiptsRoot: emptyRoot,
    miner: zeroAddress,
    difficulty: "0x0",
    totalDifficulty: "0x0",
    extraData: "0x",
    size: "0x24a",
    gasLimit: numberToHex(30_000_000n),
    gasUsed: "0x0",
    timestamp: numberToHex(1_800_000_000n + n * 12n),
    transactions: [],
    uncles: [],
    baseFeePerGas: "0x3b9aca00",
    mixHash: zeroHash
  };
}
function callOf(params: readonly unknown[]): { to?: string; data?: Hex } {
  const first = params[0];
  if (!first || typeof first !== "object") return {};
  const to = Reflect.get(first, "to"),
    data = Reflect.get(first, "data") ?? Reflect.get(first, "input");
  return { to: typeof to === "string" ? to : undefined, data: typeof data === "string" ? (data as Hex) : undefined };
}
function label(method: string, params: readonly unknown[]): string {
  if (method === "eth_getBlockByNumber")
    return `eth_getBlockByNumber:${params[0] === "latest" || params[0] === "finalized" ? params[0] : "number"}`;
  if (method !== "eth_call") return method;
  const call = callOf(params);
  // viem checks a signature the wallet itself cannot vouch for with a deployless ERC-6492 validator call (no `to`).
  if (!call.to) return "eth_call:signature check";
  try {
    return `eth_call:${decodeFunctionData({ abi: raffleAbi, data: call.data ?? "0x" }).functionName}`;
  } catch {
    return `eth_call:${call.data?.slice(0, 10)}`;
  }
}
function answer(method: string, params: readonly unknown[]): unknown {
  switch (method) {
    case "eth_chainId":
      return "0x7a69";
    case "eth_getBlockByNumber": {
      const tag = params[0];
      const number = tag === "latest" || tag === "finalized" ? HEAD : typeof tag === "string" ? BigInt(tag) : null;
      return number === null || number > HEAD ? null : header(number);
    }
    case "eth_getCode":
      return typeof params[0] === "string" && params[0].toLowerCase() === RAFFLE.toLowerCase() ? CODE : "0x";
    case "eth_getLogs":
      return [];
    case "eth_call": {
      const call = callOf(params);
      // The validator's verdict: by default, this is not the claimed wallet's signature.
      if (!call.to) {
        if (validator === "unanswered") throw new Error("validator unavailable");
        return validator === "valid" ? "0x01" : "0x00";
      }
      if (call.to.toLowerCase() !== RAFFLE.toLowerCase() || !call.data) throw new Error("unexpected call target");
      const { functionName } = decodeFunctionData({ abi: raffleAbi, data: call.data });
      if (functionName === "contractVersion") return encodeFunctionResult({ abi: raffleAbi, functionName: "contractVersion", result: 3n });
      if (functionName === "usdc") return encodeFunctionResult({ abi: raffleAbi, functionName: "usdc", result: USDC });
      if (functionName === "getRafflePolicy")
        return encodeFunctionResult({ abi: raffleAbi, functionName: "getRafflePolicy", result: fixtureTrust.expectedPolicy });
      throw new Error(`unexpected call ${functionName}`);
    }
    default:
      throw new Error(`unexpected method ${method}`);
  }
}

let node: Server;
beforeAll(async () => {
  node = createServer((request, response) => {
    let raw = "";
    request.on("data", chunk => {
      raw += chunk;
    });
    request.on("end", () => {
      const parsed = JSON.parse(raw) as JsonRpcRequest | JsonRpcRequest[];
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const answers = list.map(call => {
        rpc.push(label(call.method, call.params ?? []));
        try {
          return { jsonrpc: "2.0", id: call.id, result: answer(call.method, call.params ?? []) };
        } catch (error) {
          return { jsonrpc: "2.0", id: call.id, error: { code: -32601, message: (error as Error).message } };
        }
      });
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(Array.isArray(parsed) ? answers : answers[0]));
    });
  });
  await new Promise<void>(resolve => node.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;

  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (target.hostname !== "127.0.0.1") throw new Error(`AA-16 refuses a request to ${target.host}.`);
    return realFetch(input, init);
  });
  vi.spyOn(console, "error").mockImplementation(() => {});

  const manifest = {
    chainId: 31337,
    version: 3,
    address: RAFFLE,
    usdc: USDC,
    runtimeCodeHash: keccak256(CODE),
    deploymentBlock: DEPLOYMENT_BLOCK.toString(),
    expectedOwner: fixtureTrust.expectedOwner,
    expectedPolicy: {
      ...fixtureTrust.expectedPolicy,
      subscriptionId: fixtureTrust.expectedPolicy.subscriptionId.toString(),
      minBuyerFeeUsdc: fixtureTrust.expectedPolicy.minBuyerFeeUsdc.toString()
    }
  };
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("NEXT_PUBLIC_LOCAL_RAFFLE_MANIFEST", JSON.stringify(manifest));
  vi.stubEnv("NEXT_PUBLIC_LOCAL_RPC_URL", url);
  vi.stubEnv("NEXT_PUBLIC_RPC_URL", url);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", SITE);
  vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "");
  vi.stubEnv("NEXT_PUBLIC_RAFFLE_ADDRESS", "");
  vi.stubEnv("LABX_STORE", "memory");
  vi.stubEnv("VERCEL", "");
  // The receipt route answers 503 before any read when mail is not configured. Nothing is ever sent: fetch is loopback only.
  vi.stubEnv("RESEND_API_KEY", "re_aa16_placeholder_not_a_key");
  vi.stubEnv("RESEND_FROM", "LABx <receipts@example.com>");
});
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await new Promise<void>(resolve => {
    node.closeAllConnections();
    node.close(() => resolve());
  });
});

// ---------------------------------------------------------------------------------------------------------------------
type SignedRoute = {
  handler: (request: Request) => Promise<Response>;
  /** The status and message the route answers when it refuses the signature. */
  refused: number;
  refusal: string;
  body: (deadline: string) => Record<string, unknown>;
  message: (deadline: string) => string;
};
const commitment = { nft: NFT, tokenId: "1", publicSummary: "Escrowed NFT prize.", privateCommitment: "Private draw note" };
const reveal = { commit: keccak256(toBytes("draw setup")) };
const recovery = { requestIdentity: keccak256(toBytes("preparation")), nft: NFT, tokenId: "1" };
const records = { raffleIds: [], purchases: [] };
const agreement = { pieceId: "1", address: seller.address, terms: true, rules: true, age: true, termsHash: PUBLISHED_TERMS_HASH } as const;
const purchase = { to: "buyer@example.com", transactionHash: keccak256(toBytes("purchase")), logIndex: 0 };
const signedRoutes: Record<string, SignedRoute> = {
  "POST /api/reserve": {
    handler: reserveRoute,
    refused: 401,
    refusal: "The signature wasn't accepted, or this wallet doesn't own the NFT.",
    body: deadline => ({ address: seller.address, input: commitment, deadline }),
    message: deadline => workflowMessage("commitment", context, seller.address, commitment, deadline)
  },
  "POST /api/reserve/reveal": {
    handler: revealRoute,
    refused: 401,
    refusal: "The signature wasn't accepted. Use the seller wallet and try again.",
    body: deadline => ({ address: seller.address, input: reveal, deadline }),
    message: deadline => workflowMessage("commitment recovery", context, seller.address, reveal, deadline)
  },
  "POST /api/reserve/preparation": {
    handler: preparationRoute,
    refused: 401,
    refusal: "The signature wasn't accepted. Use the wallet that created this raffle and try again.",
    body: deadline => ({ address: seller.address, input: recovery, deadline }),
    message: deadline => workflowMessage("preparation recovery", context, seller.address, recovery, deadline)
  },
  "POST /api/records": {
    handler: recordsRoute,
    refused: 401,
    refusal: "Private records could not be verified for this wallet.",
    body: deadline => ({ address: seller.address, input: records, deadline }),
    message: deadline => workflowMessage("private records", context, seller.address, records, deadline)
  },
  "POST /api/agreements": {
    handler: agreementsRoute,
    refused: 400,
    refusal: "Agreement was not saved. Verify the published terms, wallet authorization and persistent storage.",
    body: deadline => ({ ...agreement, deadline }),
    message: deadline => agreementMessage({ ...agreement, deadline, signature: "0x" }, context)
  },
  "POST /api/email/receipt": {
    handler: receiptRoute,
    refused: 400,
    refusal: "Receipt authorization was refused.",
    body: deadline => ({ address: seller.address, ...purchase, deadline }),
    message: deadline => receiptAuthorizationMessage({ address: seller.address, ...purchase, deadline, signature: "0x" }, context)
  }
};
const routeNames = Object.keys(signedRoutes);
/** The deployment attestation's five reads, in order. */
const ATTESTATION = ["eth_getBlockByNumber:latest", "eth_chainId", "eth_getCode", "eth_call:contractVersion", "eth_call:usdc"];
const workflowRoutes = ["POST /api/reserve", "POST /api/reserve/reveal", "POST /api/reserve/preparation", "POST /api/records"];

/**
 * Posts one request through the route, with `fields` replacing those of its body, and returns what the client saw and every
 * RPC request the server made for it.
 */
async function post(name: string, signature: Hex | ((message: string) => Promise<Hex>), fields: Record<string, unknown> = {}) {
  const route = signedRoutes[name]!;
  const deadline = String(Math.floor(Date.now() / 1000) + 120);
  const signed = typeof signature === "function" ? await signature(route.message(deadline)) : signature;
  const before = rpc.length;
  const response = await route.handler(
    new Request(`${SITE}${name.slice(5)}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...CLIENT },
      body: JSON.stringify({ ...route.body(deadline), ...fields, signature: signed })
    })
  );
  const body = (await response.json()) as { ok: boolean; error?: string };
  return { status: response.status, ok: body.ok, error: body.error, rpc: rpc.slice(before) };
}

describe("AA-16: signed routes check the signature before reading the chain", () => {
  it("control: the harness serves a correctly signed request through the real deployment check", async () => {
    const result = await post("POST /api/records", message => seller.signMessage({ message }));
    expect({ status: result.status, ok: result.ok }).toEqual({ status: 200, ok: true });
    const agreed = await post("POST /api/agreements", message => seller.signMessage({ message }));
    expect({ status: agreed.status, ok: agreed.ok }).toEqual({ status: 200, ok: true });
    expect(agreed.rpc).toContain("eth_call:getRafflePolicy");
  });

  it.each(routeNames)("%s refuses a signature no wallet could have made without any RPC read", async name => {
    const result = await post(name, NEVER_VALID);
    expect({ status: result.status, error: result.error, rpc: result.rpc }).toEqual({
      status: signedRoutes[name]!.refused,
      error: signedRoutes[name]!.refusal,
      rpc: []
    });
  });

  it.each(routeNames)("%s refuses another wallet's signature after one node signature check", async name => {
    const result = await post(name, message => stranger.signMessage({ message }));
    // FU-8 and FU2-4: no route's precheck asks the node, so the signed step checks the signature after the deployment check
    // and, for an agreement, the raffle's policy.
    const rpc =
      name === "POST /api/agreements"
        ? [...ATTESTATION, "eth_call:getRafflePolicy", "eth_call:signature check"]
        : [...ATTESTATION, "eth_call:signature check"];
    expect({ status: result.status, error: result.error, rpc: result.rpc }).toEqual({
      status: signedRoutes[name]!.refused,
      error: signedRoutes[name]!.refusal,
      rpc
    });
  });

  it("lets a contract wallet's signature through to the signed step, which checks it once after the deployment check", async () => {
    validator = "valid";
    try {
      const result = await post("POST /api/records", `0x${"12".repeat(66)}`);
      expect({ status: result.status, rpc: result.rpc }).toEqual({
        status: 200,
        rpc: [
          "eth_getBlockByNumber:latest",
          "eth_chainId",
          "eth_getCode",
          "eth_call:contractVersion",
          "eth_call:usdc",
          "eth_call:signature check"
        ]
      });
    } finally {
      validator = "invalid";
    }
  });

  it("leaves a signature check the node could not answer to the signed step, which answers 503 as before", async () => {
    validator = "unanswered";
    const log = vi.mocked(console.error);
    log.mockClear();
    try {
      const result = await post("POST /api/records", `0x${"12".repeat(66)}`);
      expect({ status: result.status, error: result.error, logs: log.mock.calls }).toEqual({
        status: 503,
        error: "Private records couldn't be loaded right now. Try again in a minute.",
        logs: [["workflow-request records 503 records-unavailable"]]
      });
    } finally {
      validator = "invalid";
    }
  });

  it.each([
    ["POST /api/email/receipt", receiptRoute, {}, "Receipt request is invalid."],
    [
      "POST /api/agreements",
      agreementsRoute,
      { pieceId: "1", address: seller.address, terms: true, rules: true, age: true, termsHash: PUBLISHED_TERMS_HASH },
      "Agreement was not saved. Verify the published terms, wallet authorization and persistent storage."
    ]
  ] as const)("%s refuses a body without its signed fields before any RPC read (P7)", async (name, handler, body, error) => {
    const before = rpc.length;
    const response = await handler(
      new Request(`${SITE}${name.slice(5)}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...CLIENT },
        body: JSON.stringify(body)
      })
    );
    expect({ status: response.status, body: await response.json(), rpc: rpc.slice(before) }).toEqual({
      status: 400,
      body: { ok: false, error },
      rpc: []
    });
  });
});

/**
 * An ERC-8010 authorization with r = s = 0, laid out by hand as in signature-verifier.test.ts. No wallet can make it, but viem
 * finds that out only after eth_getCode reports no delegation, so the signed step answers 503.
 */
const delegation = encodeAbiParameters(
  parseAbiParameters("(uint256 chainId, address delegation, uint256 nonce, uint8 yParity, uint256 r, uint256 s), address to, bytes data"),
  [{ chainId: 31337n, delegation: "0x7777777777777777777777777777777777777777", nonce: 0n, yParity: 0, r: 0n, s: 0n }, seller.address, "0x"]
);
const CRAFTED_8010 = concat(["0x1234", delegation, numberToHex(size(delegation), { size: 32 }), NEVER_VALID]);

describe("FU-8: the workflow routes' signature precheck never asks the node", () => {
  it.each(workflowRoutes)(
    "%s costs a signature only the node can judge the reads it cost before the precheck, with the same 503",
    async name => {
      const log = vi.mocked(console.error);
      log.mockClear();
      const result = await post(name, CRAFTED_8010);
      expect({ status: result.status, rpc: result.rpc, logs: log.mock.calls }).toEqual({
        status: 503,
        rpc: [...ATTESTATION, "eth_getCode"],
        logs: [[`workflow-request ${name.slice("POST /api/".length)} 503 records-unavailable`]]
      });
    }
  );
});

/** A contract wallet no key signs for, so only the node can say whether it accepts a signature. */
const CONTRACT_WALLET: Address = "0x9999999999999999999999999999999999999999";

describe("FU2-4: the agreement and receipt routes' signature precheck never asks the node", () => {
  it.each([
    // The signed step checks the request's signature, then the agreement record the store saved for it.
    [
      "POST /api/agreements",
      {
        status: 200,
        ok: true,
        error: undefined,
        rpc: [...ATTESTATION, "eth_call:getRafflePolicy", "eth_call:signature check", "eth_call:signature check"]
      }
    ],
    // The node knows no such purchase, so the receipt stops at the purchase check that follows the signature check.
    [
      "POST /api/email/receipt",
      {
        status: 400,
        ok: false,
        error: "A finalized LABx purchase could not be verified.",
        rpc: [...ATTESTATION, "eth_call:signature check", "eth_chainId", "eth_getTransactionReceipt"]
      }
    ]
  ] as const)("%s asks the node about a contract wallet's signature only in the signed step", async (name, expected) => {
    validator = "valid";
    try {
      expect(await post(name, `0x${"12".repeat(66)}`, { address: CONTRACT_WALLET })).toEqual(expected);
    } finally {
      validator = "invalid";
    }
  });
});

describe("XR-2: the receipt route answers an invalid field with the message it gave before the precheck, whatever the signature", () => {
  /** The claimed wallet's own signature, the same past its deadline, another wallet's, and one no wallet could have made. */
  const signers = ["wallet", "expired", "other wallet", "no wallet"] as const;
  /** Posts a receipt request signed over its exact fields and returns what the client saw and every RPC request it cost. */
  async function receipt(signer: (typeof signers)[number], fields: Partial<typeof purchase>) {
    const now = Math.floor(Date.now() / 1000);
    const request = { address: seller.address, ...purchase, ...fields, deadline: String(signer === "expired" ? now - 60 : now + 120) };
    const message = receiptAuthorizationMessage({ ...request, signature: "0x" }, context);
    const signature = signer === "no wallet" ? NEVER_VALID : await (signer === "other wallet" ? stranger : seller).signMessage({ message });
    const before = rpc.length;
    const response = await receiptRoute(
      new Request(`${SITE}/api/email/receipt`, {
        method: "POST",
        headers: { "content-type": "application/json", ...CLIENT },
        body: JSON.stringify({ ...request, signature })
      })
    );
    const body = (await response.json()) as { error?: string };
    return { signer, status: response.status, error: body.error, rpc: rpc.slice(before) };
  }

  it("control: with valid fields, each signature gets the answer it got before", async () => {
    const results = [];
    for (const signer of signers) results.push(await receipt(signer, {}));
    expect(results).toEqual([
      // The node knows no such purchase, so the wallet's own request stops at the purchase check.
      {
        signer: "wallet",
        status: 400,
        error: "A finalized LABx purchase could not be verified.",
        rpc: [...ATTESTATION, "eth_chainId", "eth_getTransactionReceipt"]
      },
      { signer: "expired", status: 400, error: "Receipt authorization was refused.", rpc: [] },
      {
        signer: "other wallet",
        status: 400,
        error: "Receipt authorization was refused.",
        rpc: [...ATTESTATION, "eth_call:signature check"]
      },
      { signer: "no wallet", status: 400, error: "Receipt authorization was refused.", rpc: [] }
    ]);
  });

  it.each([
    ["an invalid email", { to: "buyer.example.com" }, "A valid wallet and receipt email are required."],
    ["a negative log index", { logIndex: -1 }, "A purchase transaction and log index are required."],
    ["a malformed transaction hash", { transactionHash: "0x1234" }, "Receipt request could not be completed."]
  ] as const)("answers %s with its own message under every signature, before any read", async (_, fields, error) => {
    const results = [];
    for (const signer of signers) results.push(await receipt(signer, fields));
    expect(results).toEqual(signers.map(signer => ({ signer, status: 400, error, rpc: [] })));
  });
});

/** One GET of the public feed from the client, with the RPC requests the server made for it. */
async function feed(cursor: string) {
  const before = rpc.length;
  const response = await notificationsRoute(new Request(`${SITE}/api/notifications?cursor=${cursor}`, { headers: CLIENT }));
  const body = (await response.json()) as { ok: boolean; kind?: string };
  return { status: response.status, ok: body.ok, kind: body.kind, reads: rpc.length - before };
}

describe("AA-16: the public feed bounds what one client's distinct cursors cost", () => {
  it("control: the same cursor asked 100 times is read from the chain once", async () => {
    const pages = [];
    for (let index = 0; index < 100; index++) pages.push(await feed("before.90000"));
    expect(pages[0]).toMatchObject({ status: 200, ok: true, kind: "available" });
    expect(pages.filter(page => page.reads > 0).length).toBe(1);
  }, 60_000);

  it("100 distinct before.N cursors from one client within a minute do not each cost a fresh chain scan", async () => {
    const pages = [];
    for (let index = 0; index < 100; index++) pages.push(await feed(`before.${80_000 - index}`));
    const scans = pages.filter(page => page.reads > 0).length;
    const reads = pages.reduce((total, page) => total + page.reads, 0);
    expect(pages.map(page => page.status)).not.toContain(503);
    expect(scans, `${scans} of 100 requests read the chain, ${reads} RPC requests in all`).toBeLessThan(100);
  }, 60_000);

  it("on Vercel, answers one client's new cursors with a fixed 429 and no read once it reaches the limit, and still serves it cached pages", async () => {
    const vercelFeed = createNotificationsHandler({ read: readRecentNotificationsCached, trustedVercel: true });
    const headers = { "x-vercel-forwarded-for": "198.51.100.23" };
    let served = "",
      limited: { status: number; body: unknown; reads: number } | null = null;
    for (let index = 0; index < 100 && !limited; index++) {
      const cursor = `before.${70_000 - index}`,
        before = rpc.length;
      const response = await vercelFeed(new Request(`${SITE}/api/notifications?cursor=${cursor}`, { headers }));
      if (response.status === 429) limited = { status: 429, body: await response.json(), reads: rpc.length - before };
      else served = cursor;
    }
    expect(limited).toEqual({
      status: 429,
      body: {
        ok: false,
        kind: "unavailable",
        items: [],
        range: null,
        fresh: false,
        error: "Finalized raffle activity requests are temporarily limited. Try again in a minute."
      },
      reads: 0
    });
    const before = rpc.length;
    const cached = await vercelFeed(new Request(`${SITE}/api/notifications?cursor=${served}`, { headers }));
    expect({ status: cached.status, ok: ((await cached.json()) as { ok: boolean }).ok, reads: rpc.length - before }).toEqual({
      status: 200,
      ok: true,
      reads: 0
    });
  }, 60_000);
});
