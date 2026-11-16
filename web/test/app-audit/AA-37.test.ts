/**
 * App audit 2026-11-14, candidate AA-37: overlapping bot check-ins act on one stale read.
 *
 * checkIn reads the account (web/lib/points.ts:54), decides from lastDay (:55) and replaces the record with a plain set
 * (:57). Nothing checks that the record is still the one it read. When a second request reads before the first one's write
 * lands:
 * - on one UTC day (a double command, or a retry with that day's signature) both answer awarded: 10, so the bot announces
 *   +10 twice for one credit;
 * - across UTC midnight each request awards its own day, but the second write replaces the first, so a day's 10 points are
 *   lost.
 * Expected (web/test/core.test.ts:22; docs/audits/access-control.md route table, "add 10 points once per UTC day"): one
 * award per address per UTC day, and every award kept in the stored balance. Reachable while BOT_CHECKIN_TOKEN is set.
 *
 * Drives POST /api/bot/check-in as the bot does and reads the result through GET /api/points as Profile does, over the
 * memory store. Faked: the clock (vi.setSystemTime), and when the store's answer to a read reaches the request. Each read
 * is answered with the record as it stood when the read arrived, as Neon answers a SELECT, and the overlap runs
 * read 1, read 2, write 1, write 2. From web/:
 *   npx vitest run test/app-audit/AA-37.test.ts
 */
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../../app/api/bot/check-in/route";
import { GET } from "../../app/api/points/route";
import { checkInMessage } from "../../lib/points";
import { MemoryStore } from "../../lib/store";

const DAY = "2026-11-13";
const NEXT_DAY = "2026-11-14";
const NOON = Date.parse(`${DAY}T12:00:00.000Z`);
const BEFORE_MIDNIGHT = Date.parse(`${DAY}T23:59:59.900Z`);
const AFTER_MIDNIGHT = Date.parse(`${NEXT_DAY}T00:00:00.100Z`);

/** A check-in the bot sends at `at`, carrying the wallet's signature for `day`. */
type CheckIn = { at: number; day: string };

const realGet = MemoryStore.prototype.get;

/** The bot's POST for `wallet`, carrying the wallet's signature over the check-in message for `day`. */
async function botRequest(wallet: PrivateKeyAccount, day: string): Promise<Request> {
  const signature = await wallet.signMessage({ message: checkInMessage(wallet.address, day) });
  return new Request("http://localhost/api/bot/check-in", {
    method: "POST",
    headers: { "x-labx-bot-token": "bot-secret" },
    body: JSON.stringify({ address: wallet.address, signature })
  });
}

/** What Profile shows for `wallet`. */
async function profile(wallet: PrivateKeyAccount): Promise<unknown> {
  return (await GET(new Request(`http://localhost/api/points?address=${wallet.address}`))).json();
}

/** Waits for `event`, at most a second, so a store that is read another way cannot hang the test. */
async function settle(event: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    event,
    new Promise<void>(resolve => {
      timer = setTimeout(resolve, 1_000);
    })
  ]);
  clearTimeout(timer);
}

/**
 * Holds the memory store's answers to the next two reads of `key`. Each is answered with the record as it stands when the
 * read arrives, and the answer reaches the request when the test delivers it.
 */
function holdTwoReads(key: string) {
  const reads = [0, 1].map(() => ({ arrived: Promise.withResolvers<void>(), delivered: Promise.withResolvers<void>() }));
  let next = 0;
  vi.spyOn(MemoryStore.prototype, "get").mockImplementation(async function (this: MemoryStore, requested: string) {
    const answer = await realGet.call(this, requested);
    const read = requested === key && next < reads.length ? reads[next++] : undefined;
    if (!read) return answer;
    read.arrived.resolve();
    await read.delivered.promise;
    return answer;
  });
  return reads.map(read => ({ arrival: () => settle(read.arrived.promise), deliver: () => read.delivered.resolve() }));
}

/** The bot's two requests, each answered before the next is sent. */
async function oneAfterTheOther(wallet: PrivateKeyAccount, ...checkIns: CheckIn[]): Promise<unknown[]> {
  const answers: unknown[] = [];
  for (const checkIn of checkIns) {
    const request = await botRequest(wallet, checkIn.day);
    vi.setSystemTime(checkIn.at);
    answers.push(await (await POST(request)).json());
  }
  return answers;
}

/** The bot's two requests overlapping: the second reads the account after the first has read it and before it writes. */
async function overlapping(wallet: PrivateKeyAccount, first: CheckIn, second: CheckIn): Promise<unknown[]> {
  const requests = [await botRequest(wallet, first.day), await botRequest(wallet, second.day)];
  const [read1, read2] = holdTwoReads(`points:${wallet.address.toLowerCase()}`);
  vi.setSystemTime(first.at);
  const response1 = POST(requests[0]);
  await read1.arrival();
  vi.setSystemTime(second.at);
  const response2 = POST(requests[1]);
  await read2.arrival();
  read1.deliver();
  const answer1: unknown = await (await response1).json();
  read2.deliver();
  const answer2: unknown = await (await response2).json();
  return [answer1, answer2];
}

beforeEach(() => {
  vi.stubEnv("VERCEL", undefined);
  vi.stubEnv("LABX_STORE", "memory");
  vi.stubEnv("BOT_CHECKIN_TOKEN", "bot-secret");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("bot check-ins on one UTC day (AA-37)", () => {
  const first = { at: NOON, day: DAY };
  const retry = { at: NOON + 200, day: DAY };

  it("control: a retry sent after the first answer is not awarded", async () => {
    const wallet = privateKeyToAccount(generatePrivateKey());
    expect(await oneAfterTheOther(wallet, first, retry)).toEqual([
      { ok: true, balance: 10, lastDay: DAY, awarded: 10 },
      { ok: true, balance: 10, lastDay: DAY, awarded: 0 }
    ]);
    expect(await profile(wallet)).toMatchObject({ balance: 10, lastDay: DAY });
  });

  // AA-37 is a known, unfixed defect: this test documents it and is expected to fail.
  it.fails("a retry that overlaps the first request is not awarded either", async () => {
    const wallet = privateKeyToAccount(generatePrivateKey());
    const [answer1, answer2] = await overlapping(wallet, first, retry);
    expect(answer1).toEqual({ ok: true, balance: 10, lastDay: DAY, awarded: 10 });
    expect(answer2).toMatchObject({ ok: true, awarded: 0 });
    expect(await profile(wallet)).toMatchObject({ balance: 10, lastDay: DAY });
  });
});

describe("bot check-ins across UTC midnight (AA-37)", () => {
  const lastMoment = { at: BEFORE_MIDNIGHT, day: DAY };
  const firstMoment = { at: AFTER_MIDNIGHT, day: NEXT_DAY };

  it("control: one after the other, both days are awarded and kept", async () => {
    const wallet = privateKeyToAccount(generatePrivateKey());
    expect(await oneAfterTheOther(wallet, lastMoment, firstMoment)).toEqual([
      { ok: true, balance: 10, lastDay: DAY, awarded: 10 },
      { ok: true, balance: 20, lastDay: NEXT_DAY, awarded: 10 }
    ]);
    expect(await profile(wallet)).toMatchObject({ balance: 20, lastDay: NEXT_DAY });
  });

  // AA-37 is a known, unfixed defect: this test documents it and is expected to fail.
  it.fails("overlapping, both days are awarded and kept", async () => {
    const wallet = privateKeyToAccount(generatePrivateKey());
    const [answer1, answer2] = await overlapping(wallet, lastMoment, firstMoment);
    expect(answer1).toEqual({ ok: true, balance: 10, lastDay: DAY, awarded: 10 });
    expect(answer2).toMatchObject({ ok: true, awarded: 10 });
    expect(await profile(wallet)).toMatchObject({ balance: 20, lastDay: NEXT_DAY });
  });
});
