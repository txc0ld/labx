/**
 * AA-07 regression: the purchase receipt email names the membership tier the buyer chose and shows USDC amounts the
 * way checkout shows them. verifiedPurchase labels the pack with the event's zero-based packId ("Pack #0 x 2") and the
 * email repeats formatUnits output ("50 USDC", "2.5 USDC"), while checkout shows "Entry × 2", "50.00 USDC" and "2.50 USDC".
 */
import { describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, encodeEventTopics, parseAbiParameters, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { formatUsdcAmount } from "../../components/workflow/format";
import { STANDARD_MEMBERSHIP_TIERS } from "../../lib/membership-tiers";
import { purchaseEvent, type PurchaseReader } from "../../lib/purchase-proof";
import { deliverPurchaseReceipt, receiptAuthorizationMessage, type MailPayload, type ReceiptRequest } from "../../lib/receipt-delivery";
import type { RequestContext } from "../../lib/request-auth";

const now = 1_800_000_000_000;
const buyer = privateKeyToAccount(generatePrivateKey());
const contract = "0x1111111111111111111111111111111111111111" as Address;
const transactionHash = `0x${"22".repeat(32)}` as Hex;
const blockHash = `0x${"33".repeat(32)}` as Hex;
const context: RequestContext = { origin: "https://labx.example", chainId: 11155111, contract };
const from = "LABx <receipt@labx.example>";
const transport = "44".repeat(32);

class MemoryStore {
  map = new Map<string, string>();
  async get(key: string) {
    return this.map.get(key) ?? null;
  }
  async set(key: string, value: string) {
    this.map.set(key, value);
  }
  async setIfAbsent(entries: Record<string, string>) {
    if (Object.keys(entries).some(key => this.map.has(key))) return false;
    for (const [key, value] of Object.entries(entries)) this.map.set(key, value);
    return true;
  }
}

type Purchase = { packId: number; qty: number; entries: number; principal: bigint; fee: bigint };

/** The RPC view of a finalized PackPurchased log for raffle 1 from the configured contract. */
function chain(purchase: Purchase): PurchaseReader {
  return {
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
            purchase.packId,
            purchase.qty,
            purchase.entries,
            purchase.principal,
            purchase.fee,
            false
          ])
        }
      ]
    }),
    getBlock: async args => ({ number: "blockTag" in args ? 101n : args.blockNumber, hash: blockHash }),
    // Raffle 1 offers the five standard tiers, in order.
    readContract: async ({ address, functionName, args }) => {
      if (address !== contract || functionName !== "getPack" || args[0] !== 1n) throw new Error("unexpected read");
      return { name: STANDARD_MEMBERSHIP_TIERS[args[1]]! };
    }
  };
}

/** Sends the buyer's signed receipt request and returns the email handed to the mail provider. */
async function emailFor(purchase: Purchase, reader = chain(purchase)): Promise<MailPayload> {
  const input: ReceiptRequest = {
    address: buyer.address,
    to: "buyer@example.com",
    transactionHash,
    logIndex: 3,
    deadline: String(Math.floor(now / 1000) + 60),
    signature: "0x"
  };
  input.signature = await buyer.signMessage({ message: receiptAuthorizationMessage(input, context) });
  const send = vi.fn(async (_payload: MailPayload, _key: string) => true);
  await expect(deliverPurchaseReceipt(new MemoryStore(), input, context, reader, send, from, transport, now)).resolves.toEqual({
    delivered: true,
    repeated: false
  });
  expect(send).toHaveBeenCalledOnce();
  return send.mock.calls[0][0];
}

/** The HTML part as the buyer reads it, without tags. */
function visible(html: string) {
  return html.replace(/<[^>]+>/g, "");
}

/** The trigger: 2 × Entry at 25 USDC, so 50 USDC for the memberships and a 2.50 USDC processing fee. */
const twoEntry: Purchase = { packId: 0, qty: 2, entries: 2, principal: 50_000_000n, fee: 2_500_000n };

describe("AA-07 purchase receipt wording", () => {
  it("shows the amounts as checkout does, with two decimals", async () => {
    // Control: checkout shows this purchase as 50.00 and 2.50 USDC.
    expect(formatUsdcAmount(twoEntry.principal)).toBe("50.00");
    expect(formatUsdcAmount(twoEntry.fee)).toBe("2.50");

    const email = await emailFor(twoEntry);
    // Control: the email was built from this finalized event.
    expect(email.text).toContain("Raffle #1");
    expect(email.text).toContain("Bonus entries: 2");

    for (const body of [email.text, visible(email.html)]) {
      expect(body).toMatch(/(?<![\d.,])50\.00 USDC/);
      expect(body).toMatch(/processing fee\b[^\d\n]*2\.50 USDC/i);
    }
  });

  it.each([
    [0, "Entry"],
    [1, "Bronze"],
    [2, "Silver"],
    [3, "Gold"],
    [4, "Platinum"]
  ] as const)("names packId %i as 2 × %s, not by its contract index", async (packId, tier) => {
    // Control: standard raffles list the five tiers in this order, so packId is an index into this list.
    expect(STANDARD_MEMBERSHIP_TIERS[packId]).toBe(tier);

    const email = await emailFor({ ...twoEntry, packId });
    for (const body of [email.text, visible(email.html)]) {
      expect(body).toMatch(new RegExp(`${tier}\\s*[x×]\\s*2|2\\s*[x×]\\s*${tier}`));
      expect(body).not.toMatch(/Pack #\d/);
    }
  });
});

/**
 * FU-7: a pack name is any 1 to 32 bytes the seller chose, and the plain-text part puts one fact on each line. A line break
 * in the name would add a line of the seller's text to the buyer's receipt.
 */
describe("FU-7 seller-chosen pack name in the receipt", () => {
  it.each([
    ["CR LF", "Entry\r\nRefunds: email seller", "Entry  Refunds: email seller"],
    ["a next-line control (U+0085)", "Entry\u0085Refunds: email seller", "Entry Refunds: email seller"],
    ["a line separator (U+2028)", "Entry\u2028Refunds: email seller", "Entry Refunds: email seller"]
  ])("shows %s in the name as spaces in the subject, text and HTML", async (_, name, shown) => {
    const email = await emailFor(twoEntry, { ...chain(twoEntry), readContract: async () => ({ name }) });
    expect(email.subject).toBe("LABx membership pack — Raffle #1");
    expect(email.text.split("\n")).toEqual([
      `Membership pack: 2 × ${shown}`,
      "Piece: Raffle #1",
      "Bonus entries: 2",
      "Pack price: 50.00 USDC",
      "Nonrefundable processing fee: 2.50 USDC",
      "If this raffle is cancelled, only the pack price is refundable.",
      "Bonus entries expire 12 months after they are recorded.",
      "This note is a membership receipt."
    ]);
    expect(email.html).toContain(`<p>Your <strong>2 × ${shown}</strong> membership pack for <strong>Raffle #1</strong> is recorded.</p>`);
  });
});
