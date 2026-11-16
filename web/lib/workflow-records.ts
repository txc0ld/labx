import { isHex, keccak256, toBytes, type Address, type Hex } from "viem";
import { createReserve, readReserveRecord, publishedReserve, UnknownCommitment, type PublicReserve, type ReserveRecord } from "./reserve";
import { address, hash, sameAddress } from "./chain/validation";
import { verifyWorkflowAuthorization } from "./chain/server";
import type { CommitmentInput, PreparationRecoveryInput, WorkflowContext } from "./chain/api-types";
import type { Store } from "./points";
import { WorkflowMissing, WorkflowRefusal } from "./workflow-failure";
export type SignedWorkflowInput<T> = { address: Address; input: T; deadline: string; signature: Hex };
export type WorkflowVerifier = (args: { address: Address; message: string; signature: Hex }) => Promise<boolean>;
export function parseEnvelope(body: unknown): SignedWorkflowInput<unknown> {
  if (
    !body ||
    typeof body !== "object" ||
    !("address" in body) ||
    !("input" in body) ||
    !("deadline" in body) ||
    typeof body.deadline !== "string" ||
    !("signature" in body) ||
    typeof body.signature !== "string" ||
    !isHex(body.signature, { strict: true }) ||
    body.signature.length > 16_386
  )
    throw new Error("A signed wallet request is required.");
  return { address: address(body.address), input: body.input, deadline: body.deadline, signature: body.signature };
}
export function parseCommitmentInput(input: unknown): CommitmentInput {
  if (
    !input ||
    typeof input !== "object" ||
    !("nft" in input) ||
    !("tokenId" in input) ||
    typeof input.tokenId !== "string" ||
    !/^\d{1,78}$/.test(input.tokenId) ||
    BigInt(input.tokenId) >= 2n ** 256n ||
    !("publicSummary" in input) ||
    typeof input.publicSummary !== "string" ||
    !input.publicSummary.trim() ||
    input.publicSummary.length > 2_000 ||
    !("privateCommitment" in input) ||
    typeof input.privateCommitment !== "string" ||
    !input.privateCommitment.trim() ||
    input.privateCommitment.length > 8_000
  )
    throw new Error("Commitment details are invalid or too long.");
  return {
    nft: address(input.nft),
    tokenId: BigInt(input.tokenId).toString(),
    publicSummary: input.publicSummary.trim(),
    privateCommitment: input.privateCommitment.trim()
  };
}
/** `check` runs only after the signature is verified, so an unsigned request cannot make the server read a contract it names. */
export async function saveAuthenticatedCommitment(
  store: Store,
  request: SignedWorkflowInput<CommitmentInput>,
  context: WorkflowContext,
  verify: WorkflowVerifier,
  check?: (input: CommitmentInput) => Promise<void>
): Promise<PublicReserve> {
  const input = parseCommitmentInput(request.input);
  await verifyWorkflowAuthorization({
    operation: "commitment",
    context,
    account: request.address,
    input,
    deadline: request.deadline,
    signature: request.signature,
    verify
  });
  await check?.(input);
  // Deadline-independent identity makes retries recover the same durable commitment.
  const identity = keccak256(
    toBytes(JSON.stringify([context.chainId, context.contract.toLowerCase(), request.address.toLowerCase(), input]))
  );
  const record = await createReserve(store, {
    ...input,
    seller: request.address,
    chainId: BigInt(context.chainId),
    labx: context.contract,
    requestIdentity: identity
  });
  if (
    !sameAddress(record.seller, request.address) ||
    !sameAddress(record.labx, context.contract) ||
    record.chainId !== String(context.chainId)
  )
    throw new WorkflowRefusal("Commitment identity does not match.");
  return record;
}
export async function recoverAuthenticatedCommitment(
  store: Store,
  request: SignedWorkflowInput<{ commit: Hex }>,
  context: WorkflowContext,
  verify: WorkflowVerifier
): Promise<ReserveRecord> {
  await verifyWorkflowAuthorization({
    operation: "commitment recovery",
    context,
    account: request.address,
    input: request.input,
    deadline: request.deadline,
    signature: request.signature,
    verify
  });
  // createReserve saves the setup before the browser learns its commitment, so a setup missing now was never saved here.
  const record = await readReserveRecord(store, request.input.commit).catch((error: unknown) => {
    throw error instanceof UnknownCommitment ? new WorkflowMissing("No draw setup was saved for this commitment.") : error;
  });
  if (
    !sameAddress(record.seller, request.address) ||
    !sameAddress(record.labx, context.contract) ||
    record.chainId !== String(context.chainId)
  )
    throw new WorkflowRefusal("This commitment does not belong to this wallet and deployment.");
  return record;
}

export function parsePreparationRecovery(input: unknown): PreparationRecoveryInput {
  if (
    !input ||
    typeof input !== "object" ||
    !("requestIdentity" in input) ||
    !("nft" in input) ||
    !("tokenId" in input) ||
    typeof input.tokenId !== "string" ||
    !/^\d{1,78}$/.test(input.tokenId) ||
    BigInt(input.tokenId) >= 2n ** 256n
  )
    throw new Error("Invalid preparation recovery.");
  return { requestIdentity: hash(input.requestIdentity), nft: address(input.nft), tokenId: BigInt(input.tokenId).toString() };
}
export async function recoverAuthenticatedPreparation(
  store: Store,
  request: SignedWorkflowInput<PreparationRecoveryInput>,
  context: WorkflowContext,
  verify: WorkflowVerifier
): Promise<PublicReserve> {
  const input = parsePreparationRecovery(request.input);
  await verifyWorkflowAuthorization({
    operation: "preparation recovery",
    context,
    account: request.address,
    input,
    deadline: request.deadline,
    signature: request.signature,
    verify
  });
  const commit = await store.get(`reserve-request:v3:${input.requestIdentity}`);
  // The setup's request never reached the store, so nothing was saved under this identity and Create can start over.
  if (!commit) throw new WorkflowMissing("No raffle setup was saved for this request.");
  const record = await readReserveRecord(store, hash(commit));
  if (
    !sameAddress(record.seller, request.address) ||
    !sameAddress(record.labx, context.contract) ||
    record.chainId !== String(context.chainId) ||
    !sameAddress(record.nft, input.nft) ||
    record.tokenId !== input.tokenId
  )
    throw new WorkflowRefusal("Preparation does not belong to this wallet, deployment and NFT.");
  return publishedReserve(record);
}
