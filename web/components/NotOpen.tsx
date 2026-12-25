/** Shown instead of a page that needs the raffle contract, on a network where there is none yet. */
export function NotOpen() {
  return (
    <section className="panel">
      <h2>LABx isn&apos;t open yet</h2>
      <p>When it opens, you can enter raffles and list your own NFT here.</p>
    </section>
  );
}
