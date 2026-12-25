import type { Metadata } from "next";
import { Title } from "@/components/Title";
import { CONTACT, OPERATOR_LINE } from "@/lib/operator";
import { network } from "@/lib/raffle/deployments";

export const metadata: Metadata = { title: "Privacy", description: "What LABx stores about you, which is very little." };

export default function PrivacyPage() {
  return (
    <div className="reading">
      <Title>Your data</Title>
      <p className="lede">LABx has no accounts, asks for no name or email address, and keeps no database of its visitors.</p>
      <div className="panel text">
        <section>
          <h2>Who we are</h2>
          <p>
            {new URL(network.site).host} is operated by {OPERATOR_LINE}. The Privacy Act 1988 (Cth) applies.
          </p>
        </section>
        <section>
          <h2>What is public</h2>
          <p>
            Raffles run on a public blockchain. Your wallet address, what you buy, list and win, and when, can be seen by anyone, for good.
            LABx shows this on its pages and cannot remove it from the chain.
          </p>
        </section>
        <section>
          <h2>What we handle</h2>
          <ul>
            <li>Your wallet address, when you connect a wallet, to show your raffles, entries and USDC.</li>
            <li>Purchases you sign, which we send to the network for you.</li>
            <li>Your IP address, for about a minute, to stop anyone from overloading the site.</li>
            <li>Ordinary server logs, kept for a short time by our hosting provider.</li>
          </ul>
        </section>
        <section>
          <h2>What stays in your browser</h2>
          <p>
            Which wallet you used last, how many entries you had in a raffle, and a purchase you started until it is over. The least
            you&apos;d accept for an NFT never leaves the page. There are no advertising or tracking cookies.
          </p>
        </section>
        <section>
          <h2>Who else is involved</h2>
          <p>
            Vercel hosts the site. Network providers pass requests on to the blockchain. OpenSea is asked about collections. If you use a
            wallet on your phone, WalletConnect links it to this page. Some NFT pictures are loaded from where their collection keeps them.
          </p>
        </section>
        <section>
          <h2>Your rights</h2>
          <p>
            Write to{" "}
            <a className="link" href={`mailto:${CONTACT}`}>
              {CONTACT}
            </a>{" "}
            to ask what we hold about you, or to have it corrected. You can also complain to the Office of the Australian Information
            Commissioner.
          </p>
        </section>
      </div>
    </div>
  );
}
