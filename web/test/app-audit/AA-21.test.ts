/**
 * AA-21 regression: a gas estimate the RPC could not answer is not a revert. checkNetworkFee maps every eth_estimateGas
 * rejection other than missing funds to "This transaction would fail on the network right now…", so a rate limit, a 5xx,
 * a dropped connection or a lagging backend's "header not found" at the pinned block reads as a definite failure, and the
 * automatic purchase after the USDC approval ends on it. Expected: the same refusal before the wallet (a NotSentError),
 * worded as a temporary network problem, while a real revert keeps its sentence.
 *
 * The client is built the way lib/chain/browser.ts builds it for Sepolia (browserReadTransport with Sepolia's history
 * refusal, no chain), over a local JSON-RPC node on 127.0.0.1. checkNetworkFee is called the way service.ts submit calls
 * it, at the block the fresh simulation used.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPublicClient, numberToHex } from "viem";
import { browserReadTransport } from "../../lib/chain/history-rpc";
import { checkNetworkFee, PRIORITY_FEE_FLOOR } from "../../lib/chain/network-fee";
import { NETWORKS } from "../../lib/chain/networks";
import { NotSentError } from "../../lib/chain/submission-errors";

const ACCOUNT = "0x0dae6E01A88826b4E77d717d9639B64F749C0152";
const CONTRACT = "0x8b0332D0ca48908e174F42eA1b3123e63f3F4327";
/** The block the purchase's fresh simulation read. submit pins the balance and the estimate to it. */
const PINNED = 9_000_000n;
const BUY_PACK_GAS = 968_194n;
const purchase = { account: ACCOUNT, to: CONTRACT, data: "0x12345678", value: 0n, blockNumber: PINNED } as const;
const WOULD_FAIL = "This transaction would fail on the network right now, so your wallet wasn't opened. Refresh and try again.";
/** Any sentence saying the network or its RPC could not answer for now, rather than that the transaction would fail. */
const TEMPORARY = /temporar|moment|busy|unavailable|reach|respond|answer|connect/i;

type Estimate = "gas" | "revert" | "429" | "503" | "dropped" | "header not found";
let estimate: Estimate = "gas";
const calls: { method: string; params: readonly unknown[] }[] = [];

/** Sepolia's answers (base fee 15 wei, tip 2 wei) and 1 ETH for the buyer. eth_estimateGas answers as `estimate` says. */
const node = createServer((request, response) => {
  let raw = "";
  request.on("data", chunk => {
    raw += chunk;
  });
  request.on("end", () => {
    const { id, method, params } = JSON.parse(raw) as { id: number; method: string; params: readonly unknown[] };
    calls.push({ method, params });
    const json = (body: object) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
    };
    const text = (status: number, body: string) => {
      response.writeHead(status, { "content-type": "text/plain" });
      response.end(body);
    };
    if (method === "eth_getBlockByNumber")
      return json({
        result: {
          number: numberToHex(PINNED),
          hash: `0x${"11".repeat(32)}`,
          timestamp: numberToHex(1_800_000_000n),
          baseFeePerGas: numberToHex(15n)
        }
      });
    if (method === "eth_maxPriorityFeePerGas") return json({ result: numberToHex(2n) });
    if (method === "eth_getBalance") return json({ result: numberToHex(10n ** 18n) });
    if (method !== "eth_estimateGas") return json({ error: { code: -32601, message: `unexpected method ${method}` } });
    switch (estimate) {
      case "gas":
        return json({ result: numberToHex(BUY_PACK_GAS) });
      // geth's answer for a call that reverts.
      case "revert":
        return json({ error: { code: 3, message: "execution reverted", data: "0x" } });
      // A gateway in front of the node refusing the request.
      case "429":
        return text(429, "Too Many Requests");
      case "503":
        return text(503, "Service Unavailable");
      case "dropped":
        request.socket.destroy();
        return;
      // geth's answer for a block it has not imported yet: a load-balanced backend one block behind the pinned block.
      case "header not found":
        return json({ error: { code: -32000, message: "header not found" } });
    }
  });
});

let client: Parameters<typeof checkNetworkFee>[0];
beforeAll(async () => {
  await new Promise<void>(resolve => node.listen(0, "127.0.0.1", resolve));
  const rpc = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;
  client = createPublicClient({ transport: browserReadTransport(rpc, { ...NETWORKS[11155111].history!, rpc }) });
});
afterAll(async () => {
  await new Promise(resolve => node.close(resolve));
});
beforeEach(() => {
  calls.length = 0;
  estimate = "gas";
});

const estimates = () => calls.filter(call => call.method === "eth_estimateGas");
const refusal = (): Promise<unknown> =>
  checkNetworkFee(client, 11155111, purchase).then(
    () => null,
    (error: unknown) => error
  );

describe("AA-21: an RPC that cannot answer the gas estimate is not a revert", () => {
  it("control: a healthy RPC lets the purchase through with Sepolia's suggested fees, estimated at the pinned block", async () => {
    await expect(checkNetworkFee(client, 11155111, purchase)).resolves.toEqual({
      maxFeePerGas: 30n + PRIORITY_FEE_FLOOR,
      maxPriorityFeePerGas: PRIORITY_FEE_FLOOR
    });
    expect(calls.map(call => call.method).sort()).toEqual([
      "eth_estimateGas",
      "eth_getBalance",
      "eth_getBlockByNumber",
      "eth_maxPriorityFeePerGas"
    ]);
    expect(estimates().map(call => call.params[1])).toEqual([numberToHex(PINNED)]);
  });

  it("control: a real revert is refused before the wallet with the would-fail sentence", async () => {
    estimate = "revert";
    const error = await refusal();
    expect(error).toBeInstanceOf(NotSentError);
    expect((error as Error).message).toBe(WOULD_FAIL);
  });

  it.each<[string, Estimate]>([
    ["an HTTP 429 rate limit", "429"],
    ["an HTTP 503 from the RPC gateway", "503"],
    ["a dropped connection", "dropped"],
    ["a backend one block behind answering header not found at the pinned block", "header not found"]
  ])("reports %s as a temporary network problem, still before the wallet", async (_name, failure) => {
    estimate = failure;
    const error = await refusal();
    // The estimate was asked at the pinned block and the RPC gave no verdict on the transaction.
    expect(estimates()[0]?.params[1]).toBe(numberToHex(PINNED));
    // Nothing is sent either way.
    expect(error).toBeInstanceOf(NotSentError);
    expect((error as Error).message).not.toBe(WOULD_FAIL);
    expect((error as Error).message).toMatch(TEMPORARY);
  });
});
