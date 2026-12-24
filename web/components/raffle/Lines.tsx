import { memo } from "react";
import type { Address } from "viem";
import type { Purchase } from "@/lib/raffle/books";
import { goesAhead, type Raffle } from "@/lib/raffle/raffle";

const MOST = 56;

/**
 * Everyone in a raffle as a line, in the order in which they came, as tall as the entries they hold. Your own is red, and once
 * someone has won, theirs is. A short grey line stands for each entrant who is still needed.
 */
export const Lines = memo(function Lines({ raffle, purchases, me }: { raffle: Raffle; purchases: Purchase[] | null; me: Address | null }) {
  const red = raffle.winner ?? me;
  const held = new Map<Address, number>();
  let before = 0n;
  for (const { buyer, entriesEnd } of purchases ?? []) {
    held.set(buyer, (held.get(buyer) ?? 0) + Number(entriesEnd - before));
    before = entriesEnd;
  }
  const places = Math.max(raffle.entrants, goesAhead(raffle) ? 0 : raffle.minEntrants, 1);
  const people = [...held];
  // Many people share a line, so that there is always room for all of them.
  const each = Math.ceil(places / MOST);
  const lines = Array.from({ length: Math.ceil(places / each) }, (_, line) => {
    const group = people.slice(line * each, (line + 1) * each);
    const known = group.reduce((sum, [, entries]) => sum + entries, 0);
    // Until the purchases have been read, everyone's line is as tall as the next one's.
    const taken = purchases ? group.length > 0 : line * each < raffle.entrants;
    return { taken, size: purchases ? known : taken ? 1 : 0, mine: group.some(([buyer]) => buyer === red) };
  });
  const tallest = Math.max(...lines.map(({ size }) => size), 1);
  return (
    <div className="lines" aria-hidden="true">
      {lines.map(({ taken, size, mine }, line) => (
        <i
          key={line}
          data-free={!taken}
          data-mine={mine}
          style={{ "--share": taken ? 0.18 + 0.82 * (size / tallest) : 0 } as React.CSSProperties}
        />
      ))}
    </div>
  );
});
