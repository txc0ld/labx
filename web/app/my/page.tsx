import type { Metadata } from "next";
import { MyRaffles } from "@/components/MyRaffles";
import { NotOpen } from "@/components/NotOpen";
import { Title } from "@/components/Title";
import { network } from "@/lib/raffle/deployments";

export const metadata: Metadata = { title: "My raffles" };

export default function MyPage() {
  return (
    <div className="narrow stack" style={{ gap: "clamp(1.5rem, 3vw, 2.5rem)" }}>
      <Title>My raffles</Title>
      {network.deployment ? <MyRaffles deployment={network.deployment} /> : <NotOpen />}
    </div>
  );
}
