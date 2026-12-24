import { describe, expect, it } from "vitest";
import { sentences } from "./words";

/** What a visitor should never have to read, and what to say instead. */
const NEVER: [word: RegExp, instead: string][] = [
  [/\bescrow/i, "the raffle contract holds the NFT"],
  [/\bsnapshot/i, "say what is counted"],
  [/\bgas\b/i, "the network's fee"],
  [/\bhash\b/i, "leave it out, or link to the transaction"],
  [/\bpermit\b/i, "LABx checks the NFT"],
  [/\bchain ?id\b/i, "the network's name"],
  [/\bnonce\b/i, "leave it out"],
  [/\b(lottery|gambl\w*|bets?|betting|jackpot)\b/i, "raffle"],
  [/\b(tickets?|chances to win)\b/i, "entries"],
  [/\b(participants?|players?|users?)\b/i, "entrants, buyers, or you"],
  [/\b(please|oops|successfully|something went wrong)\b/i, "say what happened and what to do"],
  [/[—–]/, "a full stop or a comma"],
  [/\b(Labx|LabX|LABX)\b/, "LABx"]
];
const code = /uint256|bytes32|^use (client|server)$/;

describe("what people read", () => {
  const all = sentences().filter(({ text }) => !code.test(text));

  it("is found in the source at all", () => {
    const texts = all.map(({ text }) => text);
    expect(all.length).toBeGreaterThan(400);
    // One from a page, a label, a button, a message of the server and one of the wallet.
    for (const known of ["Win NFTs", "How many", "Raffle your NFT", "That NFT doesn't exist.", "Nothing was sent."])
      expect(texts.some(text => text.includes(known)) || known).toBe(true);
  });

  it("has no word that only insiders know, and calls things by their one name", () => {
    const wrong = all.flatMap(({ file, line, text }) =>
      NEVER.filter(([word]) => word.test(text)).map(([word, instead]) => `${file}:${line} "${text}" has ${word}. Instead: ${instead}.`)
    );
    expect(wrong).toEqual([]);
  });

  it("is a whole sentence when something was refused, and short enough to be shown", () => {
    // Longer ones are replaced by a general sentence: see words() in lib/site/live.ts.
    const refusals = all.filter(({ file, text }) => file.startsWith("lib/server/") && /^[A-Z].* /.test(text));
    expect(refusals.length).toBeGreaterThan(30);
    expect(refusals.filter(({ text }) => text.length >= 200 || !/[.!?]$/.test(text))).toEqual([]);
  });
});
