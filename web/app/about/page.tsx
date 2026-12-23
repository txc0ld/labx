import type { Metadata } from "next";
import Link from "next/link";
import { Title } from "@/components/Title";
import { OPERATOR_LINE } from "@/lib/operator";
import { explorerLink, network } from "@/lib/raffle/deployments";

export const metadata: Metadata = { title: "About", description: "Who runs LABx and what it does." };

export default function AboutPage() {
  const contract = network.deployment && explorerLink("address", network.deployment.raffle);
  return (
    <div className="reading stack" style={{ gap: "1.75rem" }}>
      <Title>About LABx</Title>
      <p className="lede">LABx is where people raffle NFTs, and where anyone can win one.</p>
      <div className="panel text">
        <section>
          <h2>What it does</h2>
          <p>
            A seller puts an NFT up for raffle and sets the packages. Buyers buy packages, each with a number of entries. Chainlink picks
            the winner, the NFT is sent to them, and the seller is paid. LABx keeps a share of the sales, which every raffle shows.
          </p>
        </section>
        <section>
          <h2>Who runs it</h2>
          <p>LABx is operated by {OPERATOR_LINE}.</p>
        </section>
        <section>
          <h2>What it can&apos;t do</h2>
          <p>
            The raffles run on a public contract. LABx can&apos;t take an NFT or a buyer&apos;s money from it, add entries, or change a
            result.{" "}
            {contract && (
              <a className="link" href={contract} target="_blank" rel="noreferrer">
                See the contract
              </a>
            )}
          </p>
        </section>
        {network.test && (
          <section>
            <h2>This is a test site</h2>
            <p>It runs on {network.name}, a test network. Nothing here has real value.</p>
          </section>
        )}
      </div>
      <div className="row">
        <Link className="btn" href="/how-it-works">
          How it works
        </Link>
        <Link className="btn" href="/rules">
          Raffle rules
        </Link>
      </div>
    </div>
  );
}
