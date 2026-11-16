/**
 * Pins the wire behavior of every API route. Each case drives a route, or the handler factory its route file uses,
 * through one path and compares the status, every response header, the body text and every console line, as Node
 * prints it, with fixtures/route-responses.json, which was recorded on commit 43ff8eb and reviewed by hand. The clock,
 * keys, randomness, environment, RPC node and store are fixed, so any difference is a behavior change.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { format } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BaseError,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAbiItem,
  keccak256,
  parseAbiParameters,
  RpcRequestError,
  toBytes,
  type Address,
  type Hex
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { agreementMessage, recordAgreement } from "../lib/agreement-record";
import { raffleAbi } from "../lib/chain/abi";
import type { WorkflowContext } from "../lib/chain/api-types";
import { workflowMessage } from "../lib/chain/messages";
import { checkInMessage, utcDay, type Store } from "../lib/points";
import { purchaseEvent } from "../lib/purchase-proof";
import { PUBLISHED_TERMS_HASH, TERMS_VERSION } from "../lib/published-terms";
import { deliverPurchaseReceipt, receiptAuthorizationMessage, type ReceiptRequest } from "../lib/receipt-delivery";
import { createReserve } from "../lib/reserve";
import { MemoryStore } from "../lib/store";

type RouteResponse = { status: number; headers: Record<string, string>; text: string; console: string[] };
const expected: Record<string, RouteResponse> = JSON.parse(readFileSync(path.join(__dirname, "fixtures/route-responses.json"), "utf8"));
const results: Record<string, RouteResponse> = {};

const NOW = Date.parse("2026-11-15T12:00:00.000Z");
const context: WorkflowContext = {
  origin: "https://labx.example",
  chainId: 11155111,
  contract: "0x1111111111111111111111111111111111111111",
  termsHash: PUBLISHED_TERMS_HASH,
  termsVersion: TERMS_VERSION
};
const nft: Address = "0x2222222222222222222222222222222222222222";
const seller = privateKeyToAccount(`0x${"11".repeat(32)}`),
  other = privateKeyToAccount(`0x${"22".repeat(32)}`);
/** Upstream error text that names an internal host and a credential. No response or log line may repeat it. */
const RAW = "connect ECONNREFUSED 10.0.0.7:5432 password=hunter2";
const deadline = String(Math.floor(NOW / 1000) + 120);
const cronSecret = "characterization-cron-secret-0123";
const mailKey = "re_characterization_key";
const purchaseHash = keccak256(toBytes("purchase")),
  purchaseBlock: Hex = `0x${"33".repeat(32)}`;
/** The variables the code under test reads. Every case starts with none of them set, so the shell cannot change a response. */
const ENV = [
  "NEXT_PUBLIC_CHAIN_ID",
  "NEXT_PUBLIC_SITE_URL",
  "LABX_STORE",
  "VERCEL",
  "RESEND_API_KEY",
  "RESEND_FROM",
  "CRON_SECRET",
  "LABX_ADMIN_EMAIL",
  "LABX_KEEPER_PRIVATE_KEY",
  "BOT_CHECKIN_TOKEN",
  "ALCHEMY_NFT_API_KEY"
];

type Owner = Address | "unavailable" | "reverts" | "no-code";
const mode: { deployment?: "fails"; owner: Owner; store: Store; chainId?: "fails" } = { owner: seller.address, store: new MemoryStore() };
const brokenStore: Store = {
  get: async () => {
    throw new Error(RAW);
  },
  set: async () => {
    throw new Error(RAW);
  },
  setIfAbsent: async () => {
    throw new Error(RAW);
  }
};

type AbiParameter = { type: string; name?: string; components?: readonly AbiParameter[] };
function zero(param: AbiParameter): unknown {
  if (param.type === "tuple") return Object.fromEntries((param.components ?? []).map(component => [component.name, zero(component)]));
  if (param.type.startsWith("uint") || param.type.startsWith("int")) return 0n;
  if (param.type === "bool") return false;
  if (param.type === "address") return "0x0000000000000000000000000000000000000000";
  if (param.type === "bytes32") return `0x${"00".repeat(32)}`;
  return param.type === "string" ? "" : "0x";
}
const output = (name: "getRafflePolicy" | "getPack") =>
  (getAbiItem({ abi: raffleAbi, name }) as { outputs: readonly AbiParameter[] }).outputs[0];
const policy = { ...(zero(output("getRafflePolicy")) as object), termsHash: PUBLISHED_TERMS_HASH };
const pack = { ...(zero(output("getPack")) as object), name: "Entry" };
/** The finalized purchase the receipt cases prove: two packs of raffle 1, bought by the seller wallet, at log index 0. */
const purchaseLog = {
  address: context.contract,
  blockHash: purchaseBlock,
  blockNumber: "0x64",
  transactionHash: purchaseHash,
  transactionIndex: "0x0",
  logIndex: "0x0",
  removed: false,
  topics: encodeEventTopics({ abi: [purchaseEvent], eventName: "PackPurchased", args: { id: 1n, buyer: seller.address } }),
  data: encodeAbiParameters(parseAbiParameters("uint8, uint32, uint32, uint256, uint256, bool"), [0, 2, 2, 50_000_001n, 10_000_000n, false])
};

/** A fake RPC node. It serves the purchase above, the configured contract answers its policy and pack, and any other contract is the NFT, whose owner `mode` sets. */
function node() {
  return createPublicClient({
    ccipRead: false,
    transport: custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          const [first] = (params ?? []) as [unknown?];
          if (method === "eth_chainId") {
            if (mode.chainId === "fails") throw new Error(RAW);
            return "0xaa36a7";
          }
          if (method === "eth_getTransactionReceipt")
            return {
              status: "0x1",
              transactionHash: purchaseHash,
              blockHash: purchaseBlock,
              blockNumber: "0x64",
              transactionIndex: "0x0",
              logs: [purchaseLog]
            };
          if (method === "eth_getBlockByNumber")
            return { number: first === "finalized" ? "0x65" : first, hash: purchaseBlock, timestamp: "0x1", transactions: [] };
          if (method !== "eth_call") throw new Error(`Unexpected ${method}`);
          const { to, data } = first as { to?: Address; data: Hex };
          // A signature that does not recover to its wallet is checked with a deployless call, which this node answers as invalid.
          if (!to) return "0x00";
          if (to.toLowerCase() === context.contract.toLowerCase()) {
            const { functionName } = decodeFunctionData({ abi: raffleAbi, data });
            if (functionName === "getRafflePolicy") return encodeFunctionResult({ abi: raffleAbi, functionName, result: policy as never });
            if (functionName === "getPack") return encodeFunctionResult({ abi: raffleAbi, functionName, result: pack as never });
            throw new Error(`Unexpected ${functionName}`);
          }
          if (mode.owner === "unavailable") throw new Error(RAW);
          if (mode.owner === "reverts")
            throw Object.assign(new Error("execution reverted: ERC721: invalid token ID"), { code: 3, data: "0x" });
          if (mode.owner === "no-code") return "0x";
          return encodeAbiParameters([{ type: "address" }], [mode.owner]);
        }
      },
      { retryCount: 0 }
    )
  });
}

const lines: string[] = [];
beforeEach(() => {
  for (const name of ENV) vi.stubEnv(name, undefined);
  vi.stubGlobal("fetch", async () => {
    throw new Error("Unexpected fetch");
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  // Counted bytes, so a saved setup's nonce and salt are the same in every run.
  let byte = 0;
  vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
    if (array)
      new Uint8Array(array.buffer, array.byteOffset, array.byteLength).forEach((_, index, bytes) => {
        bytes[index] = byte++ & 0xff;
      });
    return array;
  });
  lines.length = 0;
  for (const method of ["error", "warn", "info", "log", "debug"] as const)
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(`${method}: ${format(...args)}`);
    });
  vi.doMock("@/lib/chain/server", async original => {
    const real = await original<typeof import("../lib/chain/server")>();
    return {
      ...real,
      // The real attestation reads the deployment from the chain. This one runs the route's precheck as the real one does, then serves the fake node.
      serverWorkflow: async (precheck?: Parameters<typeof real.serverWorkflow>[0]) => {
        if (mode.deployment === "fails") throw new Error(RAW);
        await precheck?.({ context });
        return {
          context,
          client: node(),
          block: { number: 1n },
          manifest: { chainId: 11155111, address: context.contract },
          history: null
        };
      }
    };
  });
  vi.doMock("@/lib/store", async original => ({ ...(await original<typeof import("../lib/store")>()), activeStore: () => mode.store }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const specifier of [
    "@/lib/chain/server",
    "@/lib/store",
    "@/lib/notifications/processor",
    "@/lib/notifications/delivery",
    "@/lib/draw-runner/run"
  ])
    vi.doUnmock(specifier);
  vi.resetModules();
  Object.assign(mode, { deployment: undefined, owner: seller.address, store: new MemoryStore(), chainId: undefined });
});

async function record(name: string, response: Response) {
  const result: RouteResponse = {
    status: response.status,
    headers: Object.fromEntries([...response.headers.entries()].sort()),
    text: await response.text(),
    console: [...lines]
  };
  results[name] = result;
  expect(result).toEqual(expected[name]);
}
function post(route: string, body: unknown) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Request(`https://labx.example${route}`, { method: "POST", body: text, headers: { "content-length": String(text.length) } });
}
/** A workflow request for the seller wallet, signed by `signer`. */
async function signed(operation: Parameters<typeof workflowMessage>[0], input: unknown, signer = seller) {
  return {
    address: seller.address,
    input,
    deadline,
    signature: await signer.signMessage({ message: workflowMessage(operation, context, seller.address, input, deadline) })
  };
}
async function receiptRequest(fields: Partial<ReceiptRequest> = {}, signer = seller): Promise<ReceiptRequest> {
  const request: ReceiptRequest = {
    address: seller.address,
    to: "buyer@example.com",
    transactionHash: purchaseHash,
    logIndex: 0,
    deadline,
    signature: "0x",
    ...fields
  };
  return { ...request, signature: await signer.signMessage({ message: receiptAuthorizationMessage(request, context) }) };
}
/** The request identity saveAuthenticatedCommitment derives for the seller. */
function requestIdentity(input: unknown) {
  return keccak256(toBytes(JSON.stringify([context.chainId, context.contract.toLowerCase(), seller.address.toLowerCase(), input])));
}
/** Saves a recorded agreement for raffle 1, one for raffle 2 whose signature no longer verifies, and a delivered receipt. */
async function saveRecords(store: Store) {
  for (const pieceId of ["1", "2"]) {
    const agreement = {
      address: seller.address,
      pieceId,
      terms: true,
      rules: true,
      age: true,
      termsHash: PUBLISHED_TERMS_HASH,
      deadline,
      signature: "0x" as Hex
    };
    const { key } = await recordAgreement(
      store,
      { ...agreement, signature: await seller.signMessage({ message: agreementMessage(agreement, context) }) },
      context,
      NOW
    );
    if (pieceId === "2") {
      const saved = JSON.parse((await store.get(key))!);
      await store.set(key, JSON.stringify({ ...saved, signature: await other.signMessage({ message: saved.message }) }));
    }
  }
  await deliverPurchaseReceipt(
    store,
    await receiptRequest(),
    context,
    node(),
    async () => true,
    "LABx <receipts@example.com>",
    createHash("sha256").update(mailKey).digest("hex"),
    NOW
  );
}

const commitmentInput = { nft, tokenId: "1", publicSummary: "Escrowed NFT prize.", privateCommitment: "Private draw note" };
const alchemyPage = {
  ownedNfts: [
    {
      tokenType: "ERC721",
      tokenId: "1",
      name: "Piece one",
      contract: { address: nft, name: "Characterization collection", tokenType: "ERC721" },
      image: { cachedUrl: "https://nft-cdn.alchemy.com/eth-sepolia/piece-one" }
    }
  ],
  pageKey: "next-page"
};

describe("API route responses", () => {
  it.each([
    ["ok", {}],
    ["malformed", { input: {} }],
    ["deployment-fails", { deployment: "fails" }],
    ["other-signer", { signer: other }],
    ["store-broken", { store: brokenStore }],
    ["owner-other", { owner: other.address }],
    ["owner-reverts", { owner: "reverts" }],
    ["owner-no-code", { owner: "no-code" }],
    ["owner-unavailable", { owner: "unavailable" }]
  ] as const)(
    "reserve %s",
    async (name, o: { input?: unknown; deployment?: "fails"; signer?: typeof seller; store?: Store; owner?: Owner }) => {
      Object.assign(mode, { deployment: o.deployment, owner: o.owner ?? seller.address, store: o.store ?? new MemoryStore() });
      const { POST } = await import("../app/api/reserve/route");
      await record(`reserve ${name}`, await POST(post("/api/reserve", await signed("commitment", o.input ?? commitmentInput, o.signer))));
    }
  );

  it.each(["ok", "malformed", "deployment-fails", "other-signer", "store-broken", "missing", "other-seller"] as const)(
    "reserve/reveal %s",
    async name => {
      const store = new MemoryStore();
      const { commit } = await createReserve(store, {
        ...commitmentInput,
        seller: name === "other-seller" ? other.address : seller.address,
        chainId: 11155111n,
        labx: context.contract
      });
      Object.assign(mode, {
        deployment: name === "deployment-fails" ? "fails" : undefined,
        store: name === "store-broken" ? brokenStore : name === "missing" ? new MemoryStore() : store
      });
      const { POST } = await import("../app/api/reserve/reveal/route");
      await record(
        `reserve/reveal ${name}`,
        await POST(
          post(
            "/api/reserve/reveal",
            await signed(
              "commitment recovery",
              { commit: name === "malformed" ? "nope" : commit },
              name === "other-signer" ? other : seller
            )
          )
        )
      );
    }
  );

  it.each(["ok", "malformed", "deployment-fails", "missing", "other-signer", "store-broken"] as const)(
    "reserve/preparation %s",
    async name => {
      const store = new MemoryStore();
      if (name === "ok" || name === "other-signer")
        await createReserve(store, {
          ...commitmentInput,
          seller: seller.address,
          chainId: 11155111n,
          labx: context.contract,
          requestIdentity: requestIdentity(commitmentInput)
        });
      Object.assign(mode, {
        deployment: name === "deployment-fails" ? "fails" : undefined,
        store: name === "store-broken" ? brokenStore : store
      });
      const { POST } = await import("../app/api/reserve/preparation/route");
      const input = name === "malformed" ? {} : { requestIdentity: requestIdentity(commitmentInput), nft, tokenId: "1" };
      await record(
        `reserve/preparation ${name}`,
        await POST(post("/api/reserve/preparation", await signed("preparation recovery", input, name === "other-signer" ? other : seller)))
      );
    }
  );

  it.each(["ok", "malformed", "deployment-fails", "other-signer", "store-broken", "not-json", "oversize", "with-records"] as const)(
    "records %s",
    async name => {
      Object.assign(mode, {
        deployment: name === "deployment-fails" ? "fails" : undefined,
        store: name === "store-broken" ? brokenStore : new MemoryStore()
      });
      if (name === "store-broken" || name === "with-records") vi.stubEnv("RESEND_API_KEY", mailKey);
      if (name === "with-records") await saveRecords(mode.store);
      const { POST } = await import("../app/api/records/route");
      if (name === "not-json") return record(`records ${name}`, await POST(post("/api/records", "{")));
      if (name === "oversize") return record(`records ${name}`, await POST(post("/api/records", "x".repeat(70_000))));
      const input =
        name === "malformed"
          ? { raffleIds: "1" }
          : name === "with-records"
            ? { raffleIds: ["1", "2", "3"], purchases: [{ transactionHash: purchaseHash, logIndex: 0 }] }
            : { raffleIds: ["1"], purchases: [] };
      await record(
        `records ${name}`,
        await POST(post("/api/records", await signed("private records", input, name === "other-signer" ? other : seller)))
      );
    }
  );

  it.each(["ok", "malformed", "deployment-fails", "other-signer", "store-broken"] as const)("agreements %s", async name => {
    Object.assign(mode, {
      deployment: name === "deployment-fails" ? "fails" : undefined,
      store: name === "store-broken" ? brokenStore : new MemoryStore()
    });
    const { POST } = await import("../app/api/agreements/route");
    const body = {
      address: seller.address,
      pieceId: "1",
      terms: true,
      rules: true,
      age: true,
      termsHash: PUBLISHED_TERMS_HASH,
      deadline,
      signature: "0x" as Hex
    };
    const signature = await (name === "other-signer" ? other : seller).signMessage({ message: agreementMessage(body, context) });
    await record(
      `agreements ${name}`,
      await POST(post("/api/agreements", name === "malformed" ? { ...body, pieceId: "x", signature } : { ...body, signature }))
    );
  });

  it.each([
    "not-configured",
    "malformed",
    "invalid-email",
    "invalid-log-index",
    "other-signer",
    "purchase-unverified",
    "deployment-fails",
    "store-broken",
    "delivered",
    "not-delivered",
    "repeated"
  ] as const)("email/receipt %s", async name => {
    if (name !== "not-configured") {
      vi.stubEnv("RESEND_API_KEY", mailKey);
      vi.stubEnv("RESEND_FROM", "LABx <receipts@example.com>");
    }
    const delivers = name === "delivered" || name === "not-delivered" || name === "repeated";
    Object.assign(mode, {
      deployment: name === "deployment-fails" ? "fails" : undefined,
      store: name === "store-broken" ? brokenStore : new MemoryStore(),
      chainId: delivers ? undefined : "fails"
    });
    if (delivers)
      vi.stubGlobal("fetch", async () =>
        name === "not-delivered" ? new Response("{}", { status: 500 }) : Response.json({ id: "characterization-email" })
      );
    const { POST } = await import("../app/api/email/receipt/route");
    const body =
      name === "malformed"
        ? { ...(await receiptRequest()), logIndex: "0" }
        : await receiptRequest(
            name === "invalid-email" ? { to: "buyer@example" } : name === "invalid-log-index" ? { logIndex: -1 } : {},
            name === "other-signer" ? other : seller
          );
    if (name === "repeated") await POST(post("/api/email/receipt", body));
    await record(`email/receipt ${name}`, await POST(post("/api/email/receipt", body)));
  });

  it.each(["ok", "deployment-fails"] as const)("workflow/context %s", async name => {
    mode.deployment = name === "deployment-fails" ? "fails" : undefined;
    const { GET } = await import("../app/api/workflow/context/route");
    await record(`workflow/context ${name}`, await GET());
  });

  it.each(["ok", "persistent", "invalid", "store-broken"] as const)("points %s", async name => {
    if (name === "persistent") vi.stubEnv("LABX_STORE", "neon");
    mode.store = name === "store-broken" ? brokenStore : new MemoryStore();
    const { GET } = await import("../app/api/points/route");
    await record(
      `points ${name}`,
      await GET(new Request(`https://labx.example/api/points?address=${name === "invalid" ? "0x12" : seller.address}`))
    );
  });

  it.each(["oversize", "malformed", "wrong-token", "bad-signature", "store-broken", "ok", "repeat"] as const)(
    "bot/check-in %s",
    async name => {
      vi.stubEnv("BOT_CHECKIN_TOKEN", "bot-secret");
      mode.store = name === "store-broken" ? brokenStore : new MemoryStore();
      const { POST } = await import("../app/api/bot/check-in/route");
      const signature = await seller.signMessage({ message: checkInMessage(seller.address, utcDay(NOW)) });
      const body =
        name === "oversize"
          ? "x".repeat(70_000)
          : name === "malformed"
            ? { address: [seller.address], signature }
            : { address: seller.address, signature: name === "bad-signature" ? "0x12" : signature };
      const request = () =>
        new Request("https://labx.example/api/bot/check-in", {
          method: "POST",
          headers: { "x-labx-bot-token": name === "wrong-token" ? "nope" : "bot-secret" },
          body: typeof body === "string" ? body : JSON.stringify(body)
        });
      if (name === "repeat") await POST(request());
      await record(`bot/check-in ${name}`, await POST(request()));
    }
  );

  it("amoe", async () => {
    await record("amoe/challenge", await (await import("../app/api/amoe/challenge/route")).POST());
    await record("amoe/claim", await (await import("../app/api/amoe/claim/route")).POST());
  });

  it.each([
    ["ok", "", async () => ({ kind: "available", items: [], range: null, fresh: true })],
    ["bad-cursor", "?cursor=zz", async () => ({})],
    ["limit-zero", "?limit=0", async () => ({})],
    ["limit-51", "?limit=51", async () => ({})],
    ["limit-50", "?limit=50", async () => ({ kind: "available", items: [], range: null, fresh: true })],
    [
      "read-fails",
      "",
      async () => {
        throw new Error(RAW);
      }
    ],
    ["rate-limited", "", "rate"]
  ] as const)("notifications %s", async (name, query, read) => {
    const { createNotificationsHandler } = await import("../lib/notifications/http");
    const { NotificationRateLimitError } = await import("../lib/notifications/public-feed");
    const handler = createNotificationsHandler({
      read:
        read === "rate"
          ? async () => {
              throw new NotificationRateLimitError();
            }
          : (read as never),
      trustedVercel: false
    });
    await record(`notifications ${name}`, await handler(new Request(`https://labx.example/api/notifications${query}`)));
  });

  it.each([
    "no-secret",
    "short-secret",
    "bad-bearer",
    "mail-not-configured",
    "source-fails",
    "source-timeout",
    "processing-store-fails",
    "processing-rpc-fails",
    "ok",
    "degraded",
    "reconciliation-required"
  ] as const)("cron/notifications GET %s", async name => {
    if (name !== "no-secret") vi.stubEnv("CRON_SECRET", name === "short-secret" ? "short" : cronSecret);
    if (name !== "mail-not-configured") {
      vi.stubEnv("RESEND_API_KEY", mailKey);
      vi.stubEnv("RESEND_FROM", "LABx <ops@example.com>");
    }
    const { ADMIN_NOTIFICATION_RECIPIENT } = await import("../lib/notifications/delivery");
    vi.stubEnv("LABX_ADMIN_EMAIL", ADMIN_NOTIFICATION_RECIPIENT);
    vi.doMock("@/lib/notifications/processor", async original => ({
      ...(await original<typeof import("../lib/notifications/processor")>()),
      processNotifications: async ({ store }: { store: Store }) => {
        if (name === "processing-store-fails") await store.get("characterization");
        if (name === "processing-rpc-fails") throw new BaseError(RAW);
        return {
          status: name === "degraded" || name === "reconciliation-required" ? name : "ok",
          activationBlock: "1",
          finalizedBlock: "2",
          ingestedPages: 1,
          ingestedEvents: 0,
          checkedEvents: 0,
          sends: 0,
          accepted: 0,
          pending: 0,
          processingFailures: 0,
          reconciliationRequired: 0,
          ingestionNextBlock: "3",
          retryNextBlock: "3",
          ingestion: { status: "idle" }
        };
      }
    }));
    // Imported after the module reset, so the handler checks errors against this same class.
    const { NotificationRpcTimeoutError } = await import("../lib/notifications/events");
    const { createNotificationCronHandler } = await import("../lib/notifications/http");
    const handler = createNotificationCronHandler({
      store: () => (name === "processing-store-fails" ? brokenStore : new MemoryStore()),
      source: async () => {
        if (name === "source-fails") throw new Error(RAW);
        if (name === "source-timeout") throw new NotificationRpcTimeoutError();
        return { deployment: "11155111:0x11" } as never;
      },
      sender: () => async () => true
    });
    await record(
      `cron/notifications GET ${name}`,
      await handler(
        new Request("https://labx.example/api/cron/notifications", {
          headers: { authorization: `Bearer ${name === "bad-bearer" ? "nope" : cronSecret}` }
        })
      )
    );
  });

  it.each(["bad-bearer", "body", "source-fails", "ok", "pending", "reconciliation-required"] as const)(
    "cron/notifications POST %s",
    async name => {
      vi.stubEnv("CRON_SECRET", cronSecret);
      vi.stubEnv("RESEND_API_KEY", mailKey);
      vi.stubEnv("RESEND_FROM", "LABx <ops@example.com>");
      const { ADMIN_NOTIFICATION_RECIPIENT } = await import("../lib/notifications/delivery");
      vi.stubEnv("LABX_ADMIN_EMAIL", ADMIN_NOTIFICATION_RECIPIENT);
      const key = "raffle-notification-test:characterization";
      vi.doMock("@/lib/notifications/delivery", async original => ({
        ...(await original<typeof import("../lib/notifications/delivery")>()),
        deliverAdminConnectionTest: async () =>
          name === "pending"
            ? { status: "pending", key }
            : name === "reconciliation-required"
              ? { status: "reconciliation-required", reason: "retry-window-ended", key }
              : { status: "accepted", repeated: false, key }
      }));
      const { createNotificationConnectionTestHandler } = await import("../lib/notifications/http");
      const handler = createNotificationConnectionTestHandler({
        store: () => new MemoryStore(),
        source: async () => {
          if (name === "source-fails") throw new Error(RAW);
          return { deployment: "11155111:0x11" } as never;
        },
        sender: () => async () => true
      });
      await record(
        `cron/notifications POST ${name}`,
        await handler(
          new Request("https://labx.example/api/cron/notifications", {
            method: "POST",
            body: name === "body" ? "x" : "",
            headers: { authorization: `Bearer ${name === "bad-bearer" ? "nope" : cronSecret}` }
          })
        )
      );
    }
  );

  it.each([
    "no-secret",
    "bad-bearer",
    "missing-key",
    "malformed-key",
    "chain-fails",
    "chain-rpc-fails",
    "privileged",
    "run-fails",
    "ok"
  ] as const)("cron/draw %s", async name => {
    if (name !== "no-secret") vi.stubEnv("CRON_SECRET", cronSecret);
    const runner = privateKeyToAccount(`0x${"33".repeat(32)}`);
    if (name !== "missing-key") vi.stubEnv("LABX_KEEPER_PRIVATE_KEY", name === "malformed-key" ? "0x1234" : `0x${"33".repeat(32)}`);
    vi.doMock("@/lib/draw-runner/run", async original => ({
      ...(await original<typeof import("../lib/draw-runner/run")>()),
      runDraw: async () => {
        if (name === "run-fails") throw new Error(RAW);
        return { ok: true, status: "complete", runner: runner.address, sends: 0, items: [], nextCursor: "1" };
      }
    }));
    const { createDrawCronHandler } = await import("../lib/draw-runner/http");
    const handler = createDrawCronHandler({
      store: () => new MemoryStore(),
      now: () => NOW,
      chain: async () => {
        if (name === "chain-fails") throw new Error(RAW);
        if (name === "chain-rpc-fails")
          throw new RpcRequestError({ body: { method: "eth_getCode" }, error: { code: -32000, message: RAW }, url: "https://rpc.example" });
        return {
          runner: runner.address,
          contract: context.contract,
          privilegedAddresses: async () => (name === "privileged" ? [runner.address] : [])
        } as never;
      }
    });
    await record(
      `cron/draw ${name}`,
      await handler(
        new Request("https://labx.example/api/cron/draw", {
          headers: { authorization: `Bearer ${name === "bad-bearer" ? "nope" : cronSecret}` }
        })
      )
    );
  });

  it.each(["invalid", "not-configured", "ok", "upstream-error", "rate-limited"] as const)("wallet-nfts %s", async name => {
    if (name === "ok" || name === "upstream-error") {
      vi.stubEnv("ALCHEMY_NFT_API_KEY", "characterization_key");
      vi.stubGlobal("fetch", async () => (name === "ok" ? Response.json(alchemyPage) : new Response("upstream failure", { status: 500 })));
    }
    const { GET } = await import("../app/api/wallet-nfts/route");
    const request = () => new Request(`https://labx.example/api/wallet-nfts?owner=${name === "invalid" ? "0x12" : seller.address}`);
    // Thirty requests in a minute fill one client's window, so the next is refused.
    if (name === "rate-limited") for (let sent = 0; sent < 30; sent++) await GET(request());
    await record(`wallet-nfts ${name}`, await GET(request()));
  });

  it("covers every recorded case", () => {
    expect(Object.keys(results).sort()).toEqual(Object.keys(expected).sort());
  });
});
