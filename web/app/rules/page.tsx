import type { Metadata } from "next";
import { Title } from "@/components/Title";
import { RULES, RULES_VERSION } from "@/lib/raffle/agreement";

export const metadata: Metadata = { title: "Raffle rules", description: "What you agree to when you enter or list a raffle on LABx." };

/** Shows exactly what buyers accept. Every purchase records a hash of this text. */
export default function RulesPage() {
  return (
    <div className="reading stack" style={{ gap: "1.75rem" }}>
      <Title>Raffle rules</Title>
      <div className="panel text">
        {RULES.map(({ heading, text }) => (
          <section key={heading}>
            <h2>{heading}</h2>
            <p>{text}</p>
          </section>
        ))}
      </div>
      <p className="small soft">Version {RULES_VERSION}</p>
    </div>
  );
}
