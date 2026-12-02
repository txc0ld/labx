/**
 * CF-2 (AA-13): the public raffle page must not offer the LABx owner a direct owner control when the owner is a contract
 * wallet. The approved manifests name a Safe as the owner, and LABx refuses every direct send from a contract wallet
 * (RaffleService.submit), so the page's Cancel draft dead-ended for it. The page now reads once per account and session
 * whether the owner it is connected as is a contract wallet, by the same rule submit applies, and points to the review page.
 * FU2-5: a failed read of the owner's code failed the owner's whole account read and showed the RPC's raw error text.
 *
 * The public page (RaffleWorkspace, with the props LiveRaffle passes) renders in a React root over the fake DOM with the real
 * raffle service and wallet session. The RPC and the wallet are fakes. Raffle 1 is an escrowed draft, which the owner may cancel.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  erc721Abi,
  keccak256,
  numberToHex,
  toBytes,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex
} from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import { memoryPendingJournal } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import type { DeploymentManifest, WalletProvider } from "../../lib/chain/types";
import { WalletSession } from "../../lib/chain/wallet-session";
import { availableActions } from "../../lib/chain/workflow";
import { PUBLISHED_TERMS_HASH } from "../../lib/published-terms";
import { fixtureTrust } from "../fixtures/deployment";
import { byText, click, installFakeDom } from "../fixtures/fake-dom";

const LABX: Address = "0x6666666666666666666666666666666666666666";
const USDC: Address = "0x7777777777777777777777777777777777777777";
const NFT: Address = "0x8888888888888888888888888888888888888888";
const SELLER: Address = "0x4444444444444444444444444444444444444444";
/** The reviewed owner, as both manifests name their Safe. */
const OWNER = fixtureTrust.expectedOwner;
const CODE: Hex = "0x6080604052";
/** Runtime code at a Safe proxy's address. */
const SAFE_CODE: Hex = "0x608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e";
/** What an EIP-7702 account holds: a delegation marker, from which LABx sends like any other account. */
const DELEGATED: Hex = "0xef01009999999999999999999999999999999999999999";
const ID = 1n;
const policy = fixtureTrust.expectedPolicy;
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;
const blockHash = (number: bigint) => keccak256(toBytes(`block ${number}`));
const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 31337,
  version: 3,
  address: LABX,
  usdc: USDC,
  runtimeCodeHash: keccak256(CODE),
  deploymentBlock: 1n
};

/**
 * The chain at block 100, where the owner's address holds `ownerCode`. `ownerCodeReads` counts the reads of that code, and
 * the next `failingCodeReads` of them fail as an RPC that timed out.
 */
function chain(ownerCode: Hex) {
  const state = { head: 100n, ownerCodeReads: 0, failingCodeReads: 0 };
  function raffleRead(functionName: string): unknown {
    switch (functionName) {
      case "contractVersion":
        return 3n;
      case "usdc":
        return USDC;
      case "getRaffle":
        return {
          seller: SELLER,
          nft: NFT,
          tokenId: 7n,
          salesEnd: blockTime(5_000n),
          createdAt: blockTime(90n),
          drawnAt: 0n,
          vrfRequestedAt: 0n,
          phase: 0,
          escrowed: true,
          snapshotted: false,
          revealed: false,
          reserveNonce: zeroHash,
          reserveCommit: keccak256(toBytes("commit")),
          publicHash: zeroHash,
          lotCursor: 0n,
          snapshotTotal: 0n,
          principalEscrow: 0n,
          feeEscrow: 0n,
          vrfRequestId: 0n,
          randomWord: 0n,
          winner: zeroAddress,
          packCount: 1,
          title: "Night garden"
        };
      case "getRafflePolicy":
        return policy;
      case "getRaffleAdmission":
        return { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: zeroAddress, approvedAtOpening: false };
      case "draftReviewHash":
        return keccak256(toBytes("draft review"));
      case "getRaffleAccounting":
        return { grossPrincipal: 0n, buyerFees: 0n };
      case "getPack":
        return { name: "Member", priceUsdc: 25_000_000n, bonusEntries: 1, maxSupply: 20, sold: 0, active: true };
      case "lotCount":
        return 0n;
      case "paused":
        return false;
      case "owner":
        return OWNER;
      case "pendingOwner":
      case "pendingCoordinator":
        return zeroAddress;
      // The opening policy a listing would pin.
      case "vrfCoordinator":
        return policy.coordinator;
      case "treasury":
        return policy.treasury;
      case "termsHash":
        return policy.termsHash;
      case "keyHash":
        return policy.keyHash;
      case "subscriptionId":
        return policy.subscriptionId;
      case "callbackGasLimit":
        return policy.callbackGasLimit;
      case "requestConfirmations":
        return policy.requestConfirmations;
      case "nativePayment":
        return policy.nativePayment;
      case "BUYER_FEE_BPS":
        return policy.buyerFeeBps;
      case "SELLER_FEE_BPS":
        return policy.sellerFeeBps;
      case "MIN_BUYER_FEE_USDC":
        return policy.minBuyerFeeUsdc;
      case "openingPolicyHash":
        return keccak256(toBytes("opening policy"));
      case "ethPathEnabled":
        return false;
      case "DRAW_START_GRACE":
      case "VRF_ABORT_AFTER":
      case "REVEAL_GRACE":
        return 604_800n;
      case "principalOf":
      case "feeOf":
        return 0n;
      default:
        throw new Error(`Unexpected read ${functionName}`);
    }
  }
  function call(to: Address, data: Hex): Hex {
    if (to === LABX) {
      const { functionName } = decodeFunctionData({ abi: raffleAbi, data });
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: raffleRead(functionName) } as never);
    }
    if (to === USDC) {
      const { functionName } = decodeFunctionData({ abi: erc20Abi, data });
      if (functionName !== "balanceOf" && functionName !== "allowance") throw new Error(`Unexpected USDC read ${functionName}`);
      return encodeFunctionResult({ abi: erc20Abi, functionName, result: 0n });
    }
    // The prize is in escrow.
    const { functionName } = decodeFunctionData({ abi: erc721Abi, data });
    const results: Record<string, unknown> = { tokenURI: "", ownerOf: LABX, getApproved: zeroAddress, isApprovedForAll: false };
    if (to !== NFT || !(functionName in results)) throw new Error(`Unexpected NFT read ${functionName}`);
    return encodeFunctionResult({ abi: erc721Abi, functionName, result: results[functionName] } as never);
  }
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          const args = (params ?? []) as readonly unknown[];
          switch (method) {
            case "eth_chainId":
              return numberToHex(31337);
            case "eth_blockNumber":
              return numberToHex(state.head);
            case "eth_getCode":
              if ((args[0] as string).toLowerCase() !== OWNER.toLowerCase()) return CODE;
              state.ownerCodeReads += 1;
              if (state.failingCodeReads > 0) {
                state.failingCodeReads -= 1;
                throw new Error("upstream request timed out");
              }
              return ownerCode;
            case "eth_getBlockByNumber": {
              const number = args[0] === "latest" ? state.head : BigInt(args[0] as Hex);
              return { number: numberToHex(number), hash: blockHash(number), timestamp: numberToHex(blockTime(number)) };
            }
            case "eth_call": {
              const { to, data } = args[0] as { to: Address; data: Hex };
              return call(to, data);
            }
            default:
              throw new Error(`Unexpected RPC request ${method}`);
          }
        }
      },
      { retryCount: 0 }
    )
  });
  return { client, state };
}

const unmount: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of unmount.splice(0)) await close();
  vi.unstubAllGlobals();
});

/** The public page for raffle 1, open in the owner's wallet. */
async function ownerPage(client: ReturnType<typeof chain>["client"], state: ReturnType<typeof chain>["state"]) {
  const { container } = installFakeDom();
  const provider: WalletProvider = {
    async request({ method }) {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [OWNER];
      if (method === "eth_chainId") return "0x7a69";
      if (method === "wallet_switchEthereumChain") return null;
      throw new Error(`Unexpected wallet request ${method}`);
    }
  };
  const wallet = new WalletSession(provider, 31337);
  await wallet.connect();
  const browser = { kind: "configured" as const, service: createRaffleService(client, manifest, memoryPendingJournal()), wallet };
  const { createRoot } = await import("react-dom/client");
  const { RaffleWorkspace } = await import("../../components/workflow/RaffleWorkspace");
  const root = createRoot(container as unknown as Element);
  unmount.push(() =>
    act(async () => {
      root.unmount();
    })
  );
  const text = () => container.textContent;
  async function until(ready: () => boolean) {
    for (let attempt = 0; attempt < 500 && !ready(); attempt++)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    if (!ready()) throw new Error(`The page did not settle: ${text()}`);
  }
  const settled = () =>
    text().includes(`State block${state.head}`) &&
    !text().includes("Loading your account state") &&
    !text().includes("Updating") &&
    !text().includes("Checking authority");
  await act(async () => {
    root.render(
      createElement(RaffleWorkspace, {
        browser,
        id: ID,
        termsHash: PUBLISHED_TERMS_HASH,
        availableActions,
        saveCommitment: async () => {
          throw new Error("Unexpected commitment save");
        },
        recoverCommitment: async () => {
          throw new Error("Unexpected commitment recovery");
        }
      })
    );
  });
  await until(settled);
  return {
    text,
    buttons: (name: string) => byText(container, "button", name).length,
    links: (name: string) => byText(container, "a", name).map(link => link.attributes.get("href")),
    async refresh() {
      state.head += 1n;
      await act(async () => {
        click(container, "Refresh");
      });
      await until(settled);
    }
  };
}

const POINTER = "This page can’t send from a contract wallet, so owner controls stay hidden. Use the review page.";

describe("CF-2 the public raffle page for the LABx owner", () => {
  it("offers no Cancel draft to an owner that is a contract wallet and points to the review page", async () => {
    const { client, state } = chain(SAFE_CODE);
    const page = await ownerPage(client, state);
    expect(page.buttons("Cancel draft")).toBe(0);
    expect(page.text()).toContain(POINTER);
    expect(page.links("review page")).toEqual(["/review/1"]);
  });

  it("reads whether the owner is a contract wallet once for the page session, not at each raffle read", async () => {
    const { client, state } = chain(SAFE_CODE);
    const page = await ownerPage(client, state);
    await page.refresh();
    await page.refresh();
    expect(page.text()).toContain("State block102");
    expect(page.text()).toContain(POINTER);
    expect(state.ownerCodeReads).toBe(1);
  });

  it("offers Cancel draft as before CF-2, without the read's error, when the owner's code read fails", async () => {
    const { client, state } = chain(SAFE_CODE);
    state.failingCodeReads = 1;
    const page = await ownerPage(client, state);
    expect(state.ownerCodeReads).toBe(1);
    expect(page.buttons("Cancel draft")).toBe(1);
    expect(page.text()).not.toContain(POINTER);
    expect(page.text()).not.toContain("An unknown RPC error occurred.");
    expect(page.text()).not.toContain("upstream request timed out");
  });

  it("control: reads the owner's code again at the next account read after a failed one", async () => {
    const { client, state } = chain(SAFE_CODE);
    state.failingCodeReads = 1;
    const page = await ownerPage(client, state);
    await page.refresh();
    expect(state.ownerCodeReads).toBe(2);
    expect(page.buttons("Cancel draft")).toBe(0);
    expect(page.text()).toContain(POINTER);
  });

  it.each([
    ["an account without code", "0x"],
    ["an EIP-7702 account", DELEGATED]
  ] as const)("control: offers Cancel draft to an owner that is %s", async (_name, code) => {
    const { client, state } = chain(code);
    const page = await ownerPage(client, state);
    expect(page.buttons("Cancel draft")).toBe(1);
    expect(page.text()).not.toContain(POINTER);
  });
});
