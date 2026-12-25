import Link from "next/link";
import { GoLink } from "@/components/Go";
import { Machine } from "@/components/Machine";
import { NotOpen } from "@/components/NotOpen";
import { Raffles } from "@/components/raffle/Raffles";
import { Title } from "@/components/Title";
import { network } from "@/lib/raffle/deployments";
import { onSale } from "@/lib/raffle/raffle";
import { listRaffles } from "@/lib/server/raffles";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  // When the chain cannot be read now, the page keeps trying from the browser.
  const initial = network.deployment ? await listRaffles().catch(() => undefined) : undefined;
  // With nothing to win yet, the main button is for those who can change that.
  const open = !initial || initial.data.raffles.some(({ raffle }) => onSale(raffle, initial.now));
  return (
    <div className="pages">
      <section className="hero device">
        <div className="hero-words">
          <Title>Win NFTs</Title>
          <p className="lede">Buy a package, get entries, and Chainlink picks the winner.</p>
          <div className="hero-ways">
            {!network.deployment ? (
              <GoLink href="/how-it-works">How it works</GoLink>
            ) : open ? (
              <>
                <GoLink href="#open-raffles">See open raffles</GoLink>
                <Link className="btn" href="/sell">
                  Raffle your NFT
                </Link>
              </>
            ) : (
              <GoLink href="/sell">Raffle your NFT</GoLink>
            )}
          </div>
        </div>
        {/* The prize in its window is a real one. */}
        <Machine picture={initial?.data.raffles.find(({ nft }) => nft.image)?.nft.image} />
      </section>
      {network.deployment ? <Raffles initial={initial} /> : <NotOpen />}
    </div>
  );
}
