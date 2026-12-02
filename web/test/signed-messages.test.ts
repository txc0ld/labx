/**
 * Pins the exact text of every live signed message. A wallet signs these strings and the server rebuilds them to check
 * the signature, so changing one byte refuses every signature made over the old text. The expected strings were recorded
 * on commit 43ff8eb and checked by hand against each builder. revealMessage is left out while its retirement waits on the owner.
 */
import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { agreementMessage } from "../lib/agreement-record";
import type { WorkflowContext } from "../lib/chain/api-types";
import { workflowMessage } from "../lib/chain/messages";
import { checkInMessage } from "../lib/points";
import { receiptAuthorizationMessage } from "../lib/receipt-delivery";
import { authorizationMessage } from "../lib/request-auth";

const context: WorkflowContext = {
  origin: "https://labx.art",
  chainId: 11155111,
  contract: "0x8b0332D0ca48908e174F42eA1b3123e63f3F4327",
  termsHash: "0x653a59619128ccbd7b75b40db072ff9aab5c5a547caf1ccaf9de67079c463f25",
  termsVersion: "labx-membership-2026-10-07-v3"
};
const account: Address = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A";
const nft: Address = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const deadline = "1763208120";

describe("signed message text", () => {
  it.each([
    [
      "commitment",
      { nft, tokenId: "7", publicSummary: "Escrowed NFT prize.", privateCommitment: "Private draw note" },
      'LABx commitment v3\n{"origin":"https://labx.art","chainId":11155111,"contract":"0x8b0332d0ca48908e174f42ea1b3123e63f3f4327","address":"0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a","termsHash":"0x653a59619128ccbd7b75b40db072ff9aab5c5a547caf1ccaf9de67079c463f25","termsVersion":"labx-membership-2026-10-07-v3","input":{"nft":"0x5FbDB2315678afecb367f032d93F642f64180aa3","tokenId":"7","publicSummary":"Escrowed NFT prize.","privateCommitment":"Private draw note"},"deadline":"1763208120"}'
    ],
    [
      "commitment recovery",
      { commit: `0x${"ab".repeat(32)}` },
      'LABx commitment recovery v3\n{"origin":"https://labx.art","chainId":11155111,"contract":"0x8b0332d0ca48908e174f42ea1b3123e63f3f4327","address":"0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a","termsHash":"0x653a59619128ccbd7b75b40db072ff9aab5c5a547caf1ccaf9de67079c463f25","termsVersion":"labx-membership-2026-10-07-v3","input":{"commit":"0xabababababababababababababababababababababababababababababababab"},"deadline":"1763208120"}'
    ],
    [
      "preparation recovery",
      { requestIdentity: `0x${"cd".repeat(32)}`, nft, tokenId: "7" },
      'LABx preparation recovery v3\n{"origin":"https://labx.art","chainId":11155111,"contract":"0x8b0332d0ca48908e174f42ea1b3123e63f3f4327","address":"0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a","termsHash":"0x653a59619128ccbd7b75b40db072ff9aab5c5a547caf1ccaf9de67079c463f25","termsVersion":"labx-membership-2026-10-07-v3","input":{"requestIdentity":"0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","nft":"0x5FbDB2315678afecb367f032d93F642f64180aa3","tokenId":"7"},"deadline":"1763208120"}'
    ],
    [
      "private records",
      { raffleIds: ["1", "2"], purchases: [{ transactionHash: `0x${"ef".repeat(32)}`, logIndex: 3 }] },
      'LABx private records v3\n{"origin":"https://labx.art","chainId":11155111,"contract":"0x8b0332d0ca48908e174f42ea1b3123e63f3f4327","address":"0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a","termsHash":"0x653a59619128ccbd7b75b40db072ff9aab5c5a547caf1ccaf9de67079c463f25","termsVersion":"labx-membership-2026-10-07-v3","input":{"raffleIds":["1","2"],"purchases":[{"transactionHash":"0xefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef","logIndex":3}]},"deadline":"1763208120"}'
    ]
  ] as const)("workflowMessage builds the %s message", (operation, input, message) => {
    expect(workflowMessage(operation, context, account, input, deadline)).toBe(message);
  });

  it("authorizationMessage builds the agreement identity", () => {
    expect(
      authorizationMessage("agreement identity", context, { address: account.toLowerCase(), pieceId: "7", termsHash: context.termsHash })
    ).toBe(
      'LABx agreement identity v2\n{"origin":"https://labx.art","chainId":11155111,"contract":"0x8b0332d0ca48908e174f42ea1b3123e63f3f4327","address":"0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a","pieceId":"7","termsHash":"0x653a59619128ccbd7b75b40db072ff9aab5c5a547caf1ccaf9de67079c463f25"}'
    );
  });

  it("agreementMessage builds the agreement message", () => {
    expect(
      agreementMessage(
        { address: account, pieceId: "7", terms: true, rules: true, age: true, termsHash: context.termsHash, deadline, signature: "0x" },
        context
      )
    ).toBe(
      'LABx agreement v2\n{"origin":"https://labx.art","chainId":11155111,"contract":"0x8b0332d0ca48908e174f42ea1b3123e63f3f4327","address":"0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a","pieceId":"7","termsHash":"0x653a59619128ccbd7b75b40db072ff9aab5c5a547caf1ccaf9de67079c463f25","terms":true,"rules":true,"age":true,"deadline":"1763208120"}'
    );
  });

  it("receiptAuthorizationMessage builds the purchase receipt message", () => {
    expect(
      receiptAuthorizationMessage(
        { address: account, to: "Buyer@Example.com", transactionHash: `0x${"AB".repeat(32)}`, logIndex: 3, deadline, signature: "0x" },
        context
      )
    ).toBe(
      'LABx purchase receipt v2\n{"origin":"https://labx.art","chainId":11155111,"contract":"0x8b0332d0ca48908e174f42ea1b3123e63f3f4327","address":"0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a","to":"Buyer@Example.com","transactionHash":"0xabababababababababababababababababababababababababababababababab","logIndex":3,"deadline":"1763208120"}'
    );
  });

  it("checkInMessage builds the bot check-in message", () => {
    expect(checkInMessage(account, "2026-11-15")).toBe("LABx bot check-in\n0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a\n2026-11-15");
  });
});
