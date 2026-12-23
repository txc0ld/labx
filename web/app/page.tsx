import { GoLink } from "@/components/Go";
import { Machine } from "@/components/Machine";
import { NotOpen } from "@/components/NotOpen";
import { Raffles } from "@/components/raffle/Raffles";
import { Title } from "@/components/Title";
import { network } from "@/lib/raffle/deployments";
import { listRaffles } from "@/lib/server/raffles";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  // When the chain cannot be read now, the page keeps trying from the browser.
  const initial = network.deployment ? await listRaffles().catch(() => undefined) : undefined;
  return (
    <div className="pages">
      <section className="hero device">
        <div className="hero-words">
          <Title>Win NFTs</Title>
          <p className="lede">Buy a package, get entries, and Chainlink picks the winner.</p>
          <GoLink href="/sell">Raffle your NFT</GoLink>
        </div>
        {/* The prize in its window is a real one. */}
        <Machine picture={initial?.data.raffles.find(({ nft }) => nft.image)?.nft.image} />
      </section>
      {network.deployment ? <Raffles initial={initial} /> : <NotOpen />}
    </div>
  );
}
