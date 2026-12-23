import Link from "next/link";
import { NotOpen } from "@/components/NotOpen";
import { Raffles } from "@/components/raffle/Raffles";
import { Title } from "@/components/Title";
import { network } from "@/lib/raffle/deployments";
import { listRaffles } from "@/lib/server/raffles";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  return (
    <div className="stack" style={{ gap: "clamp(1.75rem, 4vw, 3.25rem)" }}>
      <div className="row apart" style={{ alignItems: "end" }}>
        <div className="stack">
          <Title>Win NFTs</Title>
          <p className="lede">Buy a package, get entries, and Chainlink picks the winner.</p>
        </div>
        <Link className="btn" href="/sell">
          Raffle your NFT
        </Link>
      </div>
      {/* When the chain cannot be read now, the page keeps trying from the browser. */}
      {network.deployment ? <Raffles initial={await listRaffles().catch(() => undefined)} /> : <NotOpen />}
    </div>
  );
}
