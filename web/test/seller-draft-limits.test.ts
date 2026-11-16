import { describe, expect, it } from "vitest";
import { actionFromForm, type FormDraft } from "../components/workflow/SellerDraftForm";
import { localDeadlineInput } from "../components/workflow/deadline";
import { STANDARD_MEMBERSHIP_TIERS } from "../lib/membership-tiers";

/**
 * The Studio form checks the contract's draft limits when the seller presses Create, before the setup signature and any
 * transaction (AA-12 and AA-14 in docs/audits/app-audit.md). LabxRaffle rejects a sales window over 180 days, a membership
 * price over 1,000,000 USDC and a title over 80 UTF-8 bytes.
 */

const DAY = 86_400;
/** A valid new raffle whose sales end `closeIn` seconds from now, with `changes` applied. */
function form(changes: Partial<FormDraft> = {}, closeIn = 30 * DAY): FormDraft {
  return {
    nft: "0x3333333333333333333333333333333333333333",
    tokenId: "7",
    title: "Limits raffle",
    closing: localDeadlineInput(BigInt(Math.floor(Date.now() / 1000) + closeIn)),
    packs: STANDARD_MEMBERSHIP_TIERS.map(name => ({ id: name, name, price: "10", bonusEntries: "1", maxSupply: "10" })),
    ...changes
  };
}
const priced = (price: string) => form({ packs: form().packs.map((pack, index) => (index === 2 ? { ...pack, price } : pack)) });

describe("Studio draft limits", () => {
  it("refuses a sales deadline more than 180 days ahead and accepts one within it", () => {
    expect(() => actionFromForm(form({}, 181 * DAY))).toThrow("Choose a closing date within 180 days.");
    expect(actionFromForm(form({}, 179 * DAY)).title).toBe("Limits raffle");
  });

  it("refuses a membership price over 1,000,000 USDC and accepts exactly 1,000,000", () => {
    expect(() => actionFromForm(priced("1000000.000001"))).toThrow("Membership price can't be more than 1,000,000 USDC.");
    expect(() => actionFromForm(priced("2000000"))).toThrow("Membership price can't be more than 1,000,000 USDC.");
    expect(actionFromForm(priced("1000000")).packs[2].priceUsdc).toBe(1_000_000_000_000n);
  });

  it("names the title limit in UTF-8 bytes, which multi-byte characters reach before 80 characters", () => {
    // 27 hiragana characters are 81 bytes.
    expect(() => actionFromForm(form({ title: "あ".repeat(27) }))).toThrow("Title is too long (80 UTF-8 bytes max).");
    expect(() => actionFromForm(form({ title: "a".repeat(81) }))).toThrow("Title is too long (80 UTF-8 bytes max).");
    expect(actionFromForm(form({ title: "あ".repeat(26) })).title).toBe("あ".repeat(26));
  });
});
