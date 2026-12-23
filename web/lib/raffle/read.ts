import { type Address, type PublicClient } from "viem";
import { raffleAbi, usdcAbi, type Deployment } from "./contract";
import { parseRaffle, type Raffle } from "./raffle";

type Client = Pick<PublicClient, "readContract" | "getBlock">;

/** Reads made at the same moment go out as one request when the client batches them, so these are plain parallel reads. */
export async function readRaffle(client: Client, deployment: Deployment, id: bigint): Promise<Raffle | null> {
  return parseRaffle(id, await client.readContract({ address: deployment.raffle, abi: raffleAbi, functionName: "getRaffle", args: [id] }));
}

/** Every raffle, newest first. */
export async function readRaffles(client: Client, deployment: Deployment): Promise<Raffle[]> {
  const count = await client.readContract({ address: deployment.raffle, abi: raffleAbi, functionName: "raffleCount" });
  const ids = Array.from({ length: Number(count) }, (_, index) => count - BigInt(index));
  const raffles = await Promise.all(ids.map(id => readRaffle(client, deployment, id)));
  return raffles.filter(raffle => raffle !== null);
}

export type Position = {
  /** What a refund would return. Zero once refunded. */
  paid: bigint;
  entries: bigint;
};

export async function readPosition(client: Client, deployment: Deployment, id: bigint, account: Address): Promise<Position> {
  const [paid, entries] = await client.readContract({
    address: deployment.raffle,
    abi: raffleAbi,
    functionName: "entrantOf",
    args: [id, account]
  });
  return { paid, entries };
}

export type Funds = { usdc: bigint; allowance: bigint; owed: bigint };

export async function readFunds(client: Client, deployment: Deployment, account: Address): Promise<Funds> {
  const [usdc, allowance, owed] = await Promise.all([
    client.readContract({ address: deployment.usdc, abi: usdcAbi, functionName: "balanceOf", args: [account] }),
    client.readContract({ address: deployment.usdc, abi: usdcAbi, functionName: "allowance", args: [account, deployment.raffle] }),
    client.readContract({ address: deployment.raffle, abi: raffleAbi, functionName: "owed", args: [account] })
  ]);
  return { usdc, allowance, owed };
}

const PAGE = 500;

/** Everyone who bought into a raffle, each once, in the order they first bought. */
export async function readBuyers(client: Client, deployment: Deployment, raffle: Pick<Raffle, "id" | "purchaseCount">): Promise<Address[]> {
  const starts = Array.from({ length: Math.ceil(raffle.purchaseCount / PAGE) }, (_, page) => BigInt(page * PAGE));
  const pages = await Promise.all(
    starts.map(start =>
      client.readContract({
        address: deployment.raffle,
        abi: raffleAbi,
        functionName: "getPurchases",
        args: [raffle.id, start, BigInt(PAGE)]
      })
    )
  );
  return [...new Set(pages.flat().map(purchase => purchase.buyer))];
}
