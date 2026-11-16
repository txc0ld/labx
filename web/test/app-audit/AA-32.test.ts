/**
 * AA-32 regression: a receipt slot is reserved before the send and never released (receipt-delivery.ts:43; the store has
 * no delete), so three addresses the mail provider never acknowledged use up the purchase's three slots. A fourth address
 * is then refused with "Receipt already went to three addresses." (:52) although nothing was delivered. Once the 23 h
 * retry window ends or RESEND_API_KEY changes, the three slots are unconfirmed for good (:56-57, :84-87), private records
 * report the purchase full, and the receipts page offers no send (PrivateRecordsPanel.tsx:171).
 *
 * Expected: the answer to a fourth address does not say the receipt was sent when none was delivered. Whether a slot may
 * be retried after 23 h is ambiguity 2 of docs/audits/state-machines.md, so the lockout is asserted only as today's state,
 * to show that each trigger took effect.
 *
 * deliverPurchaseReceipt and privateRecords run as /api/email/receipt and /api/records call them: the app's MemoryStore,
 * the real Resend sender over a stubbed fetch (the provider answers 503 while it is down), a finalized purchase from a fake
 * chain reader, and an explicit clock. The route forwards a refusal that starts with "Receipt " unchanged (route.ts:23),
 * and the receipts page shows it as its alert.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, encodeEventTopics, parseAbiParameters, verifyMessage, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { workflowMessage } from "@/lib/chain/messages";
import { privateRecords } from "@/lib/private-records";
import { PUBLISHED_TERMS_HASH, TERMS_VERSION } from "@/lib/published-terms";
import { purchaseEvent, type PurchaseReader } from "@/lib/purchase-proof";
import { deliverPurchaseReceipt, receiptAuthorizationMessage, resendSender, type ReceiptRequest } from "@/lib/receipt-delivery";
import type { RequestContext } from "@/lib/request-auth";
import { MemoryStore } from "@/lib/store";

const START = 1_800_000_000_000;
const MINUTE = 60_000,
  HOUR = 60 * MINUTE;
const buyer = privateKeyToAccount(generatePrivateKey());
const contract: Address = "0x1111111111111111111111111111111111111111";
const transactionHash: Hex = `0x${"22".repeat(32)}`;
const blockHash: Hex = `0x${"33".repeat(32)}`;
const context: RequestContext = { origin: "https://labx.example", chainId: 11155111, contract };
const workflow = { ...context, termsHash: PUBLISHED_TERMS_HASH, termsVersion: TERMS_VERSION };
const from = "LABx <receipts@labx.example>";
const KEY = "re_aa32_fixture_not_a_key",
  ROTATED = "re_aa32_rotated_fixture_not_a_key";
/** The buyer's typo, the corrected address, a work address, and the address tried after them. */
const TYPO = "buyer@exmaple.com",
  CORRECTED = "buyer@example.com",
  WORK = "work@example.com",
  FOURTH = "home@example.com";
const NOT_ACKNOWLEDGED = "Receipt delivery was not acknowledged; retry the same purchase and email.";
/** Wording that says the receipt was already sent, like today's "Receipt already went to three addresses." */
const SAYS_SENT = /\bwent\b|already (been )?(sent|delivered)/i;

/** A finalized PackPurchased event for the buyer, log 3 of the configured contract. */
const chain: PurchaseReader = {
  getChainId: async () => 11155111,
  getTransactionReceipt: async () => ({
    status: "success",
    transactionHash,
    blockHash,
    blockNumber: 100n,
    logs: [
      {
        address: contract,
        logIndex: 3,
        topics: encodeEventTopics({ abi: [purchaseEvent], eventName: "PackPurchased", args: { id: 1n, buyer: buyer.address } }) as Hex[],
        data: encodeAbiParameters(parseAbiParameters("uint8, uint32, uint32, uint256, uint256, bool"), [
          0,
          2,
          2,
          50_000_001n,
          10_000_000n,
          false
        ])
      }
    ]
  }),
  getBlock: async args => ({ number: "blockTag" in args ? 101n : args.blockNumber, hash: blockHash }),
  readContract: async () => ({ name: "Entry" })
};

/** Resend as the sender reaches it: down answers 503, up accepts with a message id. Every request is recorded. */
let provider: "down" | "up" = "down";
const mail: { to: string; key: string | null }[] = [];
beforeEach(() => {
  provider = "down";
  mail.length = 0;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== "https://api.resend.com/emails") throw new Error(`AA-32 refuses a request to ${url}.`);
    mail.push({ to: (JSON.parse(String(init?.body)) as { to: string }).to, key: new Headers(init?.headers).get("Idempotency-Key") });
    return provider === "up" ? Response.json({ id: `fixture-${mail.length}` }) : new Response("Service Unavailable", { status: 503 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** The provider key identity both routes derive from RESEND_API_KEY. */
function transport(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

/** /api/email/receipt's call for the buyer's signed request. Returns what the receipts page shows: the refusal, the reason
 * nothing was acknowledged, or Sent. */
async function emailReceipt(store: MemoryStore, to: string, at: number, key = KEY): Promise<string> {
  const input: ReceiptRequest = {
    address: buyer.address,
    to,
    transactionHash,
    logIndex: 3,
    deadline: String(Math.floor(at / 1000) + 60),
    signature: "0x"
  };
  input.signature = await buyer.signMessage({ message: receiptAuthorizationMessage(input, context) });
  try {
    const result = await deliverPurchaseReceipt(store, input, context, chain, resendSender(key), from, transport(key), at);
    return result.delivered ? "Sent" : result.reason || "Receipt delivery was not acknowledged.";
  } catch (error) {
    return error instanceof Error ? error.message : "Receipt delivery failed.";
  }
}

/** /api/records' receipt rows for the purchase, signed by the buyer. */
async function receiptRows(store: MemoryStore, at: number, key = KEY) {
  const selection = { raffleIds: [], purchases: [{ transactionHash, logIndex: 3 }] };
  const deadline = String(Math.floor(at / 1000) + 60);
  const signature = await buyer.signMessage({ message: workflowMessage("private records", workflow, buyer.address, selection, deadline) });
  return (
    await privateRecords(
      store,
      { address: buyer.address, input: selection, deadline, signature },
      workflow,
      verifyMessage,
      transport(key),
      at
    )
  ).receipts;
}

/** During a provider outage the buyer tries the typo, then the corrected address, then a work address. */
async function threeUnacknowledgedAddresses(store: MemoryStore) {
  for (const [index, to] of [TYPO, CORRECTED, WORK].entries())
    expect(await emailReceipt(store, to, START + index * MINUTE)).toBe(NOT_ACKNOWLEDGED);
  // Control: the provider was asked once per address, each under its own idempotency key, and accepted none.
  expect(mail.map(item => item.to)).toEqual([TYPO, CORRECTED, WORK]);
  expect(new Set(mail.map(item => item.key)).size).toBe(3);
}

describe("AA-32: receipt slots used by sends the provider never acknowledged", () => {
  it("does not tell the buyer the receipt went to three addresses when none was delivered", async () => {
    const store = new MemoryStore();
    await threeUnacknowledgedAddresses(store);
    const at = START + 3 * MINUTE;
    // Control: each address holds a slot, none was delivered, and the purchase is full.
    expect(await receiptRows(store, at)).toEqual([
      { transactionHash, logIndex: 3, sent: [TYPO, CORRECTED, WORK].map(to => ({ to, status: "pending" })), full: true }
    ]);
    expect(await emailReceipt(store, FOURTH, at), "nothing was delivered").not.toMatch(SAYS_SENT);
  });

  it.each([
    { trigger: "23 hours after the last attempt", at: START + 2 * MINUTE + 23 * HOUR, key: KEY },
    { trigger: "after RESEND_API_KEY rotates", at: START + 3 * MINUTE, key: ROTATED }
  ])("does not claim delivery once no address can be retried, $trigger", async ({ at, key }) => {
    const store = new MemoryStore();
    await threeUnacknowledgedAddresses(store);
    provider = "up";
    // Today's state, which ambiguity 2 governs: all three slots are unconfirmed for good and the purchase is full, so the
    // receipts page shows "Not confirmed" and no Email receipt button. The provider being back does not help: the
    // corrected address is refused without a send.
    expect(await receiptRows(store, at, key)).toEqual([
      { transactionHash, logIndex: 3, sent: [TYPO, CORRECTED, WORK].map(to => ({ to, status: "unconfirmed" })), full: true }
    ]);
    expect(await emailReceipt(store, CORRECTED, at, key)).toMatch(/^Receipt delivery needs reconciliation/);
    expect(mail).toHaveLength(3);
    expect(await emailReceipt(store, FOURTH, at, key), "nothing was delivered").not.toMatch(SAYS_SENT);
  });
});
