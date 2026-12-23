import { network } from "@/lib/raffle/deployments";

/** Shown instead of a page that needs the raffle contract, on a network where there is none yet. */
export function NotOpen() {
  return (
    <section className="panel">
      <h2>LABx isn&apos;t open on {network.name} yet</h2>
      <p>Raffles will show up here when it opens.</p>
    </section>
  );
}
