import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  createPublicClient,
  createWalletClient,
  ExecutionRevertedError,
  fallback,
  http,
  isHex,
  keccak256,
  parseAbi,
  size,
  type Address,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Deployment } from "@/lib/raffle/contract";
import { isLocal, network, publicNode } from "@/lib/raffle/deployments";
import { Refusal } from "./http";

/** The raffle contract this site serves. */
export function deployment(): Deployment {
  if (!network.deployment) throw new Refusal("LABx isn't open yet.", 503);
  return network.deployment;
}

/** LABx's own node first, and the network's public one when that fails. */
function transport() {
  // A local chain is only where LABX_RPC_URL says, and nothing else on this machine may answer for it.
  const own = process.env.LABX_RPC_URL || publicNode;
  const urls = isLocal ? [own] : [...new Set([own, publicNode])];
  return fallback(
    urls.map(url => http(url, { batch: true, timeout: 4_000, retryCount: 0 })),
    { retryCount: 1 }
  );
}

let reader: PublicClient | undefined;

/** Reads made together go out as one call, up to about 200, so that they all describe the same block. */
export function chain(): PublicClient {
  const batch = { multicall: { batchSize: 8_192 } };
  return (reader ??= createPublicClient({ chain: network.chain, transport: transport(), batch }));
}

/**
 * For one group of reads that must all describe the same block, however many they are. They go out as one call of their own.
 * Nodes can be a block or two apart, so anything a visitor is told about their money is worked out from one of these.
 */
export function oneBlock(): PublicClient {
  return createPublicClient({ chain: network.chain, transport: transport(), batch: { multicall: { batchSize: 1_000_000 } } });
}

let single: PublicClient | undefined;

/**
 * Whatever is asked with this goes out as a call of its own. For contracts that somebody else wrote: within one call, a
 * contract that uses up all the gas would spoil the answers of the others, and a call that fails as a whole would look like a
 * refusal of each question. And for trying a purchase, which must not see the ones that others are trying.
 */
export function alone(): PublicClient {
  return (single ??= createPublicClient({ chain: network.chain, transport: transport() }));
}

/** Asks for the time of a block, in Unix seconds. */
export const blockTime = {
  address: network.chain.contracts!.multicall3!.address as Address,
  abi: parseAbi(["function getCurrentBlockTimestamp() view returns (uint256)"]),
  functionName: "getCurrentBlockTimestamp"
} as const;

/** The chain's own time in Unix seconds, of the same block as the reads made with it. */
export const chainTime = async (client = chain()): Promise<number> => Number(await client.readContract(blockTime));

function key(name: "LABX_KEEPER_PRIVATE_KEY" | "LABX_VERIFIER_PRIVATE_KEY"): PrivateKeyAccount {
  const value = process.env[name]?.trim();
  if (!isHex(value) || size(value) !== 32) throw new Error(`${name} is missing or is not a private key.`);
  return privateKeyToAccount(value);
}

/** The wallet that pays for draws, payouts, refunds and purchases. It holds a little ETH and has no rights. */
export const keeper = () => key("LABX_KEEPER_PRIVATE_KEY");

/** The key that vouches for listings. It holds nothing and can do nothing else. */
export const verifier = () => key("LABX_VERIFIER_PRIVATE_KEY");

/** What LABx's wallet is willing to pay for gas: enough for the price to double before the transaction is included. */
export async function gasPrice(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
  const { maxFeePerGas, maxPriorityFeePerGas } = await chain().estimateFeesPerGas();
  return { maxFeePerGas: maxFeePerGas * 2n, maxPriorityFeePerGas };
}

/** The contract's own refusal, or null when the node or the connection failed. Not for questions that `chain()` has bundled. */
export function refusal(error: unknown): { name?: string; reason?: string } | null {
  if (!(error instanceof BaseError)) return null;
  const found = error.walk(
    cause =>
      cause instanceof ContractFunctionRevertedError ||
      cause instanceof ExecutionRevertedError ||
      cause instanceof ContractFunctionZeroDataError
  );
  if (!(found instanceof ContractFunctionRevertedError)) return found ? { reason: (found as BaseError).details } : null;
  // The library also puts a node's "internal error" in this class. Only a call that ran and failed counts as a refusal.
  if (!found.data && !found.signature && !/revert/i.test(found.reason ?? "")) return null;
  return { name: found.data?.errorName, reason: found.reason };
}

/** What LABx's wallet keeps for draws, payouts and refunds. It pays for a purchase only when this much stays. */
export const RESERVE = 2n * 10n ** 16n;

/**
 * Whether LABx's wallet can spend `most` on something its owner could also send themselves. What is still on its way counts
 * as spent, at the same price each.
 */
async function canSpare(address: Address, nonce: number, most: bigint): Promise<boolean> {
  const [balance, done] = await Promise.all([chain().getBalance({ address }), chain().getTransactionCount({ address })]);
  return balance - BigInt(nonce - done + 1) * most >= RESERVE;
}

type Call = {
  data: Hex;
  value?: bigint;
  /** For what others can also send: LABx pays for at most this much gas, and only when it can spare the money. */
  mostGas?: bigint;
};

const NONCE_TAKEN = /nonce too low|replacement transaction underpriced/i;
/** Every kind of node has its own words for this. */
const ALREADY_SENT = /already ?(known|imported|exists)|known transaction/i;

/** What this server sent lately. A block takes 12 seconds, so asking again within this time means the first is on its way. */
const sent = new Map<Hex, { at: number; hash: Promise<Hex> }>();
const ON_ITS_WAY_MS = 40_000;

type Price = Awaited<ReturnType<typeof gasPrice>>;

/** Sends a call to the raffle contract from LABx's wallet, or returns the transaction that is already doing the same. */
export function send(call: Call, price?: Price): Promise<Hex> {
  const now = Date.now();
  for (const [data, { at }] of sent) if (now - at > ON_ITS_WAY_MS) sent.delete(data);
  const earlier = sent.get(call.data);
  if (earlier) return earlier.hash;
  const hash = submit(call, price);
  sent.set(call.data, { at: now, hash });
  hash.catch(() => sent.delete(call.data));
  return hash;
}

/**
 * Two servers can pick the same nonce at the same moment. The one that comes second reads it again and retries. The node
 * estimates the gas, which fails if the call would.
 */
async function submit({ mostGas, ...call }: Call, price?: Price): Promise<Hex> {
  const account = keeper();
  const wallet = createWalletClient({ account, chain: network.chain, transport: transport() });
  const fees = price ?? (await gasPrice());
  for (let attempt = 1; ; attempt++) {
    const request = await wallet.prepareTransactionRequest({ to: deployment().raffle, ...call, ...fees, type: "eip1559" });
    // Others can buy between the estimate and the block, which can cost this call a little more.
    const gas = (request.gas * 5n) / 4n;
    if (mostGas) {
      if (gas > mostGas) throw new Refusal("LABx can't pay for this one. Send it from your own wallet.", 503);
      if (!(await canSpare(account.address, request.nonce, gas * fees.maxFeePerGas)))
        throw new Refusal("LABx can't pay the network's fee right now. Send it from your own wallet.", 503);
    }
    const signed = await wallet.signTransaction({ ...request, gas });
    try {
      return await chain().sendRawTransaction({ serializedTransaction: signed });
    } catch (error) {
      const message = error instanceof BaseError ? `${error.message} ${error.details}` : "";
      if (ALREADY_SENT.test(message)) return keccak256(signed);
      if (attempt === 5 || !NONCE_TAKEN.test(message)) throw error;
      await new Promise(done => setTimeout(done, attempt * 100 + Math.random() * 200));
    }
  }
}
