import { describe, expect, it } from "vitest";
import { closedWindow, nothingSent, saidNo } from "@/lib/wallet/wallet";

const said = (code: number | undefined, message: string) => Object.assign(new Error(message), code === undefined ? {} : { code });
/** What WalletConnect says when someone closes its window. A phone can still have passed a payment on by then. */
const RESET = "Connection request reset. Please try again.";

describe("a wallet's error", () => {
  it.each([
    [4001, "User rejected the request."],
    [5000, "User rejected."],
    [undefined, "MetaMask Tx Signature: User denied transaction signature."],
    [-32000, "Transaction was rejected by the user"],
    [undefined, "User cancelled"]
  ])("is a no from the person: %s %s", (code, message) => {
    expect(saidNo(said(code, message))).toBe(true);
    expect(saidNo(new Error("The request failed.", { cause: said(code, message) }))).toBe(true);
    expect(nothingSent(said(code, message))).toBe(true);
  });

  it.each([
    [-32601, "Method not found"],
    [4200, "Unsupported method"],
    [4100, "Unauthorized"],
    [-32000, "insufficient funds for gas * price + value"]
  ])("says that nothing was sent, and is no refusal: %s %s", (code, message) => {
    expect(nothingSent(said(code, message))).toBe(true);
    expect(saidNo(said(code, message))).toBe(false);
  });

  // The payment may be on its way in all of these. Taking one for a no would let the buyer pay twice.
  it.each([
    [-32603, "The connection was lost."],
    [4900, "Disconnected"],
    [undefined, "Request reset"],
    [undefined, RESET],
    [undefined, "Request rejected"],
    [-32000, "timeout"],
    [undefined, ""]
  ])("leaves open whether something was sent: %s %s", (code, message) => {
    expect(nothingSent(said(code, message))).toBe(false);
    expect(saidNo(said(code, message))).toBe(false);
  });

  it("is no trouble worth a message when someone closes the phone wallet's window", () => {
    expect(closedWindow(new Error(RESET))).toBe(true);
    expect(closedWindow(said(4001, "User rejected the request."))).toBe(true);
    expect(closedWindow(new Error("That wallet isn't there any more."))).toBe(false);
  });
});
