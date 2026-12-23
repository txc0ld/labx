import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NotOpen } from "@/components/NotOpen";
import { RafflePage } from "@/components/raffle/RafflePage";
import { network } from "@/lib/raffle/deployments";
import { Refusal } from "@/lib/server/http";
import { getRaffle } from "@/lib/server/raffles";
import { usdc } from "@/lib/site/format";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<{ new?: string }> };

/** The raffle, or undefined while the chain cannot be read. A raffle that does not exist gives the "not found" page. */
async function load(params: Props["params"]) {
  const { id } = await params;
  try {
    return await getRaffle(id);
  } catch (error) {
    if (error instanceof Refusal && error.status < 500) notFound();
    return undefined;
  }
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const found = network.deployment ? await load(params) : undefined;
  if (!found) return { title: "Raffle" };
  const { raffle, nft } = found.data;
  const description = `Win ${nft.name}. Packages from ${usdc(raffle.packages[0].price)} USDC, and Chainlink picks the winner.`;
  const images = nft.image?.startsWith("https://") ? [nft.image] : ["/lab/hero-linked-panels.jpg"];
  return { title: nft.name, description, openGraph: { title: `Win ${nft.name}`, description, images } };
}

export default async function Page({ params, searchParams }: Props) {
  if (!network.deployment) return <NotOpen />;
  const [{ id }, { new: isNew }, initial] = [await params, await searchParams, await load(params)];
  return <RafflePage id={id} deployment={network.deployment} initial={initial} isNew={isNew === "1"} />;
}
