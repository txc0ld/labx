import { getAddress } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UNLIMITED } from "@/lib/raffle/raffle";

/** Checked on Ethereum. A signature for USDC under another name would only fail when the first buyer pays. */
const ON_ETHEREUM = {
  usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  usdcName: "USD Coin",
  vrf: "0x02aae1A04f9828517b3007f83f6181900CaD910c"
};

describe("the networks", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([1, 11155111, 31337])("%i has no mistyped address, and gives nothing away where money is real", async id => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", String(id));
    const { network } = await import("@/lib/raffle/deployments");
    const { deployment, collections, test } = network;
    const multicall = network.chain.contracts.multicall3.address;
    const ours = [deployment?.raffle, deployment?.usdc, deployment?.vrf, test?.art].filter(address => address !== undefined);
    // The capital letters of an address are a checksum.
    expect([...ours, ...collections, multicall].filter(address => getAddress(address) !== address)).toEqual([]);
    expect(network.chain.id).toBe(id);
    expect(test === null).toBe(id === 1);
    // From the day that LABx opens there.
    if (id === 1 && deployment) expect(deployment).toMatchObject(ON_ETHEREUM);
  });

  it("keep the number that stands for no limit, because raffles on the chain have it", () => {
    expect(UNLIMITED).toBe(858_993_459);
  });
});
