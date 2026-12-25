import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

/** Each mistake is put into a file that exists, because the lints depend on where something is written. */
const MISTAKES: [what: string, file: string, code: string, says: RegExp][] = [
  ["a page that asks another server", "components/Go.tsx", 'export const a = () => fetch("https://example.org");', /callApi/],
  [
    "a page that asks a node",
    "lib/site/format.ts",
    'import { createPublicClient } from "viem";\nexport const a = createPublicClient;',
    /Add a route/
  ],
  [
    "server code in a page",
    "components/Go.tsx",
    'import { chain } from "@/lib/server/chain";\nexport const a = chain;',
    /runs in the browser/
  ],
  ["gas told to a wallet", "lib/wallet/wallet.ts", "export const a = { gas: 21_000n };", /wallet decides/],
  ["a fee told to a wallet", "lib/site/usePurchase.ts", "export const a = { maxFeePerGas: 1n };", /wallet decides/],
  ["an address that a visitor chose", "lib/server/nft.ts", "export const a = (url: string) => fetch(url);", /only opens addresses/],
  [
    "a feature that needs old events",
    "lib/server/raffles.ts",
    'import { chain } from "./chain";\nexport const a = () => chain().getLogs({ fromBlock: 0n });',
    /only have the events of the last/
  ],
  ["a log outside log()", "lib/server/runner.ts", 'console.log("hello");', /Use log\(\)/],
  [
    "the text of an error in a log",
    "lib/server/runner.ts",
    'import { log } from "./http";\nexport const a = (error: Error) => log("failed", { reason: error.message });',
    /kindOf\(error\)/
  ],
  ["a secret everyone can read", "lib/operator.ts", "export const a = process.env.NEXT_PUBLIC_API_KEY;", /must not have that prefix/],
  [
    "a contract's address in the middle of the code",
    "lib/server/nft.ts",
    'export const a = "0x86450Cb340b5D540E5A65777d9DC1DDa9Fde3dA5";',
    /lib\/raffle\/deployments\.ts/
  ],
  [
    "a test that can wait for ever",
    "test/raffle/chain.ts",
    "export const a = (chain: any) => chain.client.waitForTransactionReceipt({});",
    /can overlook the block/
  ],
  [
    "a wait and a problem that can contradict each other",
    "components/Go.tsx",
    'import { useState } from "react";\nexport function A() {\n  const [busy] = useState(false);\n  return busy;\n}',
    /useTask\(\)/
  ],
  ["a page that shows a technical error", "components/Go.tsx", "export const a = (error: Error) => error.message;", /words\(error\)/],
  ["a promise nobody waits for", "lib/server/runner.ts", "export function a() {\n  Promise.resolve(1);\n}", /promise/i]
];

// The first one also waits until ESLint has read the whole project, which has taken half a minute on GitHub.
describe("the lints notice", { timeout: 120_000 }, () => {
  const eslint = new ESLint({ cwd: process.cwd() });
  it.each(MISTAKES)("%s", async (_, filePath, code, says) => {
    const [{ messages }] = await eslint.lintText(code, { filePath });
    expect(messages.map(({ message }) => message).join("\n")).toMatch(says);
  });
});
