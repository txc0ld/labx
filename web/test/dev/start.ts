import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { formatUnits } from "viem";
import { raffleChain } from "../raffle/chain";
import { person } from "../raffle/keys";
import { everyKind } from "../site/scene";
import { SCHEDULER, settings } from "../site/settings";
import { EVERYBODY } from "./wallets";

const seconds = (n: number) => new Promise(done => setTimeout(done, n * 1000));

/** The whole of LABx on this computer: a chain, the site as `next dev` serves it, raffles, and what happens by itself. */
export async function start() {
  const chain = await raffleChain();
  const site = spawn("node_modules/.bin/next", ["dev", ...process.argv.slice(2)], {
    stdio: ["inherit", "pipe", "inherit"],
    env: { ...settings(chain), NEXT_PUBLIC_DEV_CHAIN: chain.url }
  });
  // The site and the chain end with this program, whichever way it ends, and it ends with the site.
  process.once("exit", () => site.kill());
  site.on("exit", code => process.exit(code ?? 1));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit());

  const url = await new Promise<string>(found =>
    site.stdout.on("data", chunk => {
      process.stdout.write(chunk);
      const address = /http:\/\/localhost:\d+/.exec(String(chunk));
      if (address) found(address[0]);
    })
  );
  const runDraws = () => fetch(`${url}/api/cron/raffles`, { headers: { authorization: `Bearer ${SCHEDULER}` } });

  await everyKind(chain, runDraws);
  const money = 1000n * 1_000_000n;
  for (const name of ["alice", "bob", "carol"]) await chain.mintUsdc(person(name).address, money);
  // The one that waits for Chainlink stays as it is, to look at. From here on a block comes every two seconds.
  let answered = (await chain.draws()).length;
  await chain.rpc("evm_setIntervalMining", [2]);

  console.log(`\n   LABx is at ${url}, with a raffle of every kind.`);
  console.log(`   "Connect wallet" offers: ${Object.values(EVERYBODY).join("; ")}.`);
  console.log(`   The buyers have ${formatUnits(money, 6)} USDC each. Draws, payouts and refunds happen by themselves. Ctrl+C ends it.\n`);

  // What Vercel's schedule and Chainlink do, only faster.
  for (;;) {
    await seconds(5);
    await runDraws().catch(() => {});
    const draws = await chain.draws();
    if (draws.length > answered) await seconds(5);
    for (const draw of draws.slice(answered)) await chain.answer(BigInt(`0x${randomBytes(32).toString("hex")}`), draw);
    answered = draws.length;
  }
}
