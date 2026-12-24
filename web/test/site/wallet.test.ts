import { describe, expect, it } from "vitest";
import { Trouble } from "@/lib/trouble";
import { notConnected, problemOf } from "@/lib/wallet/wallet";

const said = (code: number | undefined, message: string) => Object.assign(new Error(message), code === undefined ? {} : { code });
/** What WalletConnect says when someone closes its window. A phone can still have passed a payment on by then. */
const RESET = "Connection request reset. Please try again.";

describe("what a wallet's error means", () => {
  it.each([
    [4001, "User rejected the request."],
    [5000, "User rejected."],
    [undefined, "MetaMask Tx Signature: User denied transaction signature."],
    [-32000, "Transaction was rejected by the user"],
    [undefined, "User cancelled"]
  ])("the person said no: %s %s", (code, message) => {
    expect(problemOf(said(code, message)).kind).toBe("no");
    expect(problemOf(new Error("The request failed.", { cause: said(code, message) })).kind).toBe("no");
  });

  it.each([
    [-32601, "Method not found"],
    [4200, "Unsupported method"],
    [4100, "Unauthorized"],
    [-32000, "insufficient funds for gas * price + value"]
  ])("nothing was sent: %s %s", (code, message) => expect(problemOf(said(code, message)).kind).toBe("not-sent"));

  it.each([
    [-32603, "Internal JSON-RPC error: execution reverted"],
    [undefined, "cannot estimate gas; transaction may fail or may require manual gas limit"]
  ])("the network would refuse it: %s %s", (code, message) => expect(problemOf(said(code, message)).kind).toBe("refused"));

  // The payment may be on its way in all of these. Taking one for a no would let the buyer pay twice.
  it.each([
    [-32603, "The connection was lost."],
    [4900, "Disconnected"],
    [undefined, "Request reset"],
    [undefined, RESET],
    [undefined, "Request rejected"],
    [-32000, "timeout"],
    [undefined, ""]
  ])("nobody knows: %s %s", (code, message) => expect(problemOf(said(code, message)).kind).toBe("unclear"));

  it("shows the person words of LABx's own, never the wallet's", () => {
    const technical = said(-32603, "Internal JSON-RPC error: header not found");
    expect(problemOf(technical).message).toBe("Your wallet's answer didn't arrive.");
    expect(problemOf(technical).cause).toBe(technical);
  });

  it("tells why a wallet was not connected", () => {
    const cancelled = "Cancelled. Nothing was shared.";
    expect(notConnected(new Error(RESET))).toBe(cancelled);
    expect(notConnected(said(4001, "User rejected the request."))).toBe(cancelled);
    expect(notConnected(said(-32002, "Request of type 'wallet_requestPermissions' already pending."))).toMatch(
      /already waiting for your answer/
    );
    expect(notConnected(said(4100, "Please unlock your wallet and try again."))).toMatch(/^Unlock your wallet/);
    expect(notConnected(new Trouble("That wallet isn't there any more."))).toBe("That wallet isn't there any more.");
    expect(notConnected(said(-32603, "Internal JSON-RPC error."))).toBe("That didn't work. Try again.");
  });
});
