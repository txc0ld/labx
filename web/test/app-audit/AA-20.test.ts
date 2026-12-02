/**
 * AA-20 regression: a lagging node's "header not found" is not a missing raffle.
 *
 * readRaffle pins its getRaffle read to the block it attested, so a load-balanced backend one block behind answers it with
 * geth's -32000 "header not found". viem wraps that in a multi-line error naming the call, its arguments, a docs link and
 * "Details: header not found". The raffle page classified any message matching /not found/ as missing, so the first load
 * said "This raffle was not found." over that text. The reader's own answer for a missing raffle is "Raffle not found.".
 *
 * The error comes from the repo's viem over a custom transport that answers like the lagging backend.
 */
import { describe, expect, it } from "vitest";
import { createPublicClient, custom, type Address } from "viem";
import { loadFailure } from "../../components/workflow/RaffleWorkspace";
import { raffleAbi } from "../../lib/chain/abi";

const RAFFLE: Address = "0x8b0332D0ca48908e174F42eA1b3123e63f3F4327";

/** The page's getRaffle read at its attested block, answered by a backend that has not imported that block yet. */
async function laggingRead() {
  const client = createPublicClient({
    transport: custom({
      async request({ method }) {
        if (method === "eth_call") throw Object.assign(new Error("header not found"), { code: -32000 });
        throw new Error(`No ${method} in this test.`);
      }
    })
  });
  return client.readContract({ address: RAFFLE, abi: raffleAbi, functionName: "getRaffle", args: [7n], blockNumber: 9_000_000n }).then(
    () => null,
    (error: unknown) => error
  );
}

describe("AA-20 the raffle page after a failed read", () => {
  it("shows a lagging node's header not found as unavailable, in one plain sentence", async () => {
    const error = await laggingRead();
    // Control: the raw text spans several lines and contains "not found".
    expect(error instanceof Error && /not found/i.test(error.message) && error.message.includes("\n")).toBe(true);
    expect(loadFailure(error)).toEqual({ kind: "error", message: "The network couldn’t answer right now. Try again in a moment." });
  });

  it("keeps 'not found' for the reader's own answer for a missing raffle", () => {
    expect(loadFailure(new Error("Raffle not found."))).toEqual({ kind: "missing", message: "Raffle not found." });
  });

  it("keeps LABx's own plain sentences", () => {
    expect(loadFailure(new Error("The network hasn’t caught up yet. Try again in a moment."))).toEqual({
      kind: "error",
      message: "The network hasn’t caught up yet. Try again in a moment."
    });
  });
});
