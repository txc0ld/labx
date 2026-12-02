/**
 * App audit 2026-11-14, candidate AA-35: Confirm the draw for a commitment the server never saved answers 503
 * "Try again in a minute" instead of the route's missing case.
 *
 * readReserveRecord throws a plain Error("Unknown commitment.") when reserve:<commit> is absent (lib/reserve.ts:126-127),
 * recoverAuthenticatedCommitment passes it through (lib/workflow-records.ts:31), and the reveal route gives workflowFailure
 * no `missing` message (app/api/reserve/reveal/route.ts:19-23). So the route answers 503 with the retry text and logs
 * "records-unavailable", as if storage were down. createReserve writes the record and its request key in one setIfAbsent
 * before the browser learns the commitment, so a record that is absent now will not appear later and a retry cannot
 * succeed. Expected, per workflowFailure's contract (lib/workflow-failure.ts:10-13) and the D4 fix that made
 * reserve/preparation answer 404 for a setup the server never saved: 404 "missing", with a message that does not ask the
 * seller to try again in a minute. The wording of that message is the fix's choice.
 *
 * Drives the real route handler the way the browser's recoverCommitment (lib/chain/api.ts) posts to it, with a real seller
 * signature. Only the deployment read, the node and the store are faked, as in test/workflow-route-failures.test.ts.
 * From web/:
 *   npx vitest run test/app-audit/AA-35.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createPublicClient, custom, encodeAbiParameters, keccak256, toBytes, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { workflowMessage } from "../../lib/chain/messages";
import type { WorkflowContext } from "../../lib/chain/api-types";
import { PUBLISHED_TERMS_HASH, TERMS_VERSION } from "../../lib/published-terms";
import { MemoryStore } from "../../lib/store";
import { createReserve } from "../../lib/reserve";
import type { Store } from "../../lib/points";

const context: WorkflowContext = {
  origin: "https://labx.example",
  chainId: 11155111,
  contract: "0x1111111111111111111111111111111111111111",
  termsHash: PUBLISHED_TERMS_HASH,
  termsVersion: TERMS_VERSION
};
const seller = privateKeyToAccount(generatePrivateKey()),
  other = privateKeyToAccount(generatePrivateKey());
const RETRY = "The draw setup couldn't be loaded right now. Try again in a minute.";
/** The reserveCommit of a Drawn raffle whose setup this deployment's store never saved. */
const NEVER_SAVED = keccak256(toBytes("never saved"));

const brokenStore: Store = {
  get: async () => {
    throw new Error("connect ECONNREFUSED 10.0.0.7:5432");
  },
  set: async () => {
    throw new Error("connect ECONNREFUSED 10.0.0.7:5432");
  },
  setIfAbsent: async () => {
    throw new Error("connect ECONNREFUSED 10.0.0.7:5432");
  }
};

/** The deployment's node. A plain seller signature is checked locally; any other signature is put to the node, which finds it is not the seller's. */
const node = createPublicClient({
  ccipRead: false,
  transport: custom(
    {
      async request({ method, params }: { method: string; params: [{ to?: Address }] }) {
        if (method !== "eth_call") throw new Error(`Unexpected ${method}`);
        if (!params[0].to) return "0x00";
        return encodeAbiParameters([{ type: "address" }], [seller.address]);
      }
    },
    { retryCount: 0 }
  )
});

let log: MockInstance;
beforeEach(() => {
  log = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock("@/lib/chain/server");
  vi.doUnmock("@/lib/store");
  vi.resetModules();
});

/** Confirm the draw's server step: the signed request the browser's recoverCommitment sends to /api/reserve/reveal. */
async function confirmTheDraw(commit: Hex, store: Store, signer: PrivateKeyAccount = seller) {
  vi.doMock("@/lib/chain/server", async original => ({
    ...(await original<typeof import("../../lib/chain/server")>()),
    serverWorkflow: async () => ({ context, block: { number: 1n }, client: node })
  }));
  vi.doMock("@/lib/store", () => ({ activeStore: () => store }));
  const { POST } = await import("../../app/api/reserve/reveal/route");
  const input = { commit },
    deadline = String(Math.floor(Date.now() / 1000) + 120);
  const signature = await signer.signMessage({ message: workflowMessage("commitment recovery", context, seller.address, input, deadline) });
  const body = JSON.stringify({ address: seller.address, input, deadline, signature });
  const response = await POST(
    new Request("https://labx.example/api/reserve/reveal", { method: "POST", body, headers: { "content-length": String(body.length) } })
  );
  return {
    status: response.status,
    body: (await response.json()) as { ok: boolean; error?: string; commit?: Hex; seller?: Address },
    logs: log.mock.calls
  };
}

describe("POST /api/reserve/reveal for a commitment the server never saved (AA-35)", () => {
  it("control: returns a draw setup the server saved to the seller who signed", async () => {
    const store = new MemoryStore();
    const { commit } = await createReserve(store, {
      seller: seller.address,
      nft: "0x2222222222222222222222222222222222222222",
      tokenId: "1",
      publicSummary: "Escrowed NFT prize.",
      privateCommitment: "Private draw note",
      chainId: 11155111n,
      labx: context.contract
    });
    const result = await confirmTheDraw(commit, store);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, commit, seller: seller.address });
    expect(result.logs).toEqual([]);
  });

  it("answers 404 missing, not 503 'Try again in a minute', when no setup was saved under the commitment", async () => {
    const result = await confirmTheDraw(NEVER_SAVED, new MemoryStore());
    expect({ status: result.status, body: result.body, logs: result.logs }).toEqual({
      status: 404,
      body: { ok: false, error: expect.any(String) },
      logs: [["workflow-request reserve/reveal 404 missing"]]
    });
    expect(result.body.error).not.toMatch(/try again in a minute/i);
  });

  it("guard: still answers 503 with the retry text when the store can't be read", async () => {
    const result = await confirmTheDraw(NEVER_SAVED, brokenStore);
    expect(result.status).toBe(503);
    expect(result.body).toEqual({ ok: false, error: RETRY });
    expect(result.logs).toEqual([["workflow-request reserve/reveal 503 records-unavailable"]]);
  });

  it("guard: answers 401, not the missing case, to a signature from another wallet", async () => {
    const result = await confirmTheDraw(NEVER_SAVED, new MemoryStore(), other);
    expect(result.status).toBe(401);
    expect(result.logs).toEqual([["workflow-request reserve/reveal 401 refused"]]);
  });
});
