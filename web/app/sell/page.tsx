import type { Metadata } from "next";
import { NotOpen } from "@/components/NotOpen";
import { SellForm } from "@/components/sell/SellForm";
import { Title } from "@/components/Title";
import { network } from "@/lib/raffle/deployments";

export const metadata: Metadata = { title: "Raffle your NFT", description: "List your NFT with one confirmation. You're paid in USDC." };

export default function SellPage() {
  return (
    <div className="narrow stack" style={{ gap: "clamp(1.5rem, 3vw, 2.5rem)" }}>
      <div className="stack">
        <Title>Raffle your NFT</Title>
        <p className="lede">Say what you want for it, and list it with one confirmation. You&apos;re paid in USDC when it&apos;s drawn.</p>
      </div>
      {network.deployment ? <SellForm deployment={network.deployment} /> : <NotOpen />}
    </div>
  );
}
