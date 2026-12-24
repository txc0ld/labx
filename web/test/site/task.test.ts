import { describe, expect, it } from "vitest";
import { runner, type Task } from "@/lib/site/task";
import { Trouble } from "@/lib/trouble";

/** A job that ends when the test says so. */
function job() {
  let [end, fail] = [(_: string) => {}, (_: Error) => {}];
  const work = () => new Promise<string>((done, reject) => ([end, fail] = [done, reject]));
  return { work, end: (found: string) => end(found), fail: (error: Error) => fail(error) };
}

describe("something a visitor has started", () => {
  function shown() {
    const seen: Task<"list" | "check">[] = [];
    return { seen, now: () => seen.at(-1), ...runner<"list" | "check">(task => seen.push(task)) };
  }

  it("says what is going on, then nothing, and gives back what it found", async () => {
    const { seen, run } = shown();
    const work = async (say: (says: string) => void) => {
      say("Waiting");
      return "raffle 7";
    };
    expect(await run({ what: "list", says: "Confirm", work })).toBe("raffle 7");
    expect(seen).toEqual([{ at: "busy", what: "list", says: "Confirm" }, { at: "busy", what: "list", says: "Waiting" }, { at: "idle" }]);
  });

  it("starts nothing beside what is still running", async () => {
    const { seen, run } = shown();
    const first = job();
    const running = run({ what: "list", says: "First", work: first.work });
    let started = false;
    expect(await run({ what: "list", says: "Second", work: async () => (started = true) })).toBeNull();
    expect(started).toBe(false);
    first.end("one");
    expect(await running).toBe("one");
    expect(seen).toHaveLength(2);
    expect(await run({ what: "list", says: "Third", work: async () => "three" })).toBe("three");
  });

  it("tells what went wrong in words for the visitor, never in the program's", async () => {
    const { now, run, clear } = shown();
    const breaks = (error: Error) => () => Promise.reject(error);
    expect(await run({ what: "check", says: "", work: breaks(new Trouble("That NFT doesn't exist.")) })).toBeNull();
    expect(now()).toEqual({ at: "problem", what: "check", says: "That NFT doesn't exist." });
    await run({ what: "check", says: "", work: breaks(new TypeError("Failed to fetch")) });
    expect(now()).toMatchObject({ says: "That didn't work. Try again." });
    await run({ what: "check", says: "", work: breaks(new Error("reset")), explain: error => `It was ${(error as Error).message}.` });
    expect(now()).toMatchObject({ says: "It was reset." });
    clear();
    expect(now()).toEqual({ at: "idle" });
  });

  it("forgets what is still running once nobody waits for it", async () => {
    const { seen, run, leave } = shown();
    const [first, second] = [job(), job()];
    const [one, two] = [run({ what: "check", says: "First", work: first.work }), run({ what: "check", says: "Second", work: second.work })];
    leave();
    first.end("too late");
    expect(await one).toBeNull();
    expect(await two).toBeNull();
    expect(seen).toEqual([{ at: "busy", what: "check", says: "First" }]);
  });

  it("lets a newer question take the place of an older one, whichever is answered first", async () => {
    const { now, run, clear } = shown();
    const [oldest, old, fresh] = [job(), job(), job()];
    const voices: ((says: string) => void)[] = [];
    const answers = [oldest, old, fresh].map(({ work }, i) =>
      run({ what: "check", says: `Question ${i}`, work: say => (voices.push(say), work()), instead: true })
    );
    voices[0]("The oldest one is still busy.");
    oldest.end("the oldest answer");
    old.fail(new Error("The old one failed."));
    expect(await answers[0]).toBeNull();
    expect(await answers[1]).toBeNull();
    clear();
    expect(now()).toMatchObject({ at: "busy", says: "Question 2" });
    fresh.end("the answer");
    expect(await answers[2]).toBe("the answer");
    expect(now()).toEqual({ at: "idle" });
  });
});
