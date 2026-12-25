import type { Metadata } from "next";
import Link from "next/link";
import { Machine } from "@/components/Machine";
import { Title } from "@/components/Title";
import { network } from "@/lib/raffle/deployments";

export const metadata: Metadata = {
  title: "How it works",
  description: "How to win an NFT on LABx, how to raffle your own, and how the winner is picked."
};

/** The numbered parts of the machine. */
const PARTS = [
  ["The prize", "Every NFT is from a verified collection, and the raffle contract holds it from the moment it's listed."],
  ["The entries", "Each package puts entries in the drum. Everyone can see who holds which ones."],
  ["The draw", "Chainlink supplies one random number, and that decides which entry wins."],
  ["The payout", "The NFT goes to the winner and the money to the seller, by themselves."]
];
const BUY = [
  ["Pick a raffle", "Every raffle shows how many people it needs and when it ends."],
  ["Buy a package", "You pay in USDC. With most wallets that's one confirmation, and you don't need any ETH."],
  ["Wait for the draw", "If you win, the NFT is sent to your wallet by itself. If the raffle is called off, all of your money is."]
];
const SELL = [
  ["Choose your NFT", "Pick it from your wallet or paste a link. LABx checks at once that its collection is verified."],
  ["Say what you want for it", "Only you see that number. LABx suggests packages, prices and how many people you need to get it."],
  ["List it", "One confirmation and it's live. When it's drawn, the sales minus LABx's share are sent to your wallet."]
];

const Steps = ({ steps }: { steps: string[][] }) => (
  <ol className="steps">
    {steps.map(([heading, text], index) => (
      <li key={heading}>
        <span className="knob" aria-hidden="true">
          {index + 1}
        </span>
        <h3>{heading}</h3>
        <p className="soft">{text}</p>
      </li>
    ))}
  </ol>
);

export default function HowItWorksPage() {
  return (
    <div className="pages">
      <section className="explained device">
        <Machine state="numbered" />
        <div className="hero-words">
          <Title>How it works</Title>
          <Steps steps={PARTS} />
        </div>
      </section>
      <div className="pair">
        <section className="panel" aria-labelledby="win">
          <h2 id="win">Win an NFT</h2>
          <Steps steps={BUY} />
          {network.deployment && (
            <div>
              <Link className="btn" href="/">
                See open raffles
              </Link>
            </div>
          )}
        </section>
        <section className="panel" aria-labelledby="sell">
          <h2 id="sell">Raffle your own</h2>
          <Steps steps={SELL} />
          {network.deployment && (
            <div>
              <Link className="btn" href="/sell">
                Raffle your NFT
              </Link>
            </div>
          )}
        </section>
      </div>
      <section className="panel text two" aria-labelledby="fair">
        <h2 id="fair">Good to know</h2>
        <section>
          <h3>How is the winner picked?</h3>
          <p>
            When a raffle ends, Chainlink supplies one random number. It decides which entry wins. Nobody can choose it, change it or ask
            again, including LABx. Every raffle shows the number, every entry and who holds it, so you can check the result yourself.
          </p>
        </section>
        <section>
          <h3>What if too few people enter?</h3>
          <p>
            Every raffle needs a minimum number of entrants. If it ends with fewer, everyone gets a full refund and the seller gets the NFT
            back. The seller can agree to fewer while it&apos;s still on sale.
          </p>
        </section>
        <section>
          <h3>What are my chances?</h3>
          <p>
            Your entries out of all entries. If every package has a limit, the raffle&apos;s page shows the least your chance can be. If
            not, your chance gets smaller as more entries come in, and the page shows how many there are so far.
          </p>
        </section>
        <section>
          <h3>Can I change my mind?</h3>
          <p>No. Purchases are final, for everyone. That way the entries in a raffle are always real, and the chances you see are too.</p>
        </section>
        <section>
          <h3>What does it cost?</h3>
          <p>
            Buyers pay the price on the package, and LABx normally pays the network&apos;s fee for them. Sellers pay a small network fee to
            list, and LABx keeps a share of what their raffle brings in. They see that share before they list, and it never changes for a
            raffle that is live. If a raffle is called off, LABx takes nothing.
          </p>
        </section>
        <section>
          <h3>New to this?</h3>
          <p>
            You need a wallet, such as MetaMask, and some USDC, a digital dollar.{" "}
            {network.test?.usdc ? (
              <>
                This is a test site, so both are free to try:{" "}
                <a className="link" href={network.test.usdc} target="_blank" rel="noreferrer">
                  get free test USDC
                </a>{" "}
                for the {network.name} network.
              </>
            ) : (
              <>You can buy USDC on most exchanges and send it to your wallet on the {network.name} network.</>
            )}
          </p>
        </section>
      </section>
    </div>
  );
}
