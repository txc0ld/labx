import { browserPendingJournal, memoryPendingJournal, transactionIntent, type PendingJournal, type PendingIntent } from "./pending-journal";
import {
  decodeEventLog,
  encodeFunctionData,
  getAbiItem,
  BaseError,
  HttpRequestError,
  InternalRpcError,
  LimitExceededRpcError,
  SocketClosedError,
  TimeoutError,
  TransactionNotFoundError,
  WebSocketRequestError,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt
} from "viem";
import { EarlierSendError, NotSentError, SubmissionNotDispatchedError } from "./submission-errors";
import { checkNetworkFee } from "./network-fee";
import { raffleAbi } from "./abi";
import { createReader } from "./reader";
import { createSellerReader } from "./seller-reader";
import { ownerExecutionConfirmer } from "./owner-execution";
import { ownerExecutionDiscoverer } from "./owner-execution-discovery";
import { isWalletRequestRejected, notSentReason, preBroadcastEvidence } from "./wallet-errors";
import { actionBuilder } from "./actions";
import { hash, sameAddress } from "./validation";
import { chainName, feeCurrency } from "./networks";
import type { RaffleService, WalletSessionPort } from "./ports";
import type {
  DraftInput,
  BlockRef,
  CanonicalReceipt,
  OutcomeLineage,
  DeploymentManifest,
  OwnerExecutionIntent,
  PendingSettlement,
  PreparedAction,
  SubmittedAction,
  WalletSnapshot,
  WorkflowAction
} from "./types";
function connected(wallet: WalletSessionPort, chainId: number) {
  const session = wallet.getSnapshot();
  if (session.kind !== "connected" || session.chainId !== chainId)
    throw new Error(`Connect your wallet to ${chainName(chainId)} before continuing.`);
  return session;
}
function sameTransaction(a: { to: Address; data: Hex; value: bigint }, b: { to: Address; data: Hex; value: bigint }) {
  return sameAddress(a.to, b.to) && a.data.toLowerCase() === b.data.toLowerCase() && a.value === b.value;
}
/** Account code other than an EIP-7702 delegation marker: a contract wallet, which LABx sends nothing directly from. */
function contractCode(code: Hex | undefined) {
  return !!code && code !== "0x" && !/^0xef0100[0-9a-f]{40}$/i.test(code);
}
/** Whether a chain read failed because the RPC does not know the transaction hash. */
export function isTransactionNotFound(error: unknown): boolean {
  const missing = (cause: unknown) => cause instanceof TransactionNotFoundError;
  return missing(error) || (error instanceof BaseError && missing(error.walk(missing)));
}
/** Blocks after a record's starting block before a send with nothing at its nonce is treated as never sent. */
export const UNSENT_CLEAR_BLOCKS = 25n;
/** Waits between the nonce reads after a wallet failure that only a -32603 or -32000 code marks as pre-broadcast. */
export const CODE_ONLY_RECHECK_MS = [2_000, 2_000] as const;
/** Confirmations a canonical receipt needs: its own block and one more. A pending record's nonce is spent at the same depth. */
export const RECEIPT_CONFIRMATIONS = 2;
/**
 * findCreation reads RaffleCreated events forward from a send's starting block to the head in windows this size. Only a
 * search that reached the head may answer that no draft was made, because that answer lets Create send another.
 */
const CREATION_LOG_WINDOW = 2_000n;
/**
 * A log read answered by a node behind the one that answered the nonce reads finds nothing in the blocks it has not seen.
 * So findCreation answers that no draft was made only when a second search finds none either, once the head is this many
 * blocks past the first search's head and past the block the nonce reads showed the nonce used by. The head can be read
 * from a node behind the nonce reads too.
 */
const CREATION_RECHECK_BLOCKS = 2n;
const RAFFLE_CREATED = getAbiItem({ abi: raffleAbi, name: "RaffleCreated" });
export function createRaffleService(
  client: PublicClient,
  manifest: DeploymentManifest,
  journal: PendingJournal = typeof window === "undefined" ? memoryPendingJournal() : browserPendingJournal(manifest)
): RaffleService {
  const reader = createReader(client, manifest),
    build = actionBuilder(client, manifest, reader);
  const sellerReader = createSellerReader(client, manifest, reader);
  const reviews = new WeakMap<
    PreparedAction,
    {
      action: WorkflowAction;
      session: Extract<WalletSnapshot, { kind: "connected" }>;
      transaction: PreparedAction;
      used: boolean;
      expectedDraft: DraftInput | null;
    }
  >();
  const submitting = new Set<string>();
  const canonicalReceipts = new WeakMap<CanonicalReceipt, { account: Address; nonce: number }>();
  const outcomeLineages = new WeakMap<OutcomeLineage, { account: Address; journal: Readonly<PendingIntent> }>();
  const contractWallets = new Map<string, Promise<boolean>>();
  const unresolved = "This wallet has an unresolved transaction. Reconcile its hash before another action.";
  function draftData(draft: DraftInput) {
    return encodeFunctionData({
      abi: raffleAbi,
      functionName: "createRaffle",
      args: [draft.nft, draft.tokenId, draft.salesEnd, draft.reserveNonce, draft.reserveCommit, draft.title, draft.packs]
    });
  }
  async function assertDraft(action: WorkflowAction, draft: DraftInput | null, account: Address, block: BlockRef) {
    if (!draft) return;
    if (action.kind !== "approvePrize" && action.kind !== "escrow")
      throw new Error("A captured draft is only valid for creation custody steps.");
    const snapshot = await reader.readRaffle({ id: action.id, block });
    const r = snapshot.raffle;
    if (
      r.phase !== 0 ||
      !sameAddress(r.seller, account) ||
      draftData({
        nft: r.nft,
        tokenId: r.tokenId,
        reserveNonce: r.reserveNonce,
        reserveCommit: r.reserveCommit,
        salesEnd: r.salesEnd,
        title: r.title,
        packs: snapshot.packs
      }) !== draftData(draft)
    )
      throw new Error("The canonical draft changed. Review the NFT and draft again before creating.");
    const canonical = await client.getBlock({ blockNumber: block.number });
    if (canonical.hash !== block.hash) throw new Error("The draft block changed. Review again.");
  }
  async function prepare({ action, wallet, expectedDraft }: Parameters<RaffleService["prepare"]>[0]) {
    const session = connected(wallet, manifest.chainId);
    await wallet.assertCurrent(session);
    const copy = structuredClone(action),
      draft = expectedDraft ? structuredClone(expectedDraft) : null,
      result = await build(copy, session);
    await assertDraft(copy, draft, session.account, result.block);
    await wallet.assertCurrent(session);
    const prepared = { ...result, action: structuredClone(copy) };
    reviews.set(prepared, { action: copy, session, transaction: result, used: false, expectedDraft: draft });
    return prepared;
  }
  async function exportOwnerExecution({
    prepared,
    wallet
  }: Parameters<RaffleService["exportOwnerExecution"]>[0]): Promise<OwnerExecutionIntent> {
    const entry = reviews.get(prepared);
    if (!entry || entry.used || (entry.action.kind !== "approveRaffle" && entry.action.kind !== "revokeRaffleApproval"))
      throw new Error("Review an owner approval action first.");
    await wallet.assertCurrent(entry.session);
    const fresh = await build(entry.action, entry.session);
    if (!sameTransaction(fresh, entry.transaction)) throw new Error("Owner execution changed. Review again.");
    const review = await reader.readAdmission({ id: entry.action.id, block: fresh.block });
    await wallet.assertCurrent(entry.session);
    entry.used = true;
    return {
      action: structuredClone(entry.action),
      runtimeCodeHash: manifest.runtimeCodeHash,
      chainId: manifest.chainId,
      from: entry.session.account,
      to: manifest.address,
      value: 0n,
      data: fresh.data,
      reviewBlock: fresh.block,
      ownerGeneration: review.ownerGeneration,
      openingPolicyGeneration: review.openingPolicyGeneration,
      reviewRevision: review.snapshot.admission.record.reviewRevision
    };
  }
  async function requestOwnerExecution(input: Parameters<RaffleService["requestOwnerExecution"]>[0]) {
    let dispatched = false;
    try {
      return await requestOwnerExecutionInternal(input, () => {
        dispatched = true;
      });
    } catch (error) {
      if (!dispatched) throw new SubmissionNotDispatchedError(error);
      throw error;
    }
  }
  async function requestOwnerExecutionInternal(
    { prepared, wallet, beforeRequest, assertIntent }: Parameters<RaffleService["requestOwnerExecution"]>[0],
    onDispatch: () => void
  ) {
    const entry = reviews.get(prepared);
    if (!entry || entry.used || (entry.action.kind !== "approveRaffle" && entry.action.kind !== "revokeRaffleApproval"))
      throw new Error("Review an owner action first.");
    if (!wallet.requestExternalExecution) throw new Error("Reconnect the Safe through a supported wallet connection.");
    entry.used = true;
    assertIntent();
    await wallet.assertCurrent(entry.session);
    const fresh = await build(entry.action, entry.session);
    if (!sameTransaction(fresh, entry.transaction)) throw new Error("Owner execution changed. Review again.");
    const review = await reader.readAdmission({ id: entry.action.id, block: fresh.block });
    const intent: OwnerExecutionIntent = {
      action: structuredClone(entry.action),
      runtimeCodeHash: manifest.runtimeCodeHash,
      chainId: manifest.chainId,
      from: entry.session.account,
      to: manifest.address,
      value: 0n,
      data: fresh.data,
      reviewBlock: fresh.block,
      ownerGeneration: review.ownerGeneration,
      openingPolicyGeneration: review.openingPolicyGeneration,
      reviewRevision: review.snapshot.admission.record.reviewRevision
    };
    return wallet.requestExternalExecution(
      entry.session,
      { to: intent.to, data: intent.data, value: intent.value },
      async () => {
        assertIntent();
        await beforeRequest(structuredClone(intent));
        assertIntent();
      },
      () => {
        assertIntent();
        onDispatch();
      }
    );
  }
  function contractWallet({ account }: Parameters<RaffleService["contractWallet"]>[0]) {
    const key = account.toLowerCase(),
      known = contractWallets.get(key);
    if (known) return known;
    const answer = client.getCode({ address: account }).then(contractCode);
    contractWallets.set(key, answer);
    answer.catch(() => {
      if (contractWallets.get(key) === answer) contractWallets.delete(key);
    });
    return answer;
  }
  async function resolveCreatedDraft({ receipt, draft }: Parameters<RaffleService["resolveCreatedDraft"]>[0]) {
    if (
      !canonicalReceipts.has(receipt) ||
      receipt.status !== "success" ||
      !receipt.to ||
      !sameAddress(receipt.to, manifest.address) ||
      receipt.value !== 0n
    )
      throw new Error("Verify the exact canonical draft transaction first.");
    const data = encodeFunctionData({
      abi: raffleAbi,
      functionName: "createRaffle",
      args: [draft.nft, draft.tokenId, draft.salesEnd, draft.reserveNonce, draft.reserveCommit, draft.title, draft.packs]
    });
    if (receipt.data.toLowerCase() !== data.toLowerCase()) throw new Error("Created draft calldata differs from this intent.");
    const raw = await client.getTransactionReceipt({ hash: receipt.hash });
    if (
      raw.transactionHash.toLowerCase() !== receipt.hash.toLowerCase() ||
      raw.blockNumber !== receipt.blockNumber ||
      raw.status !== receipt.status
    )
      throw new Error("The creation receipt differs from the verified transaction.");
    const rechecked = await validateReceipt(raw, receipt.account);
    if (
      rechecked.to === null ||
      !sameTransaction({ ...rechecked, to: rechecked.to }, { to: manifest.address, data: receipt.data, value: receipt.value }) ||
      rechecked.nonce !== receipt.nonce
    )
      throw new Error("The creation transaction changed.");
    const matches = raw.logs
      .filter(log => sameAddress(log.address, manifest.address))
      .flatMap(log => {
        try {
          if (
            log.removed ||
            log.transactionHash?.toLowerCase() !== raw.transactionHash.toLowerCase() ||
            log.blockHash !== raw.blockHash ||
            log.blockNumber !== raw.blockNumber
          )
            throw new Error("Creation log is not canonical.");
          const event = decodeEventLog({ abi: raffleAbi, eventName: "RaffleCreated", data: log.data, topics: log.topics, strict: true });
          return [event.args];
        } catch {
          return [];
        }
      });
    if (matches.length !== 1) throw new Error("Expected one canonical creation event.");
    const event = matches[0];
    if (
      !sameAddress(event.seller, receipt.account) ||
      !sameAddress(event.nft, draft.nft) ||
      event.tokenId !== draft.tokenId ||
      event.reserveCommit !== draft.reserveCommit
    )
      throw new Error("Creation event differs from this intent.");
    const snapshot = await reader.readRaffle({ id: event.id });
    const raffle = snapshot.raffle;
    if (
      !sameAddress(raffle.seller, receipt.account) ||
      !sameAddress(raffle.nft, draft.nft) ||
      raffle.tokenId !== draft.tokenId ||
      raffle.reserveNonce !== draft.reserveNonce ||
      raffle.reserveCommit !== draft.reserveCommit ||
      raffle.title !== draft.title ||
      raffle.salesEnd !== draft.salesEnd ||
      snapshot.packs.length !== draft.packs.length ||
      snapshot.packs.some((pack, index) => {
        const expected = draft.packs[index];
        return (
          pack.name !== expected.name ||
          pack.priceUsdc !== expected.priceUsdc ||
          pack.bonusEntries !== expected.bonusEntries ||
          pack.maxSupply !== expected.maxSupply
        );
      })
    )
      throw new Error("Created raffle no longer matches the captured draft.");
    const [creationBlock, stateBlock] = await Promise.all([
      client.getBlock({ blockNumber: raw.blockNumber }),
      client.getBlock({ blockNumber: snapshot.block.number })
    ]);
    if (creationBlock.hash !== raw.blockHash || stateBlock.hash !== snapshot.block.hash)
      throw new Error("The creation or draft block changed during verification.");
    return snapshot;
  }
  async function submit(input: Parameters<RaffleService["submit"]>[0]) {
    let dispatched = false;
    try {
      return await submitDirect(input, () => {
        dispatched = true;
      });
    } catch (error) {
      if (!dispatched) throw new SubmissionNotDispatchedError(error);
      throw error;
    }
  }
  async function submitDirect(
    { prepared, wallet, assertIntent, beforeRequest, onNotDispatched }: Parameters<RaffleService["submit"]>[0],
    onDispatch: () => void
  ) {
    assertIntent?.();
    const entry = reviews.get(prepared);
    if (!entry || entry.used) throw new Error("This review is invalid or already submitted. Review again.");
    const account = entry.session.account,
      key = account.toLowerCase();
    await wallet.assertCurrent(entry.session);
    const accountCode = await client.getCode({ address: account });
    if (contractCode(accountCode)) {
      throw new Error(
        "Direct transactions from contract wallets are unsupported. Owner approval and revocation require the reviewed payload for external execution and its executed Ethereum transaction hash."
      );
    }
    if (entry.used) throw new Error("This review is invalid or already submitted. Review again.");
    if (submitting.has(key) || journal.read(account)) throw new Error(unresolved);
    submitting.add(key);
    entry.used = true;
    // Every tab sees this wallet request as open until its result is recorded, so no tab settles its record from the chain meanwhile.
    try {
      return await journal.holdRequest(account, async () => {
        // Written inside the wallet's beforeRequest callback, so the type stays explicit.
        let intent = null as PendingIntent | null;
        let walletRequested = false;
        let broadcastHash: Hex | null = null;
        try {
          await wallet.assertCurrent(entry.session);
          // Every read a build makes is pinned to its block, so while the prepared block is the latest, a second build returns
          // the prepared transaction. A new or replaced block is built again.
          const latest = await reader.checkedBlock();
          const fresh = latest.hash === entry.transaction.block.hash ? entry.transaction : await build(entry.action, entry.session);
          await assertDraft(entry.action, entry.expectedDraft, account, fresh.block);
          if (
            !sameTransaction(fresh, entry.transaction) ||
            fresh.amountUsdc !== entry.transaction.amountUsdc ||
            !sameAddress(fresh.recipient, entry.transaction.recipient)
          )
            throw new Error("Amounts or recipients changed. Review this action again.");
          const fees = await checkNetworkFee(client, manifest.chainId, {
            account,
            to: entry.transaction.to,
            data: entry.transaction.data,
            value: entry.transaction.value,
            blockNumber: fresh.block.number
          });
          const nonce = await client.getTransactionCount({ address: account, blockTag: "pending" });
          // A record cleared without proof that nothing was sent may have reached its nonce since: the page shows it before
          // another send. Once it is mined the marker goes, so the next click sends.
          const cleared = journal.readCleared(account);
          if (cleared && nonce > cleared.nonce) {
            if ((await client.getTransactionCount({ address: account, blockTag: "latest" })) > cleared.nonce)
              await journal.exclusive(account, async () => {
                const current = journal.readCleared(account);
                if (current?.nonce === cleared.nonce && current.startedBlock === cleared.startedBlock) journal.writeCleared(account, null);
              });
            throw new EarlierSendError();
          }
          await wallet.assertCurrent(entry.session);
          const txHash = await wallet.requestTransaction(
            entry.session,
            { ...entry.transaction, nonce, ...fees },
            async () => {
              await journal.exclusive(account, async () => {
                assertIntent?.();
                if (journal.read(account)) throw new Error(unresolved);
                intent = {
                  id: crypto.randomUUID(),
                  intentHash: transactionIntent(entry.transaction),
                  nonce,
                  startedBlock: fresh.block.number.toString(),
                  hash: null
                };
                journal.write(account, intent);
                beforeRequest?.({ id: intent.id, intentHash: intent.intentHash, nonce: intent.nonce, startedBlock: intent.startedBlock });
              });
            },
            () => {
              assertIntent?.();
              walletRequested = true;
              onDispatch();
            }
          );
          broadcastHash = txHash;
          if (!walletRequested) throw new Error("Wallet adapter did not establish transaction recovery protection.");
          await journal.exclusive(account, async () => {
            const current = journal.read(account);
            // Nothing clears a record while its request is open, but if something did, the returned hash protects the send again.
            if (!current && intent) {
              journal.write(account, { ...intent, hash: txHash });
              return;
            }
            if (!current || current.id !== intent?.id) throw new Error("Pending transaction record changed. Reconcile wallet activity.");
            journal.write(account, { ...current, hash: txHash });
          });
          return {
            hash: txHash,
            account,
            chainId: manifest.chainId,
            to: entry.transaction.to,
            data: entry.transaction.data,
            value: entry.transaction.value
          };
        } catch (error) {
          let refused = broadcastHash === null && isWalletRequestRejected(error);
          if (!walletRequested || refused)
            await journal.exclusive(account, async () => {
              const current = journal.read(account);
              if (current && current.id === intent?.id) {
                if (current.hash !== null || broadcastHash !== null) refused = false;
                else {
                  onNotDispatched?.({
                    id: current.id,
                    intentHash: current.intentHash,
                    nonce: current.nonce,
                    startedBlock: current.startedBlock
                  });
                  journal.remove(account);
                }
              }
            });
          // The wallet's own fee or gas check failed before it broadcast. With nothing at this nonce, the send is retired here.
          let notSent = false;
          const evidence = walletRequested && !refused && broadcastHash === null ? preBroadcastEvidence(error) : null;
          if (evidence) {
            const quiet = async (record: PendingIntent) => {
              const state = await nonceState(account, record);
              return state === "unsent" || state === "expired";
            };
            await (async () => {
              const sent = intent;
              if (!sent) return;
              // A bare code is weaker evidence: LABx's RPC reads again over a few seconds, so a send the wallet's own RPC took can arrive.
              if (evidence === "code")
                for (const wait of CODE_ONLY_RECHECK_MS) {
                  if (!(await quiet(sent))) return;
                  await new Promise(resolve => setTimeout(resolve, wait));
                }
              await journal.exclusive(account, async () => {
                const current = journal.read(account);
                if (!current || current.id !== sent.id || current.hash !== null) return;
                if (!(await quiet(current))) return;
                const latest = journal.read(account);
                if (!latest || latest.id !== current.id || latest.hash !== null) return;
                // A bare code does not prove the wallet sent nothing, so the next send first checks this nonce, and the caller keeps
                // its own checkpoint of this send for the chain to settle.
                if (evidence === "code") journal.writeCleared(account, { nonce: current.nonce, startedBlock: current.startedBlock });
                else
                  onNotDispatched?.({
                    id: current.id,
                    intentHash: current.intentHash,
                    nonce: current.nonce,
                    startedBlock: current.startedBlock
                  });
                journal.remove(account);
                notSent = true;
              });
            })().catch(() => {
              /* An unreadable nonce keeps the record; the page settles it from the chain. */
            });
          }
          if (notSent) throw new NotSentError(notSentReason(error, feeCurrency(manifest.chainId)));
          if (walletRequested && !refused)
            throw new Error("The wallet response is uncertain. Check its activity and reconcile the transaction hash before retrying.");
          throw error;
        }
      });
    } finally {
      submitting.delete(key);
    }
  }

  /**
   * What the account's latest nonce L and pending nonce P say about a send at the record's nonce N. "unsent": L == N and
   * P == N, so every earlier nonce is mined and nothing is pending at N; "expired" once 25 blocks have also passed since the
   * record started. "spent": N and every later mined nonce have the receipt's confirmation depth, and nothing is pending.
   * Anything else is "waiting": something is pending, a mined nonce is not yet that deep, or a gap below N (L < N or P < N)
   * can hold the send in the node's queue until the gap fills. For "spent", `onSpent` receives the block that depth was
   * read at: whatever used N was mined at or before it.
   */
  async function nonceState(account: Address, entry: Readonly<PendingIntent>, onSpent?: (block: bigint) => void) {
    const [latest, pendingNonce, block] = await Promise.all([
      client.getTransactionCount({ address: account, blockTag: "latest" }),
      client.getTransactionCount({ address: account, blockTag: "pending" }),
      client.getBlockNumber({ cacheTime: 0 })
    ]);
    if (pendingNonce < latest) throw new Error("The network returned inconsistent nonces. Check again.");
    if (latest === entry.nonce && pendingNonce === entry.nonce)
      return block >= BigInt(entry.startedBlock) + UNSENT_CLEAR_BLOCKS ? "expired" : "unsent";
    if (latest <= entry.nonce || pendingNonce > latest) return "waiting";
    const pinned = block - BigInt(RECEIPT_CONFIRMATIONS - 1);
    const deep = await client.getTransactionCount({ address: account, blockNumber: pinned });
    if (deep !== latest) return "waiting";
    onSpent?.(pinned);
    return "spent";
  }
  /** Whether the chain knows the transaction, mined or pending. Read failures other than "not found" are thrown. */
  async function knownTransaction(txHash: Hex) {
    try {
      await client.getTransaction({ hash: txHash });
      return true;
    } catch (error) {
      if (isTransactionNotFound(error)) return false;
      throw error;
    }
  }
  async function settlePending({
    wallet,
    expected,
    continueUnsent = false,
    beforeJournalClear
  }: Parameters<RaffleService["settlePending"]>[0]): Promise<PendingSettlement> {
    const session = connected(wallet, manifest.chainId);
    await wallet.assertCurrent(session);
    const account = session.account;
    const inspected = (current: PendingIntent | null): current is PendingIntent =>
      current !== null &&
      current.id === expected.id &&
      current.nonce === expected.nonce &&
      (current.hash === null
        ? expected.hash === null
        : expected.hash !== null && current.hash.toLowerCase() === expected.hash.toLowerCase());
    if (!inspected(journal.read(account))) return { kind: "changed" };
    // This tab's own wallet request is still open: its result decides, not the chain.
    if (submitting.has(account.toLowerCase())) return { kind: "waiting" };
    return journal.exclusive(account, async (): Promise<PendingSettlement> => {
      const current = journal.read(account);
      if (!inspected(current)) return { kind: "changed" };
      // So does a wallet request still open in this or any other tab.
      if (submitting.has(account.toLowerCase()) || (await journal.requestOpen(account))) return { kind: "waiting" };
      // A saved hash the chain still knows is settled by its own receipt check. One it no longer knows was replaced or dropped.
      if (current.hash !== null && (await knownTransaction(current.hash))) return { kind: "waiting" };
      const state = await nonceState(account, current);
      // A saved hash was broadcast once, and its wallet may broadcast it again, so only 25 blocks with nothing at its nonce clear it.
      if (state === "waiting" || (state === "unsent" && (!continueUnsent || current.hash !== null))) return { kind: state };
      if (!inspected(journal.read(account))) return { kind: "changed" };
      beforeJournalClear?.({ account, pending: { id: current.id, hash: current.hash, nonce: current.nonce } });
      // Nothing at its nonce yet does not prove the wallet will never send it, so the next send first checks this nonce.
      if (state !== "spent") journal.writeCleared(account, { nonce: current.nonce, startedBlock: current.startedBlock });
      journal.remove(account);
      return { kind: state === "spent" ? "spent" : "dropped" };
    });
  }
  async function settleCheckpoint({ wallet, checkpoint, hash: txHash = null }: Parameters<RaffleService["settleCheckpoint"]>[0]) {
    const session = connected(wallet, manifest.chainId);
    await wallet.assertCurrent(session);
    const account = session.account;
    return journal.exclusive(account, async (): ReturnType<RaffleService["settleCheckpoint"]> => {
      if (journal.read(account)) return { kind: "waiting" };
      if (txHash !== null && (await knownTransaction(txHash))) return { kind: "known" };
      if (submitting.has(account.toLowerCase()) || (await journal.requestOpen(account))) return { kind: "waiting" };
      let spentBy = 0n;
      const state = await nonceState(account, { ...checkpoint, hash: null }, block => {
        spentBy = block;
      });
      if (state !== "spent") return { kind: state === "expired" ? "unsent" : state };
      if (journal.readCleared(account)?.nonce === checkpoint.nonce) journal.writeCleared(account, null);
      return { kind: "spent", block: spentBy };
    });
  }
  async function findCreation({ account, checkpoint, spentAt }: Parameters<RaffleService["findCreation"]>[0]) {
    const start = BigInt(checkpoint.startedBlock);
    async function search(head: bigint) {
      for (let fromBlock = start; fromBlock <= head; fromBlock += CREATION_LOG_WINDOW) {
        const toBlock = fromBlock + CREATION_LOG_WINDOW - 1n < head ? fromBlock + CREATION_LOG_WINDOW - 1n : head;
        const logs = await client.getLogs({
          address: manifest.address,
          event: RAFFLE_CREATED,
          args: { seller: account },
          fromBlock,
          toBlock,
          strict: true
        });
        for (const log of logs) {
          if (log.removed) continue;
          const sent = await client.getTransaction({ hash: log.transactionHash });
          // The exact call identifies the draft, not the nonce: a wallet may send the request at a nonce of its own.
          if (
            sameAddress(sent.from, account) &&
            sent.to !== null &&
            transactionIntent({ to: sent.to, data: sent.input, value: sent.value }) === checkpoint.intentHash
          )
            return sent.hash;
        }
      }
      return null;
    }
    const first = await client.getBlockNumber({ cacheTime: 0 });
    const found = await search(first);
    if (found) return found;
    let head = first;
    const deadline = Date.now() + 60_000;
    while (head < (first > spentAt ? first : spentAt) + CREATION_RECHECK_BLOCKS) {
      if (Date.now() >= deadline) throw new Error("Creation stopped. The network hasn't caught up yet. Click Create again in a moment.");
      await new Promise(resolve => setTimeout(resolve, 2_000));
      head = await client.getBlockNumber({ cacheTime: 0 });
    }
    return search(head);
  }

  async function hashReplaced({ wallet, checkpoint, hash: txHash }: Parameters<RaffleService["hashReplaced"]>[0]) {
    const session = connected(wallet, manifest.chainId);
    await wallet.assertCurrent(session);
    if ((await knownTransaction(txHash)) || (await nonceState(session.account, { ...checkpoint, hash: null })) !== "spent") return false;
    return !(await knownTransaction(txHash));
  }

  async function validateReceipt(receipt: TransactionReceipt, account: Address): Promise<CanonicalReceipt> {
    const [actual, block, latest] = await Promise.all([
      client.getTransaction({ hash: receipt.transactionHash }),
      client.getBlock({ blockNumber: receipt.blockNumber }),
      client.getBlockNumber({ cacheTime: 0 })
    ]);
    if (
      actual.hash.toLowerCase() !== receipt.transactionHash.toLowerCase() ||
      actual.blockNumber !== receipt.blockNumber ||
      actual.blockHash !== receipt.blockHash ||
      block.hash !== receipt.blockHash
    )
      throw new Error("The transaction block changed. Refresh its confirmation.");
    if (latest < receipt.blockNumber + BigInt(RECEIPT_CONFIRMATIONS - 1))
      throw new Error("The receipt does not yet have two canonical confirmations.");
    if (!sameAddress(actual.from, account) || !sameAddress(receipt.from, account))
      throw new Error("Transaction sender does not match this wallet.");
    const result: CanonicalReceipt = {
      hash: receipt.transactionHash,
      account: actual.from,
      chainId: manifest.chainId,
      to: actual.to,
      data: actual.input,
      value: actual.value,
      nonce: actual.nonce,
      blockNumber: receipt.blockNumber,
      status: receipt.status
    };
    canonicalReceipts.set(result, { account: actual.from, nonce: actual.nonce });
    return Object.freeze(result);
  }
  async function canonicalReceipt(txHash: Hex, account: Address, timeoutMs: number, onReplaced?: () => void): Promise<CanonicalReceipt> {
    return validateReceipt(
      await client.waitForTransactionReceipt({
        hash: txHash,
        confirmations: RECEIPT_CONFIRMATIONS,
        timeout: Math.max(1, Math.min(timeoutMs, 120_000)),
        onReplaced
      }),
      account
    );
  }
  function timedOut(error: unknown) {
    return error instanceof Error && /Timeout|timed out/i.test(error.name + error.message);
  }
  async function inspectOutcome({
    hash: txHash,
    account,
    timeoutMs = 0
  }: Parameters<RaffleService["inspectOutcome"]>[0]): ReturnType<RaffleService["inspectOutcome"]> {
    hash(txHash);
    try {
      await reader.checkedBlock();
      const requested = await client.getTransaction({ hash: txHash });
      if (requested.hash.toLowerCase() !== txHash.toLowerCase() || !sameAddress(requested.from, account))
        throw new Error("Transaction sender or hash does not match this wallet request.");
      const observed = {
        hash: requested.hash,
        account: requested.from,
        chainId: manifest.chainId,
        to: requested.to,
        data: requested.input,
        value: requested.value,
        nonce: requested.nonce
      };
      let receipt: CanonicalReceipt;
      if (requested.blockNumber === null) {
        if (!timeoutMs) return { kind: "pending", hash: txHash, reason: "unmined", transaction: observed };
        receipt = await canonicalReceipt(txHash, account, timeoutMs);
      } else {
        const mined = await client.getTransactionReceipt({ hash: txHash });
        if (
          mined.transactionHash.toLowerCase() !== txHash.toLowerCase() ||
          mined.blockNumber !== requested.blockNumber ||
          mined.blockHash !== requested.blockHash
        )
          throw new Error("The receipt does not match the requested transaction's canonical block.");
        if ((await client.getBlockNumber({ cacheTime: 0 })) < mined.blockNumber + BigInt(RECEIPT_CONFIRMATIONS - 1))
          return { kind: "pending", hash: txHash, reason: "confirmations", transaction: observed };
        receipt = await validateReceipt(mined, account);
      }
      if (receipt.nonce !== requested.nonce) throw new Error("The canonical receipt does not match the requested transaction nonce.");
      return receipt.status === "success"
        ? {
            kind: "confirmed",
            hash: receipt.hash,
            blockNumber: receipt.blockNumber,
            replacedHash: receipt.hash.toLowerCase() === txHash.toLowerCase() ? null : txHash,
            receipt
          }
        : { kind: "reverted", hash: receipt.hash, reason: "The transaction reverted. No successful action was recorded.", receipt };
    } catch (error) {
      return {
        kind: "unknown",
        hash: txHash,
        reason: error instanceof Error ? error.message : "The transaction could not be verified. Check again when the RPC is available."
      };
    }
  }
  function retryableObservation(error: unknown) {
    const transient = (cause: unknown) =>
      cause instanceof TransactionNotFoundError ||
      cause instanceof TimeoutError ||
      cause instanceof SocketClosedError ||
      cause instanceof WebSocketRequestError ||
      cause instanceof InternalRpcError ||
      cause instanceof LimitExceededRpcError ||
      (cause instanceof HttpRequestError &&
        (cause.status === undefined || cause.status === 408 || cause.status === 429 || cause.status >= 500));
    return transient(error) || (error instanceof BaseError && transient(error.walk(transient)));
  }
  async function observeBroadcast(txHash: Hex, deadline: number) {
    while (Date.now() < deadline) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          client.getTransaction({ hash: txHash }),
          new Promise<null>(resolve => {
            timer = setTimeout(() => resolve(null), Math.max(1, deadline - Date.now()));
          })
        ]);
      } catch (error) {
        if (!retryableObservation(error)) throw error;
      } finally {
        if (timer) clearTimeout(timer);
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));
    }
    return null;
  }
  async function confirm({
    transaction,
    timeoutMs = 60_000,
    beforeJournalWatch,
    beforeJournalClear
  }: Parameters<RaffleService["confirm"]>[0]): ReturnType<RaffleService["confirm"]> {
    await reader.checkedBlock();
    hash(transaction.hash);
    if (transaction.chainId !== manifest.chainId) throw new Error("Transaction network does not match this deployment.");
    const deadline = Date.now() + Math.max(0, Math.min(timeoutMs, 120_000));
    let replacementSeen = false;
    try {
      if (beforeJournalWatch) {
        const actual = await observeBroadcast(transaction.hash, deadline);
        if (!actual) return { kind: "pending", hash: transaction.hash };
        if (actual.hash.toLowerCase() !== transaction.hash.toLowerCase() || !sameAddress(actual.from, transaction.account))
          throw new Error("Transaction sender or hash does not match this wallet request.");
        await journal.exclusive(transaction.account, async () => {
          let current = journal.read(transaction.account);
          if (!current) return;
          // The wallet sent the hash it returned at a nonce of its own: the record follows it, so it settles when that hash mines.
          if (current.hash?.toLowerCase() === actual.hash.toLowerCase() && actual.nonce !== current.nonce) {
            current = { ...current, nonce: actual.nonce };
            journal.write(transaction.account, current);
          }
          if (
            actual.nonce !== current.nonce ||
            (actual.blockNumber !== null && actual.blockNumber < BigInt(current.startedBlock)) ||
            (current.hash !== null && current.hash.toLowerCase() !== actual.hash.toLowerCase())
          )
            throw new Error("This transaction does not match the current unresolved wallet action.");
          beforeJournalWatch({
            transaction: {
              hash: actual.hash,
              account: actual.from,
              chainId: manifest.chainId,
              to: actual.to,
              data: actual.input,
              value: actual.value,
              nonce: actual.nonce
            },
            pending: { id: current.id, hash: current.hash, nonce: current.nonce }
          });
        });
      }
      if (Date.now() >= deadline) return { kind: "pending", hash: transaction.hash };
      const receipt = await canonicalReceipt(transaction.hash, transaction.account, deadline - Date.now(), () => {
        replacementSeen = true;
      });
      let expectedIntent = transaction.to ? transactionIntent({ ...transaction, to: transaction.to }) : null;
      await journal.exclusive(transaction.account, async () => {
        const current = journal.read(transaction.account);
        if (current) {
          // A hash the wallet returned for this record settles it at whatever nonce the wallet chose.
          const returned = current.hash !== null && (current.hash === transaction.hash || current.hash === receipt.hash);
          if (
            (receipt.nonce !== current.nonce && !returned) ||
            receipt.blockNumber < BigInt(current.startedBlock) ||
            (current.hash !== null && !returned)
          )
            throw new Error("This transaction does not reconcile the unresolved wallet action.");
          expectedIntent = current.intentHash;
        }
        beforeJournalClear?.({ receipt, pending: current ? { id: current.id, hash: current.hash, nonce: current.nonce } : null });
        if (current) journal.remove(transaction.account);
        // This receipt is what landed at that nonce, so an earlier cleared record there needs no further check.
        if (journal.readCleared(transaction.account)?.nonce === receipt.nonce) journal.writeCleared(transaction.account, null);
      });
      if (!receipt.to || transactionIntent({ ...receipt, to: receipt.to }) !== expectedIntent)
        return { kind: "replaced", hash: receipt.hash, reason: "The wallet replaced this transaction with a different action.", receipt };
      if (receipt.status !== "success")
        return { kind: "reverted", hash: receipt.hash, reason: "The transaction reverted. No successful action was recorded.", receipt };
      return {
        kind: "confirmed",
        hash: receipt.hash,
        blockNumber: receipt.blockNumber,
        replacedHash: replacementSeen ? transaction.hash : null,
        receipt
      };
    } catch (error) {
      if (timedOut(error)) return { kind: "pending", hash: transaction.hash };
      throw error;
    }
  }
  async function resume({ hash: txHash, wallet, expectedJournal, beforeJournalUpdate }: Parameters<RaffleService["resume"]>[0]) {
    hash(txHash);
    const session = connected(wallet, manifest.chainId);
    const existing = journal.read(session.account),
      expected = expectedJournal ?? existing;
    const matches = (current: ReturnType<PendingJournal["read"]>) =>
      current !== null &&
      expected != null &&
      current.id === expected.id &&
      current.hash === expected.hash &&
      current.nonce === expected.nonce;
    if (!matches(existing)) return null;
    await wallet.assertCurrent(session);
    await reader.checkedBlock();
    const tx = await client.getTransaction({ hash: txHash });
    if (tx.hash.toLowerCase() !== txHash.toLowerCase() || !sameAddress(tx.from, session.account))
      throw new Error("This transaction is not from the connected wallet.");
    await wallet.assertCurrent(session);
    const result: SubmittedAction = {
      hash: tx.hash,
      account: session.account,
      chainId: manifest.chainId,
      to: tx.to,
      data: tx.input,
      value: tx.value
    };
    return journal.exclusive(session.account, async () => {
      await wallet.assertCurrent(session);
      const current = journal.read(session.account);
      if (!current || !matches(current)) return null;
      // Only the hash the wallet returned for this record may sit at another nonce: the wallet chose its own, and the record follows it.
      const returned = current.hash?.toLowerCase() === tx.hash.toLowerCase();
      if ((tx.nonce !== current.nonce && !returned) || (tx.blockNumber !== null && tx.blockNumber < BigInt(current.startedBlock)))
        throw new Error("This hash is unrelated to the unresolved wallet action.");
      beforeJournalUpdate?.({
        transaction: result,
        nonce: tx.nonce,
        pending: { id: current.id, hash: current.hash, nonce: current.nonce }
      });
      journal.write(session.account, { ...current, nonce: tx.nonce, hash: tx.hash });
      return result;
    });
  }
  function captureOutcomeLineage({ account, hash: txHash }: Parameters<RaffleService["captureOutcomeLineage"]>[0]) {
    hash(txHash);
    const current = journal.read(account);
    if (!current?.hash || current.hash.toLowerCase() !== txHash.toLowerCase()) return null;
    const token = Object.freeze({ hash: txHash });
    outcomeLineages.set(token, { account, journal: Object.freeze({ ...current }) });
    return token;
  }
  async function retainOutcome({ receipt, lineage, retain }: Parameters<RaffleService["retainOutcome"]>[0]) {
    const canonical = canonicalReceipts.get(receipt);
    if (!canonical) throw new Error("Verify the canonical receipt before retaining it.");
    await journal.exclusive(canonical.account, async () => {
      const captured = lineage ? outcomeLineages.get(lineage) : undefined;
      const priorHash =
        captured &&
        sameAddress(captured.account, canonical.account) &&
        captured.journal.nonce === canonical.nonce &&
        receipt.blockNumber >= BigInt(captured.journal.startedBlock)
          ? captured.journal.hash
          : null;
      retain({ priorHash });
    });
  }
  async function acknowledgeOutcome({ receipt, acknowledge }: Parameters<RaffleService["acknowledgeOutcome"]>[0]) {
    const canonical = canonicalReceipts.get(receipt);
    if (!canonical) throw new Error("Verify the canonical receipt before acknowledging it.");
    await journal.exclusive(canonical.account, async () => {
      const current = journal.read(canonical.account);
      if (current && current.nonce <= canonical.nonce)
        throw new Error("Reconcile pending wallet activity before acknowledging this receipt.");
      acknowledge();
    });
  }
  async function pending({ wallet, expectedIntent }: Parameters<RaffleService["pending"]>[0]) {
    const session = connected(wallet, manifest.chainId);
    await wallet.assertCurrent(session);
    const current = journal.read(session.account);
    if (current && expectedIntent && current.intentHash !== expectedIntent)
      throw new Error("Recover the unrelated wallet transaction before continuing this creation.");
    return current
      ? {
          id: current.id,
          hash: current.hash,
          nonce: current.nonce,
          ...(expectedIntent
            ? { checkpoint: { id: current.id, intentHash: current.intentHash, nonce: current.nonce, startedBlock: current.startedBlock } }
            : {})
        }
      : null;
  }
  return {
    manifest,
    pending,
    captureOutcomeLineage,
    retainOutcome,
    acknowledgeOutcome,
    ...reader,
    ...sellerReader,
    inspectOutcome,
    prepare,
    exportOwnerExecution,
    requestOwnerExecution,
    resolveCreatedDraft,
    discoverOwnerExecutions: ownerExecutionDiscoverer(client, manifest, reader),
    confirmOwnerExecution: ownerExecutionConfirmer(client, manifest, reader),
    submit,
    confirm,
    resume,
    settlePending,
    settleCheckpoint,
    findCreation,
    hashReplaced,
    contractWallet
  };
}
