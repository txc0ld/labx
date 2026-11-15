import { decodeFunctionData, encodeFunctionData, erc721Abi, type Hex } from "viem";
import { transactionIntent } from "./pending-journal";
import { raffleAbi } from "./abi";
import { hash, sameAddress } from "./validation";
import type { RaffleService, WalletSessionPort } from "./ports";
import type { TransactionOutcomes } from "./transaction-outcomes";
import type { CanonicalReceipt, DeploymentManifest, DraftInput, RaffleSnapshot, SubmissionCheckpoint, SubmittedAction, WorkflowAction } from "./types";

type Step = "createDraft" | "approvePrize" | "escrow";
type Pending = { step: Step; hash: Hex | null; checkpoint?: SubmissionCheckpoint };
type Failure = { step: Step; hash: Hex; nonce: number; blockNumber: string };
/**
 * confirmedBlock is the block of the newest step this Create confirmed, or the block by which a lost custody step's nonce
 * was mined. Create acts only on reads at or after it.
 */
export type CreateRecord =
  | { kind: "preparing"; data: Hex; requestIdentity: Hex | null }
  | { kind: "draft"; data: Hex; creationHash: Hex | null; id: string | null; pending: Pending | null; lastFailure?: Failure; confirmedBlock?: string };
export function createStorageKey(service: RaffleService, seller: string) {
  const m = service.manifest;
  return `labx:create:v1:${m.chainId}:${m.address.toLowerCase()}:${m.runtimeCodeHash.toLowerCase()}:${seller.toLowerCase()}`;
}
export function encodeDraft(draft: DraftInput) {
  return encodeFunctionData({ abi: raffleAbi, functionName: "createRaffle", args: [draft.nft, draft.tokenId, draft.salesEnd, draft.reserveNonce, draft.reserveCommit, draft.title, draft.packs] });
}
export function decodeDraft(data: Hex): DraftInput {
  const call = decodeFunctionData({ abi: raffleAbi, data });
  if (call.functionName !== "createRaffle") throw new Error("Invalid saved draft.");
  const [nft, tokenId, salesEnd, reserveNonce, reserveCommit, title, packs] = call.args;
  return { nft, tokenId, salesEnd, reserveNonce, reserveCommit, title, packs };
}
export function readCreateRecord(storage: Storage, key: string): CreateRecord | null {
  const raw = storage.getItem(key);
  if (raw === null) return null;
  const v: unknown = JSON.parse(raw);
  if (!v || typeof v !== "object" || !("kind" in v)) throw new Error("Saved creation is invalid. Recover wallet activity before creating again.");
  if (v.kind === "preparing" && "data" in v && typeof v.data === "string" && /^0x[0-9a-f]+$/i.test(v.data) && "requestIdentity" in v) {
    const data: Hex = `0x${v.data.slice(2)}`;
    decodeDraft(data);
    return { kind: "preparing", data, requestIdentity: v.requestIdentity === null ? null : hash(v.requestIdentity) };
  }
  if (v.kind !== "draft" || !("data" in v) || typeof v.data !== "string" || !/^0x[0-9a-f]+$/i.test(v.data) || !("creationHash" in v) || !("id" in v) || !("pending" in v)) throw new Error("Saved creation is invalid.");
  const data: Hex = `0x${v.data.slice(2)}`;
  decodeDraft(data);
  if (v.id !== null && (typeof v.id !== "string" || !/^[1-9]\d{0,77}$/.test(v.id))) throw new Error("Invalid saved raffle ID.");
  let pending: Pending | null = null;
  if (v.pending !== null) {
    const p = v.pending;
    if (!p || typeof p !== "object" || !("step" in p) || !("hash" in p) || p.step !== "createDraft" && p.step !== "approvePrize" && p.step !== "escrow") throw new Error("Invalid saved creation step.");
    pending = { step: p.step, hash: p.hash === null ? null : hash(p.hash), ...("checkpoint" in p ? { checkpoint: parseCheckpoint(p.checkpoint) } : {}) };
  }
  let lastFailure: Failure | undefined;
  if ("lastFailure" in v) {
    const f = v.lastFailure;
    if (!f || typeof f !== "object" || !("step" in f) || f.step !== "createDraft" && f.step !== "approvePrize" && f.step !== "escrow" || !("hash" in f) || !("nonce" in f) || typeof f.nonce !== "number" || !Number.isSafeInteger(f.nonce) || f.nonce < 0 || !("blockNumber" in f) || typeof f.blockNumber !== "string" || !/^\d+$/.test(f.blockNumber)) throw new Error("Invalid creation failure receipt.");
    lastFailure = { step: f.step, hash: hash(f.hash), nonce: f.nonce, blockNumber: f.blockNumber };
  }
  let confirmedBlock: string | undefined;
  if ("confirmedBlock" in v) {
    if (typeof v.confirmedBlock !== "string" || !/^\d+$/.test(v.confirmedBlock)) throw new Error("Invalid saved creation block.");
    confirmedBlock = v.confirmedBlock;
  }
  return { kind: "draft", data, id: v.id, creationHash: v.creationHash === null ? null : hash(v.creationHash), pending, ...(lastFailure ? { lastFailure } : {}), ...(confirmedBlock ? { confirmedBlock } : {}) };
}
function parseCheckpoint(value: unknown): SubmissionCheckpoint {
  if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string" || !value.id || !("nonce" in value) || typeof value.nonce !== "number" || !Number.isSafeInteger(value.nonce) || value.nonce < 0 || !("intentHash" in value) || !("startedBlock" in value) || typeof value.startedBlock !== "string" || !/^\d+$/.test(value.startedBlock)) throw new Error("Invalid creation transaction checkpoint.");
  return { id: value.id, nonce: value.nonce, intentHash: hash(value.intentHash), startedBlock: value.startedBlock };
}
export function captureCreateGeneration(storage: Storage, key: string) {
  return { raw: storage.getItem(key), generation: storage.getItem(`${key}:generation`) };
}
export function assertCreateGeneration(storage: Storage, key: string, expected: ReturnType<typeof captureCreateGeneration>) {
  const current = captureCreateGeneration(storage, key);
  if (current.raw !== expected.raw || current.generation !== expected.generation) throw new Error("Creation changed in another tab. Review its saved state before clicking Create again.");
}
export function advanceCreateGeneration(storage: Storage, key: string) {
  const generation = crypto.randomUUID();
  storage.setItem(`${key}:generation`, generation);
  if (storage.getItem(`${key}:generation`) !== generation) throw new Error("Creation recovery could not be saved.");
}
/** `expected` null retires a saved creation that can't be read at all, keeping its raw text in the archive. */
export async function retireUnsentCreate({ service, wallet, storage, key, expected, assertIntent }: {
  service: RaffleService; wallet: WalletSessionPort; storage: Storage; key: string; expected: CreateRecord | null; assertIntent: () => void;
}) {
  assertIntent();
  const raw = storage.getItem(key);
  let saved: CreateRecord | null | "unreadable";
  try { saved = readCreateRecord(storage, key); } catch { saved = "unreadable"; }
  const unchanged = expected ? saved !== "unreadable" && saved !== null && serializeCreateRecord(saved) === serializeCreateRecord(expected) : saved === "unreadable";
  if (raw === null || !unchanged) throw new Error("The saved creation changed. Reload before editing.");
  if (expected?.kind === "draft" && (expected.id !== null || expected.creationHash !== null || expected.pending !== null)) throw new Error("Recover the on-chain creation before editing.");
  if (await service.pending({ wallet })) throw new Error("Recover the unresolved wallet transaction before editing.");
  assertIntent();
  if (storage.getItem(key) !== raw) throw new Error("The saved creation changed. Reload before editing.");
  archiveCreate(storage, key, raw);
}
/**
 * Retires a created raffle's record once Create can no longer finish it: the draft was edited, cancelled or listed on its own page,
 * or its deadline passed before the NFT was locked. The raffle stays on chain and in the seller's list. A record with its own send
 * saved is left to transaction recovery, and any unresolved wallet transaction keeps the record. Returns whether it was retired.
 */
export async function retireStaleCreate({ service, wallet, storage, key, expected, assertIntent }: {
  service: RaffleService; wallet: WalletSessionPort; storage: Storage; key: string; expected: CreateRecord; assertIntent: () => void;
}) {
  if (expected.kind !== "draft" || expected.id === null || expected.pending !== null) return false;
  const session = wallet.getSnapshot();
  if (session.kind !== "connected") throw new Error("Connect the seller wallet.");
  const snapshot = await service.readRaffle({ id: BigInt(expected.id) });
  assertIntent();
  const r = snapshot.raffle;
  const data = encodeDraft({ nft: r.nft, tokenId: r.tokenId, salesEnd: r.salesEnd, reserveNonce: r.reserveNonce, reserveCommit: r.reserveCommit, title: r.title, packs: snapshot.packs });
  if (r.phase === 0 && sameAddress(r.seller, session.account) && data === expected.data && (r.escrowed || snapshot.block.timestamp < r.salesEnd)) return false;
  if (await service.pending({ wallet })) throw new Error("Finish your pending wallet transaction first.");
  assertIntent();
  const raw = storage.getItem(key);
  const saved = readCreateRecord(storage, key);
  if (raw === null || saved === null || serializeCreateRecord(saved) !== serializeCreateRecord(expected)) throw new Error("The saved creation changed. Review it before continuing.");
  archiveCreate(storage, key, raw);
  return true;
}
/**
 * The record Create continues on raffle `id`'s page, under the Create lock: Studio's record when it holds this exact draft,
 * otherwise the raffle's own record, which starts from the displayed draft. A raffle record left from an earlier version of
 * the draft, such as after a rejected approval and another edit, is replaced once retireStaleCreate retires it.
 */
export async function raffleCreateRecord({ service, wallet, storage, baseKey, id, draft, assertIntent }: {
  service: RaffleService; wallet: WalletSessionPort; storage: Storage; baseKey: string; id: bigint; draft: DraftInput; assertIntent: () => void;
}): Promise<{ key: string; record: DraftRecord }> {
  const data = encodeDraft(draft);
  const active = readCreateRecord(storage, baseKey);
  const key = active?.kind === "draft" && active.data === data && (active.id === null || active.id === id.toString()) ? baseKey : `${baseKey}:raffle:${id}`;
  const fresh: DraftRecord = { kind: "draft", data, id: id.toString(), creationHash: null, pending: null };
  let record = readCreateRecord(storage, key) ?? fresh;
  if (record.kind !== "draft") throw new Error("Recover the saved draw setup first.");
  if (record.data !== data && await retireStaleCreate({ service, wallet, storage, key, expected: record, assertIntent })) record = fresh;
  writeCreateRecord(storage, key, record);
  return { key, record };
}
function archiveCreate(storage: Storage, key: string, raw: string) {
  const archive = `${key}:retired:${crypto.randomUUID()}`;
  storage.setItem(archive, raw);
  if (storage.getItem(archive) !== raw) throw new Error("Creation recovery could not be retained.");
  advanceCreateGeneration(storage, key);
  storage.removeItem(key);
  if (storage.getItem(key) !== null) throw new Error("The saved creation could not be retired.");
}
export function serializeCreateRecord(record: CreateRecord) {
  if (record.kind === "preparing") return JSON.stringify({ kind: record.kind, data: record.data, requestIdentity: record.requestIdentity });
  const p = record.pending, checkpoint = p?.checkpoint, f = record.lastFailure;
  return JSON.stringify({ kind: record.kind, data: record.data, id: record.id, creationHash: record.creationHash,
    pending: p ? { step: p.step, hash: p.hash, ...(checkpoint ? { checkpoint: { id: checkpoint.id, nonce: checkpoint.nonce, intentHash: checkpoint.intentHash, startedBlock: checkpoint.startedBlock } } : {}) } : null,
    ...(f ? { lastFailure: { step: f.step, hash: f.hash, nonce: f.nonce, blockNumber: f.blockNumber } } : {}),
    ...(record.confirmedBlock ? { confirmedBlock: record.confirmedBlock } : {}) });
}
export function writeCreateRecord(storage: Storage, key: string, record: CreateRecord) {
  const raw = serializeCreateRecord(record);
  storage.setItem(key, raw);
  if (storage.getItem(key) !== raw) throw new Error("Creation recovery could not be saved. No new wallet request is allowed.");
}
export function retireCompletedCreate(storage: Storage, key: string, expected: Extract<CreateRecord, { kind: "draft" }>, id: bigint) {
  const saved = readCreateRecord(storage, key);
  if (saved?.kind !== "draft" || saved.id !== id.toString() || saved.pending !== null || serializeCreateRecord(saved) !== serializeCreateRecord(expected)) throw new Error("Creation recovery changed before completion.");
  const raw = JSON.stringify({ id: id.toString(), creationHash: saved.creationHash });
  const historyKey = `${key}:completed:${id}`;
  storage.setItem(historyKey, raw);
  if (storage.getItem(historyKey) !== raw) throw new Error("The completed creation receipt could not be retained.");
  advanceCreateGeneration(storage, key);
  storage.removeItem(key);
  if (storage.getItem(key) !== null) throw new Error("The completed creation could not be retired.");
}
type DraftRecord = Extract<CreateRecord, { kind: "draft" }>;
/** The page's outcome owner, which retires the outcomes of a send that a step's own watch finds replaced. */
type CreateOutcomes = Pick<TransactionOutcomes, "retireReplaced">;
function stepTransaction(service: RaffleService, draft: DraftInput, step: Step, id: string | null) {
  if (step === "createDraft") return { to: service.manifest.address, data: encodeDraft(draft), value: 0n };
  if (!id) throw new Error("Recover the created raffle before its custody transaction.");
  return step === "approvePrize"
    ? { to: draft.nft, data: encodeFunctionData({ abi: erc721Abi, functionName: "approve", args: [service.manifest.address, draft.tokenId] }), value: 0n }
    : { to: service.manifest.address, data: encodeFunctionData({ abi: raffleAbi, functionName: "escrow", args: [BigInt(id)] }), value: 0n };
}
async function settleCreateStep({ service, wallet, record, save, assertIntent, transaction, recoveryHash, outcomes }: {
  service: RaffleService; wallet: WalletSessionPort; record: DraftRecord; save: (record: DraftRecord) => void;
  assertIntent: () => void; transaction?: SubmittedAction; recoveryHash?: Hex; outcomes?: CreateOutcomes;
}): Promise<CanonicalReceipt> {
  const session = wallet.getSnapshot();
  if (session.kind !== "connected" || !record.pending) throw new Error("Recover the saved creation transaction first.");
  let current = record;
  let pending = record.pending;
  const expected = stepTransaction(service, decodeDraft(record.data), pending.step, record.id);
  const intentHash = transactionIntent(expected);
  const journal = await service.pending({ wallet, expectedIntent: intentHash });
  assertIntent();
  if (pending.checkpoint && (pending.checkpoint.intentHash !== intentHash || journal && journal.id !== pending.checkpoint.id)) throw new Error("The unresolved wallet transaction differs from this creation checkpoint.");
  if (!pending.checkpoint && journal) {
    if (!journal.checkpoint) throw new Error("The pending wallet transaction has no verified creation checkpoint.");
    pending = { ...pending, checkpoint: journal.checkpoint };
    current = { ...current, pending }; save(current);
  }
  if (recoveryHash && !pending.checkpoint && pending.step !== "createDraft") throw new Error("This older saved custody send has no nonce checkpoint. Recover its original wallet transaction before continuing.");
  const txHash = recoveryHash ?? pending.hash ?? journal?.hash;
  if (!txHash) throw new Error("The wallet response is uncertain. Open Advanced recovery and enter its Ethereum transaction hash. An unknown send cannot be discarded.");
  // A hash the wallet returned for this step may sit at a nonce the wallet chose; a pasted one must match the checkpoint's.
  const nonceMatters = recoveryHash !== undefined;
  const persistHash = (receipt: CanonicalReceipt) => {
    if (pending.checkpoint && (nonceMatters && receipt.nonce !== pending.checkpoint.nonce || receipt.blockNumber < BigInt(pending.checkpoint.startedBlock))) throw new Error("This receipt does not match the saved creation nonce.");
    pending = { ...pending, hash: receipt.hash };
    current = { ...current, pending }; save(current);
  };
  let tx: SubmittedAction | null | undefined = transaction;
  if (!tx && journal) tx = await service.resume({ hash: txHash, wallet, expectedJournal: journal });
  const outcome = tx
    ? await service.confirm({ transaction: tx, timeoutMs: 120_000, beforeJournalClear: cleared => { persistHash(cleared.receipt); outcomes?.retireReplaced(cleared); } })
    : await service.inspectOutcome({ hash: txHash, account: session.account, timeoutMs: 120_000 });
  if (outcome.kind === "pending" || outcome.kind === "unknown") throw new Error("Creation stopped. Wait for canonical confirmation, then click Create to resume.");
  const receipt = outcome.receipt;
  if (receipt.chainId !== service.manifest.chainId || !sameAddress(receipt.account, session.account)) throw new Error("The creation receipt belongs to another wallet or network.");
  if (pending.checkpoint && (nonceMatters && receipt.nonce !== pending.checkpoint.nonce || receipt.blockNumber < BigInt(pending.checkpoint.startedBlock))) throw new Error("This receipt does not match the saved creation nonce.");
  const exact = receipt.to !== null && sameAddress(receipt.to, expected.to) && receipt.data.toLowerCase() === expected.data.toLowerCase() && receipt.value === expected.value;
  if (receipt.status !== "success" || !exact) {
    if (!pending.checkpoint) throw new Error("This older saved send has no nonce checkpoint. Recover its original transaction or matching creation receipt before continuing.");
    await service.acknowledgeOutcome({ receipt, acknowledge: () => save({ ...current, pending: null, lastFailure: { step: pending.step, hash: receipt.hash, nonce: receipt.nonce, blockNumber: receipt.blockNumber.toString() } }) });
    throw new Error("The creation transaction reverted or was cancelled. Nothing else was sent. Click Create to retry this stage.");
  }
  persistHash(receipt);
  return receipt;
}
export async function recoverCreateTransaction({ service, wallet, record, save, assertIntent, hash: recoveryHash, outcomes }: {
  service: RaffleService; wallet: WalletSessionPort; record: DraftRecord; save: (record: DraftRecord) => void; assertIntent: () => void; hash: Hex; outcomes?: CreateOutcomes;
}) {
  let current = record;
  const persist = (next: DraftRecord) => { save(next); current = next; };
  const step = record.pending?.step;
  if (!step) throw new Error("There is no saved creation transaction to recover.");
  const receipt = await settleCreateStep({ service, wallet, record, save: persist, assertIntent, recoveryHash, outcomes });
  assertIntent();
  const confirmedBlock = receipt.blockNumber.toString();
  if (step === "createDraft") {
    const snapshot = await service.resolveCreatedDraft({ receipt, draft: decodeDraft(record.data) });
    assertIntent();
    persist({ ...current, creationHash: receipt.hash, id: snapshot.id.toString(), pending: null, confirmedBlock });
  } else persist({ ...current, pending: null, confirmedBlock });
}
type Deployment = Pick<DeploymentManifest, "chainId" | "address">;
/**
 * The newest block of a transaction this page session confirmed for each raffle, by chain and raffle contract: Create's
 * last step, or an owner review's approval or revocation. A page that mounts afterwards, such as the raffle page Create
 * opens, reads from it rather than from a node still behind it. It lives only in this document's memory, so no link can
 * set it, and a full reload starts again with no minimum.
 */
const confirmedBlocks = new Map<string, Map<bigint, bigint>>();
const deploymentKey = (deployment: Deployment) => `${deployment.chainId}:${deployment.address.toLowerCase()}`;
export function noteConfirmedBlock(deployment: Deployment, id: bigint, block: bigint) {
  const raffles = confirmedBlocks.get(deploymentKey(deployment)) ?? new Map<bigint, bigint>();
  if (block > (raffles.get(id) ?? 0n)) raffles.set(id, block);
  confirmedBlocks.set(deploymentKey(deployment), raffles);
}
/** The block noted for raffle `id`, or 0n. */
export function confirmedBlockOf(deployment: Deployment, id: bigint) {
  return confirmedBlocks.get(deploymentKey(deployment))?.get(id) ?? 0n;
}
/** The newest block noted for any raffle of the deployment, or 0n. */
export function newestConfirmedBlock(deployment: Deployment) {
  let newest = 0n;
  for (const block of confirmedBlocks.get(deploymentKey(deployment))?.values() ?? []) if (block > newest) newest = block;
  return newest;
}
export async function finishCreate({ service, wallet, draft, record, save, assertIntent, onStep, outcomes }: {
  service: RaffleService; wallet: WalletSessionPort; draft: DraftInput;
  record: Extract<CreateRecord, { kind: "draft" }>; save: (record: Extract<CreateRecord, { kind: "draft" }>) => void;
  assertIntent: () => void; onStep: (step: string) => void; outcomes?: CreateOutcomes;
}): Promise<RaffleSnapshot> {
  const session = wallet.getSnapshot();
  if (session.kind !== "connected") throw new Error("Connect the seller wallet.");
  let current = record;
  const persist = (next: typeof current) => { save(next); current = next; };
  const check = async () => { assertIntent(); await wallet.assertCurrent(session); assertIntent(); };
  const canonical = async (txHash: Hex) => {
    const outcome = await service.inspectOutcome({ hash: txHash, account: session.account, timeoutMs: 120_000 });
    if (outcome.kind !== "confirmed") throw new Error("Creation stopped. The exact transaction needs canonical confirmation before continuing.");
    return outcome.receipt;
  };
  const validateSnapshot = (snapshot: RaffleSnapshot) => {
    const r = snapshot.raffle;
    if (!sameAddress(r.seller, session.account) || encodeDraft({ nft: r.nft, tokenId: r.tokenId, salesEnd: r.salesEnd, reserveNonce: r.reserveNonce, reserveCommit: r.reserveCommit, title: r.title, packs: snapshot.packs }) !== current.data || r.phase !== 0) throw new Error("The canonical draft changed. Review its current state before continuing.");
  };
  const confirmed = (receipt: CanonicalReceipt) => persist({ ...current, pending: null, confirmedBlock: receipt.blockNumber.toString() });
  // A load-balanced RPC can answer "latest" from a node behind a step this Create confirmed, which shows the step undone
  // and would send it again, so a read older than the newest confirmed step is read again.
  const readCustody = async (id: bigint) => {
    for (let attempt = 1; ; attempt++) {
      const state = await service.readAccount({ id, account: session.account });
      if (current.confirmedBlock === undefined || state.snapshot.block.number >= BigInt(current.confirmedBlock)) { validateSnapshot(state.snapshot); return state; }
      if (attempt >= 5) throw new Error("Creation stopped. The network hasn't caught up yet. Click Create again in a moment.");
      await new Promise(resolve => setTimeout(resolve, 2_000));
    }
  };
  const send = async (action: WorkflowAction & { kind: Step }) => {
    await check();
    const journal = await service.pending({ wallet, expectedIntent: transactionIntent(stepTransaction(service, draft, action.kind, current.id)) });
    await check();
    let tx: SubmittedAction | undefined;
    if (current.pending && current.pending.step !== action.kind) throw new Error("Recover the earlier creation step first.");
    if (!current.pending && journal) {
      if (!journal.checkpoint) throw new Error("The pending wallet transaction has no verified creation checkpoint.");
      persist({ ...current, pending: { step: action.kind, hash: journal.hash, checkpoint: journal.checkpoint } });
    }
    if (!current.pending) {
      const prepared = await service.prepare({ action, wallet, ...(action.kind === "createDraft" ? {} : { expectedDraft: draft }) });
      await check();
      let requested: SubmissionCheckpoint | null = null;
      tx = await service.submit({ prepared, wallet, assertIntent,
        beforeRequest: checkpoint => {
          assertIntent(); requested = checkpoint;
          persist({ ...current, pending: { step: action.kind, hash: null, checkpoint } });
        },
        onNotDispatched: checkpoint => {
          if (requested?.id !== checkpoint.id) return;
          persist({ ...current, pending: null });
        }
      });
      persist({ ...current, pending: { step: action.kind, hash: tx.hash, ...(requested ? { checkpoint: requested } : {}) } });
    }
    return settleCreateStep({ service, wallet, record: current, save: persist, assertIntent, transaction: tx, outcomes });
  };
  await check();
  if (encodeDraft(draft) !== current.data) throw new Error("The saved draft differs from this creation intent.");
  // The step's pending record was cleared elsewhere, by Continue, its expiry or a mined nonce, before LABx learned the hash,
  // or after the wallet replaced or dropped the hash it saved. The chain settles the step here, so Create never waits on a
  // record that is gone and never sends a second draft. A saved hash the chain still knows settles by its own receipt below.
  const lost = current.pending;
  if (lost?.checkpoint && !await service.pending({ wallet })) {
    const state = await service.settleCheckpoint({ wallet, checkpoint: lost.checkpoint, hash: lost.hash });
    await check();
    if (state.kind === "waiting") throw new Error("Creation stopped. Wait for canonical confirmation, then click Create to resume.");
    if (state.kind !== "known") {
      let found: Hex | null = null;
      if (state.kind === "spent" && lost.step === "createDraft") {
        onStep("Checking the network for your draft…");
        found = await service.findCreation({ account: session.account, checkpoint: lost.checkpoint, spentAt: state.block });
      }
      await check();
      // Whatever used a lost custody step's nonce was mined by the block the service proved it spent at, so reads start there.
      const raised = state.kind === "spent" && lost.step !== "createDraft" && BigInt(current.confirmedBlock ?? 0) < state.block ? { confirmedBlock: state.block.toString() } : {};
      // A found draft continues from its receipt. Otherwise nothing of this step can land any more, or nothing is at its nonce
      // yet and the next send uses that nonce, so the steps below send only what the chain still needs.
      persist({ ...current, pending: found ? { ...lost, hash: found } : null, ...raised });
    }
  }
  let snapshot: RaffleSnapshot;
  if (current.creationHash) {
    snapshot = await service.resolveCreatedDraft({ receipt: await canonical(current.creationHash), draft });
  } else if (current.id) {
    snapshot = await service.readRaffle({ id: BigInt(current.id) });
  } else {
    onStep("Creating the on-chain draft…");
    const receipt = await send({ kind: "createDraft", draft });
    snapshot = await service.resolveCreatedDraft({ receipt, draft });
    persist({ ...current, creationHash: receipt.hash, id: snapshot.id.toString(), pending: null, confirmedBlock: receipt.blockNumber.toString() });
  }
  validateSnapshot(snapshot);
  await check();
  let account = await readCustody(snapshot.id);
  if (current.pending?.step === "approvePrize") {
    confirmed(await send({ kind: "approvePrize", id: snapshot.id }));
    account = await readCustody(snapshot.id);
  }
  if (current.pending?.step === "escrow") {
    confirmed(await send({ kind: "escrow", id: snapshot.id }));
    account = await readCustody(snapshot.id);
  }
  if (!account.snapshot.raffle.escrowed) {
    if (!account.nftApproved) {
      onStep("Approve this NFT in your wallet…");
      confirmed(await send({ kind: "approvePrize", id: snapshot.id }));
      await check();
      account = await readCustody(snapshot.id);
      if (!account.nftApproved) throw new Error("The NFT approval could not be confirmed.");
    }
    onStep("Locking the NFT in raffle custody…");
    confirmed(await send({ kind: "escrow", id: snapshot.id }));
  }
  await check();
  account = await readCustody(snapshot.id);
  if (!account.snapshot.raffle.escrowed || !account.nftOwner || !sameAddress(account.nftOwner, service.manifest.address)) throw new Error("NFT custody could not be confirmed.");
  noteConfirmedBlock(service.manifest, account.snapshot.id, account.snapshot.block.number);
  return account.snapshot;
}
