/**
 * Pins the stored form of every persisted record type. Each case writes records through the owning module's public
 * writer, against an in-memory Storage or a MemoryStore, with a fixed clock, fixed keys and counted randomness, and
 * checks every key and value it stored. Browsers and the production store keep records written by earlier releases, so
 * a changed key or field strands them. The expected values were recorded on commit 43ff8eb and reviewed by hand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPublicClient,
  encodeAbiParameters,
  encodeEventTopics,
  http,
  keccak256,
  parseAbiParameters,
  verifyMessage,
  type Address,
  type Hex
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { markNotificationRead } from "../components/NotificationsBell";
import { agreementMessage, recordAgreement } from "../lib/agreement-record";
import type { WorkflowContext } from "../lib/chain/api-types";
import {
  createStorageKey,
  encodeDraft,
  raffleCreateRecord,
  readCreateRecord,
  retireCompletedCreate,
  retireUnsentCreate,
  writeCreateRecord,
  type CreateRecord
} from "../lib/chain/create-flow";
import { workflowMessage } from "../lib/chain/messages";
import { browserPendingJournal, transactionIntent } from "../lib/chain/pending-journal";
import { createRaffleService } from "../lib/chain/service";
import { createTransactionOutcomes } from "../lib/chain/transaction-outcomes";
import type { DeploymentManifest, DraftInput, PreparedAction, SubmittedAction } from "../lib/chain/types";
import { consentKey, readWalletConsent, revokeWalletConsent, saveWalletConsent } from "../lib/chain/wallet-consent";
import { WalletSession } from "../lib/chain/wallet-session";
import { LEASE_BUCKET_MS, MIN_BALANCE, RUN_MS, runDraw, type DrawChain } from "../lib/draw-runner/run";
import type { NotificationEvent } from "../lib/notifications/events";
import { processNotifications, type NotificationProcessorSource } from "../lib/notifications/processor";
import type { Store } from "../lib/points";
import { privateRecords } from "../lib/private-records";
import { purchaseEvent, type PurchaseReader } from "../lib/purchase-proof";
import { PUBLISHED_TERMS_HASH, TERMS_VERSION } from "../lib/published-terms";
import { deliverPurchaseReceipt, receiptAuthorizationMessage, receiptStatus, type ReceiptRequest } from "../lib/receipt-delivery";
import { readReserveRecord } from "../lib/reserve";
import { MemoryStore } from "../lib/store";
import { saveAuthenticatedCommitment } from "../lib/workflow-records";
import { fixtureTrust } from "./fixtures/deployment";

const NOW = Date.parse("2026-11-15T12:00:00.000Z");
const seller = privateKeyToAccount(`0x${"11".repeat(32)}`);
const account = seller.address;
const contract: Address = "0x8b0332D0ca48908e174F42eA1b3123e63f3F4327";
const nft: Address = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 11155111,
  version: 3,
  address: contract,
  usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
  runtimeCodeHash: `0x${"ab".repeat(32)}`,
  deploymentBlock: 1n
};
const context: WorkflowContext = {
  origin: "https://labx.example",
  chainId: 11155111,
  contract,
  termsHash: PUBLISHED_TERMS_HASH,
  termsVersion: TERMS_VERSION
};
const deadline = String(Math.floor(NOW / 1000) + 120);
const transactionHash: Hex = `0x${"cd".repeat(32)}`;
const blockHash: Hex = `0x${"ef".repeat(32)}`;
const draft: DraftInput = {
  nft,
  tokenId: 7n,
  salesEnd: 1_800_000_000n,
  reserveNonce: `0x${"03".repeat(32)}`,
  reserveCommit: `0x${"04".repeat(32)}`,
  title: "Characterization raffle",
  packs: [{ name: "Entry", priceUsdc: 10_000_000n, bonusEntries: 1, maxSupply: 100 }]
};
const unused = async (): Promise<never> => {
  throw new Error("This case does not call it.");
};

/** An in-memory Storage whose entries a case can list. */
function memoryStorage() {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: key => map.get(key) ?? null,
    key: index => [...map.keys()][index] ?? null,
    removeItem: key => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    }
  };
  return { storage, entries: () => Object.fromEntries(map) };
}

/** A MemoryStore that remembers the keys written to it, so a case can list everything a writer stored. */
function recordingStore() {
  const memory = new MemoryStore(),
    written = new Set<string>();
  const store: Store = {
    get: key => memory.get(key),
    async set(key, value) {
      written.add(key);
      await memory.set(key, value);
    },
    async setIfAbsent(entries) {
      const saved = await memory.setIfAbsent(entries);
      if (saved) for (const key of Object.keys(entries)) written.add(key);
      return saved;
    }
  };
  return {
    store,
    entries: async () => Object.fromEntries(await Promise.all([...written].map(async key => [key, await memory.get(key)] as const)))
  };
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", undefined);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  // Counted bytes and identifiers, so a salt, nonce or record ID is the same in every run.
  let byte = 0,
    uuid = 0;
  vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
    if (array)
      new Uint8Array(array.buffer, array.byteOffset, array.byteLength).forEach((_, index, bytes) => {
        bytes[index] = byte++ & 0xff;
      });
    return array;
  });
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("persisted record formats", () => {
  it("create records", async () => {
    const { storage, entries } = memoryStorage();
    const service = createRaffleService(createPublicClient({ transport: http("http://127.0.0.1:1") }), manifest);
    vi.spyOn(service, "pending").mockResolvedValue(null);
    const wallet = new WalletSession(undefined, 11155111),
      key = createStorageKey(service, account),
      data = encodeDraft(draft);
    // A preparing record retired unsent, which leaves its archive copy and a new generation.
    const preparing: CreateRecord = { kind: "preparing", data, requestIdentity: `0x${"01".repeat(32)}` };
    writeCreateRecord(storage, key, preparing);
    await retireUnsentCreate({ service, wallet, storage, key, expected: preparing, assertIntent: () => {} });
    // A created draft retired as complete, which leaves its completion receipt.
    const created: Extract<CreateRecord, { kind: "draft" }> = {
      kind: "draft",
      data,
      id: "7",
      creationHash: `0x${"02".repeat(32)}`,
      pending: null,
      confirmedBlock: "120"
    };
    writeCreateRecord(storage, key, created);
    retireCompletedCreate(storage, key, created, 7n);
    // A draft with every optional field, and the record a raffle's own page keeps.
    const sending: CreateRecord = {
      kind: "draft",
      data,
      id: "8",
      creationHash: `0x${"05".repeat(32)}`,
      confirmedBlock: "124",
      pending: {
        step: "escrow",
        hash: null,
        checkpoint: { id: "00000000-0000-4000-8000-0000000000aa", nonce: 5, intentHash: `0x${"06".repeat(32)}`, startedBlock: "130" }
      },
      lastFailure: { step: "approvePrize", hash: `0x${"07".repeat(32)}`, nonce: 4, blockNumber: "125" }
    };
    writeCreateRecord(storage, key, sending);
    await raffleCreateRecord({ service, wallet, storage, baseKey: key, id: 9n, draft, assertIntent: () => {} });
    // The records hold the createRaffle calldata, which this hash pins, so they show it by name.
    expect(keccak256(data)).toBe("0x18933597164f3f6ed01964f9a2f7556070b346168864728aa35b5548611bf5c7");
    const saved =
      "labx:create:v1:11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327:0xabababababababababababababababababababababababababababababababab:0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a";
    expect(entries()).toEqual({
      [`${saved}:retired:00000000-0000-4000-8000-000000000001`]: `{"kind":"preparing","data":"${data}","requestIdentity":"0x0101010101010101010101010101010101010101010101010101010101010101"}`,
      [`${saved}:generation`]: "00000000-0000-4000-8000-000000000003",
      [`${saved}:completed:7`]: '{"id":"7","creationHash":"0x0202020202020202020202020202020202020202020202020202020202020202"}',
      [saved]: `{"kind":"draft","data":"${data}","id":"8","creationHash":"0x0505050505050505050505050505050505050505050505050505050505050505","pending":{"step":"escrow","hash":null,"checkpoint":{"id":"00000000-0000-4000-8000-0000000000aa","nonce":5,"intentHash":"0x0606060606060606060606060606060606060606060606060606060606060606","startedBlock":"130"}},"lastFailure":{"step":"approvePrize","hash":"0x0707070707070707070707070707070707070707070707070707070707070707","nonce":4,"blockNumber":"125"},"confirmedBlock":"124"}`,
      [`${saved}:raffle:9`]: `{"kind":"draft","data":"${data}","id":"9","creationHash":null,"pending":null}`
    });
    expect(readCreateRecord(storage, key)).toEqual(sending);
  });

  it("pending journal and its cleared marker", () => {
    const { storage, entries } = memoryStorage();
    vi.stubGlobal("window", { localStorage: storage, navigator: { locks: {} } });
    const journal = browserPendingJournal(manifest);
    const intent = {
      id: "00000000-0000-4000-8000-0000000000bb",
      intentHash: transactionIntent({ to: contract, data: "0xdeadbeef", value: 1n }),
      nonce: 4,
      startedBlock: "120",
      hash: transactionHash
    };
    journal.write(account, intent);
    journal.writeCleared(account, { nonce: 3, startedBlock: "118" });
    const scope =
      "11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327:0xabababababababababababababababababababababababababababababababab:0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a";
    expect(entries()).toEqual({
      [`labx:pending:v1:${scope}`]:
        '{"id":"00000000-0000-4000-8000-0000000000bb","intentHash":"0x4897e6f9a48bceef966b9a3f23764575d4f46f4969d2eddd50d98dd4236423d7","nonce":4,"startedBlock":"120","hash":"0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"}',
      [`labx:pending-cleared:v1:${scope}`]: '{"nonce":3,"startedBlock":"118"}'
    });
    expect(journal.read(account)).toEqual(intent);
    expect(journal.readCleared(account)).toEqual({ nonce: 3, startedBlock: "118" });
  });

  it("transaction outcome checkpoints", async () => {
    const { storage, entries } = memoryStorage();
    const submitted: SubmittedAction = { hash: transactionHash, account, chainId: 11155111, to: contract, data: "0x", value: 0n };
    const prepared: PreparedAction = {
      action: { kind: "refund", id: 1n },
      account,
      chainId: 11155111,
      to: contract,
      value: 0n,
      data: "0x",
      title: "Refund",
      amountUsdc: 0n,
      recipient: account,
      block: { number: 1n, hash: blockHash, timestamp: 1n },
      walletRevision: 1
    };
    const service: Parameters<typeof createTransactionOutcomes>[0] = {
      manifest,
      submit: async () => submitted,
      captureOutcomeLineage: () => null,
      // The send is watched at nonce 4 and still pending, so its checkpoint stays.
      confirm: async ({ transaction, beforeJournalWatch }) => {
        beforeJournalWatch?.({
          transaction: { ...transaction, nonce: 4 },
          pending: { id: "characterization", hash: transaction.hash, nonce: 4 }
        });
        return { kind: "pending", hash: transaction.hash };
      },
      pending: unused,
      resume: unused,
      inspectOutcome: unused,
      settlePending: unused,
      hashReplaced: unused,
      retainOutcome: unused,
      acknowledgeOutcome: unused
    };
    await createTransactionOutcomes(service, () => storage).submit(prepared, new WalletSession(undefined, 11155111));
    expect(entries()).toEqual({
      "labx:outcome:v1:11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327:0xabababababababababababababababababababababababababababababababab:0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a:0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd":
        "0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"
    });
    const reloaded = createTransactionOutcomes(service, () => storage);
    reloaded.hydrate(account);
    expect(reloaded.getSnapshot(account)).toEqual([{ id: transactionHash, hash: transactionHash, account, kind: "recovery" }]);
  });

  it("wallet consent and its revocation", () => {
    const local = memoryStorage(),
      session = memoryStorage();
    vi.stubGlobal("window", { location: { origin: "https://labx.example" }, localStorage: local.storage, sessionStorage: session.storage });
    const key = consentKey("characterization-project", `3:11155111:${contract.toLowerCase()}:${manifest.runtimeCodeHash}`);
    const consent = saveWalletConsent(key, { connectorId: "injected", account, chainId: 11155111 });
    const saved =
      "labx:wallet-consent:v1:https://labx.example:characterization-project:3:11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327:0xabababababababababababababababababababababababababababababababab";
    const raw =
      '{"connectorId":"injected","account":"0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A","chainId":11155111,"version":1,"id":"00000000-0000-4000-8000-000000000001"}';
    expect(local.entries()).toEqual({ [saved]: raw });
    expect(readWalletConsent(key)).toEqual(consent);
    // Revoking deletes the consent and records it in this tab's session, so this tab never restores that consent again.
    expect(revokeWalletConsent(key)).toBe("global");
    expect(local.entries()).toEqual({});
    expect(session.entries()).toEqual({ [`${saved}:revoked`]: raw });
  });

  it("notification read watermark", () => {
    const { storage, entries } = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", new EventTarget());
    markNotificationRead({
      deployment: `11155111:${contract.toLowerCase()}`,
      identity: `${blockHash}:${transactionHash}:3`,
      blockNumber: "101",
      logIndex: 3
    });
    expect(entries()).toEqual({
      "labx:notifications:read:11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327":
        '{"version":1,"deployment":"11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327","identity":"0xefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef:0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd:3","blockNumber":"101","logIndex":3}'
    });
  });

  it("commitment and preparation records", async () => {
    const { store, entries } = recordingStore();
    const input = { nft, tokenId: "7", publicSummary: "Escrowed NFT prize.", privateCommitment: "Private draw note" };
    const signature = await seller.signMessage({ message: workflowMessage("commitment", context, account, input, deadline) });
    const { commit } = await saveAuthenticatedCommitment(store, { address: account, input, deadline, signature }, context, verifyMessage);
    expect(await entries()).toEqual({
      "reserve:0x4df734c4e92d8d6ddfca0abb4231d6a76595f3efb000eb55f2e8d971b4288a19":
        '{"seller":"0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A","nft":"0x5FbDB2315678afecb367f032d93F642f64180aa3","tokenId":"7","publicSummary":"Escrowed NFT prize.","publicHash":"0xc2fdf523e0f3ec60c9d3e699a45d2d7643e1e9a0dea486ade9502bafcb050c2c","privateHash":"0x25693dab27e2da3ab8014d763a71f803764f3700643950e392c343206b0690ed","salt":"0xa5e4e1847d16129c5d74758f55ac8f7c0c0c04a3409502f68031e7fbd31405c9","nonce":"0x23b1a9241247bfced38d92628eee48416a71c070579001a95edf0b25ff436faa","commit":"0x4df734c4e92d8d6ddfca0abb4231d6a76595f3efb000eb55f2e8d971b4288a19","chainId":"11155111","labx":"0x8b0332D0ca48908e174F42eA1b3123e63f3F4327"}',
      "reserve-request:v3:0xc427f541c588c1653e1f22176c2718ca60c816659834d3d541c093299e1ae57c":
        "0x4df734c4e92d8d6ddfca0abb4231d6a76595f3efb000eb55f2e8d971b4288a19"
    });
    expect(await readReserveRecord(store, commit)).toEqual(JSON.parse((await store.get(`reserve:${commit}`))!));
  });

  it("agreements", async () => {
    const { store, entries } = recordingStore();
    const request = {
      address: account,
      pieceId: "7",
      terms: true,
      rules: true,
      age: true,
      termsHash: PUBLISHED_TERMS_HASH,
      deadline,
      signature: "0x" as Hex
    };
    await recordAgreement(
      store,
      { ...request, signature: await seller.signMessage({ message: agreementMessage(request, context) }) },
      context,
      NOW
    );
    expect(await entries()).toEqual({
      "agree:v2:0xaae775088a1763b248fdb4e6a53f85bdcbc791caa849f5f7a9bcea1fa8ad65f3": String.raw`{"version":2,"identity":"LABx agreement identity v2\n{\"origin\":\"https://labx.example\",\"chainId\":11155111,\"contract\":\"0x8b0332d0ca48908e174f42ea1b3123e63f3f4327\",\"address\":\"0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a\",\"pieceId\":\"7\",\"termsHash\":\"0x653a59619128ccbd7b75b40db072ff9aab5c5a547caf1ccaf9de67079c463f25\"}","address":"0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a","pieceId":"7","context":{"origin":"https://labx.example","chainId":11155111,"contract":"0x8b0332D0ca48908e174F42eA1b3123e63f3F4327","termsHash":"0x653a59619128ccbd7b75b40db072ff9aab5c5a547caf1ccaf9de67079c463f25","termsVersion":"labx-membership-2026-10-07-v3"},"terms":true,"rules":true,"age":true,"deadline":"1794744120","signature":"0x499e3cea97db664419622c5d7c7a6f7adda9411254c097b1442dd7c54346ed22529f75b3984eed5ef7f0363675cde98d16003b22267f5d2b95faff0c559f93931c","message":"LABx agreement v2\n{\"origin\":\"https://labx.example\",\"chainId\":11155111,\"contract\":\"0x8b0332d0ca48908e174f42ea1b3123e63f3f4327\",\"address\":\"0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a\",\"pieceId\":\"7\",\"termsHash\":\"0x653a59619128ccbd7b75b40db072ff9aab5c5a547caf1ccaf9de67079c463f25\",\"terms\":true,\"rules\":true,\"age\":true,\"deadline\":\"1794744120\"}","at":"2026-11-15T12:00:00.000Z","evidence":"wallet-signed assertion; not proof of purchase, age or legal enforceability"}`
    });
    const selection = { raffleIds: ["7"], purchases: [] };
    const signature = await seller.signMessage({ message: workflowMessage("private records", context, account, selection, deadline) });
    expect(await privateRecords(store, { address: account, input: selection, deadline, signature }, context, verifyMessage)).toEqual({
      agreements: [{ raffleId: "7", recorded: true, at: "2026-11-15T12:00:00.000Z" }],
      receipts: []
    });
  });

  it("receipt slots", async () => {
    const { store, entries } = recordingStore();
    const reader: PurchaseReader = {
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
            topics: encodeEventTopics({ abi: [purchaseEvent], eventName: "PackPurchased", args: { id: 1n, buyer: account } }) as Hex[],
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
    // The first address, then a correction, which takes the next slot.
    for (const to of ["buyer@example.com", "work@example.com"]) {
      const request: ReceiptRequest = { address: account, to, transactionHash, logIndex: 3, deadline, signature: "0x" };
      const signed = { ...request, signature: await seller.signMessage({ message: receiptAuthorizationMessage(request, context) }) };
      await deliverPurchaseReceipt(store, signed, context, reader, async () => true, "LABx <receipts@labx.example>", "44".repeat(32), NOW);
    }
    const saved = "receipt:v2:0x4c91474700fc3700d41733846d1d8b1ba260e5e2b09753213e43dc5a3c71c54a";
    expect(await entries()).toEqual({
      [saved]: String.raw`{"version":2,"identity":"11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327:0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd:3","address":"0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a","to":"buyer@example.com","createdAt":1794744000000,"transportIdentity":"4444444444444444444444444444444444444444444444444444444444444444","payload":{"from":"LABx <receipts@labx.example>","to":"buyer@example.com","subject":"LABx membership pack — Raffle #1","html":"<p>Your <strong>2 × Entry</strong> membership pack for <strong>Raffle #1</strong> is recorded.</p>\n<p>2 bonus entries. Pack price 50.000001 USDC. Nonrefundable processing fee 10.00 USDC.</p>\n<p>If this raffle is cancelled, only the pack price is refundable.</p>\n<p>Bonus entries expire 12 months after they are recorded.</p>","text":"Membership pack: 2 × Entry\nPiece: Raffle #1\nBonus entries: 2\nPack price: 50.000001 USDC\nNonrefundable processing fee: 10.00 USDC\nIf this raffle is cancelled, only the pack price is refundable.\nBonus entries expire 12 months after they are recorded.\nThis note is a membership receipt."}}`,
      [`${saved}:sent`]: "delivered",
      [`${saved}:1`]: String.raw`{"version":2,"identity":"11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327:0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd:3","address":"0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a","to":"work@example.com","createdAt":1794744000000,"transportIdentity":"4444444444444444444444444444444444444444444444444444444444444444","payload":{"from":"LABx <receipts@labx.example>","to":"work@example.com","subject":"LABx membership pack — Raffle #1","html":"<p>Your <strong>2 × Entry</strong> membership pack for <strong>Raffle #1</strong> is recorded.</p>\n<p>2 bonus entries. Pack price 50.000001 USDC. Nonrefundable processing fee 10.00 USDC.</p>\n<p>If this raffle is cancelled, only the pack price is refundable.</p>\n<p>Bonus entries expire 12 months after they are recorded.</p>","text":"Membership pack: 2 × Entry\nPiece: Raffle #1\nBonus entries: 2\nPack price: 50.000001 USDC\nNonrefundable processing fee: 10.00 USDC\nIf this raffle is cancelled, only the pack price is refundable.\nBonus entries expire 12 months after they are recorded.\nThis note is a membership receipt."}}`,
      [`${saved}:1:sent`]: "delivered"
    });
    expect(await receiptStatus(store, context, { transactionHash, logIndex: 3 }, account, "44".repeat(32), NOW)).toEqual({
      sent: [
        { to: "buyer@example.com", status: "delivered" },
        { to: "work@example.com", status: "delivered" }
      ],
      full: false
    });
  });

  it("notification activation, pages and terminal markers", async () => {
    const { store, entries } = recordingStore();
    const activation = { number: 100n, hash: `0x${"11".repeat(32)}` as Hex, timestamp: 1n };
    const finalized = { number: 101n, hash: blockHash, timestamp: 2n };
    const event: NotificationEvent = {
      kind: "draft-created",
      eventName: "RaffleCreated",
      label: "Draft awaiting review",
      raffleId: "1",
      blockNumber: "101",
      blockHash,
      transactionHash,
      transactionIndex: 0,
      logIndex: 0,
      occurredAt: "2026-11-15T11:59:00.000Z",
      href: "/review/1"
    };
    const source: NotificationProcessorSource = {
      deployment: `11155111:${contract.toLowerCase()}`,
      origin: "https://labx.example",
      latest: activation,
      finalized: async () => finalized,
      block: async number => ({ ...(number === activation.number ? activation : finalized), gasLimit: 30_000_000n }),
      events: async (fromBlock, toBlock) => ({
        events: [event],
        range: { fromBlock, toBlock },
        finalized,
        ...(fromBlock === toBlock ? { singleBlock: { number: fromBlock, hash: blockHash, gasLimit: 30_000_000n } } : {})
      })
    };
    const run = () =>
      processNotifications({
        store,
        source,
        sender: async () => true,
        from: "LABx <alerts@labx.example>",
        transportIdentity: "a".repeat(64),
        now: NOW
      });
    const saved = "raffle-notifications:v1:11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327";
    const activationRecord =
      '{"version":1,"deployment":"11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327","blockNumber":"100","blockHash":"0x1111111111111111111111111111111111111111111111111111111111111111"}';
    // The first run records only the activation boundary. The next ingests the finalized page and mails its event.
    await run();
    expect(await entries()).toEqual({ [`${saved}:activation`]: activationRecord });
    await run();
    const mail = "raffle-notification:0x9250c83c27b9ca45709e5bb26354680c9b8441ff7af97da7fd591f39c6d037d3";
    expect(await entries()).toEqual({
      [`${saved}:activation`]: activationRecord,
      [`${saved}:activation-verified`]:
        '{"version":1,"blockNumber":"100","blockHash":"0x1111111111111111111111111111111111111111111111111111111111111111"}',
      [`${saved}:page:101`]:
        '{"version":2,"kind":"single-block","deployment":"11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327","startBlock":"101","actualEnd":"101","nextBlock":"102","events":[{"kind":"draft-created","eventName":"RaffleCreated","label":"Draft awaiting review","raffleId":"1","blockNumber":"101","blockHash":"0xefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef","transactionHash":"0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","transactionIndex":0,"logIndex":0,"occurredAt":"2026-11-15T11:59:00.000Z","href":"/review/1"}],"blockNumber":"101","blockHash":"0xefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef","gasLimit":"30000000"}',
      [`${saved}:ingestion-proof:102`]: "101",
      [`${saved}:ingestion-hint`]: "102",
      [`${saved}:last-ingested-page`]: "101",
      [`${saved}:ingestion-status`]: '{"version":1,"state":"advanced","nextBlock":"102","recordedAt":1794744000000}',
      [mail]: String.raw`{"version":1,"identity":"11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327:0xefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef:0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd:0:RaffleCreated","deployment":"11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327","binding":{"kind":"draft-created","eventName":"RaffleCreated","label":"Draft awaiting review","raffleId":"1","blockNumber":"101","blockHash":"0xefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef","transactionHash":"0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","transactionIndex":0,"logIndex":0,"occurredAt":"2026-11-15T11:59:00.000Z","href":"/review/1"},"createdAt":1794744000000,"transportIdentity":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","payload":{"from":"LABx <alerts@labx.example>","to":"team@fantomlabs.io","subject":"[LABx] Draft awaiting review: Raffle #1","text":"Draft awaiting review\nRaffle #1\nRecorded on Sepolia at 2026-11-15T11:59:00.000Z.\nhttps://labx.example/review/1","html":"<p><strong>Draft awaiting review</strong></p><p>Raffle #1</p><p>Recorded on Sepolia at 2026-11-15T11:59:00.000Z.</p><p><a href=\"https://labx.example/review/1\" >View raffle</a></p>"}}`,
      [`${mail}:accepted`]: "accepted",
      [`${saved}:page:101:terminal:0`]: "terminal",
      [`${saved}:page:101:resume`]: "0",
      [`${saved}:page:101:terminal-proof:1`]: "proved",
      [`${saved}:page:101:terminal-prefix`]: "1",
      [`${saved}:retry-proof:102`]: "101",
      [`${saved}:retry-hint`]: "102"
    });
  });

  it("draw runner lease, cursor and low-water mark", async () => {
    const { store, entries } = recordingStore();
    const scans: unknown[][] = [];
    const chain: DrawChain = {
      runner: "0x5CbDd86a2FA8Dc4bDdd8a8f69dBa48572EeC07FB",
      contract,
      balance: async () => MIN_BALANCE,
      scan: async (cursor, lowWater, open) => {
        scans.push([cursor, lowWater, open]);
        return { candidates: [], nextCursor: 4n, lowWater: 3n, open: [2n], stop: null, readCount: 3 };
      },
      privilegedAddresses: unused,
      read: unused,
      prepare: unused,
      nonces: unused,
      quote: unused,
      pendingAt: unused,
      sign: unused,
      broadcast: unused,
      wait: unused
    };
    await runDraw({ chain, store, now: () => NOW, deadline: NOW + RUN_MS });
    expect(await entries()).toEqual({
      "draw-runner:lease:5m:5982480": "2026-11-15T12:00:00.000Z",
      "draw-runner:cursor": "4",
      "draw-runner:low-water": "0x8b0332d0ca48908e174f42ea1b3123e63f3f4327:3:2"
    });
    // The next run, in the next lease window, scans from the saved cursor, mark and list.
    const later = NOW + LEASE_BUCKET_MS;
    await runDraw({ chain, store, now: () => later, deadline: later + RUN_MS });
    expect(scans).toEqual([
      [1n, 1n, []],
      [4n, 3n, [2n]]
    ]);
  });
});
