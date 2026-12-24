"use client";

import { useEffect, useState } from "react";
import { words } from "@/lib/trouble";

/**
 * Something a visitor has started: nothing, one thing under way, or one that went wrong. It is a single value, so a page can
 * never show a problem and a wait at once, or start the same thing twice.
 */
export type Task<What extends string> =
  | { at: "idle" }
  | { at: "busy"; what: What; says: string }
  | { at: "problem"; what: What; says: string };

type Job<What extends string, Got> = {
  what: What;
  /** What the visitor should know or do at first. `work` can say something else later. */
  says: string;
  /** Does it. It throws a Trouble when it does not work out. */
  work: (say: (says: string) => void) => Promise<Got>;
  /** Tells what a failure means to the visitor. */
  explain?: (error: unknown) => string;
  /** Takes the place of what is still running, whose end then no longer counts. Otherwise nothing starts beside it. */
  instead?: boolean;
};

/** Runs one job at a time and shows how it stands. */
export function runner<What extends string>(show: (task: Task<What>) => void) {
  let running: object | null = null;
  return {
    /** What the job found. Null when it failed, or when it did not count. */
    async run<Got>({ what, says, work, explain = words, instead = false }: Job<What, Got>): Promise<Got | null> {
      if (running && !instead) return null;
      const mine = (running = {});
      const say = (now: string) => void (running === mine && show({ at: "busy", what, says: now }));
      const end = (task: Task<What>) => {
        if (running !== mine) return false;
        running = null;
        show(task);
        return true;
      };
      say(says);
      try {
        const got = await work(say);
        return end({ at: "idle" }) ? got : null;
      } catch (error) {
        end({ at: "problem", what, says: explain(error) });
        return null;
      }
    },
    /** Forgets a problem. Leaves alone what is still running. */
    clear: () => void (running || show({ at: "idle" })),
    /** Lets go of what is still running. Whatever it finds no longer counts. */
    leave: () => void (running = null)
  };
}

/** One job at a time for a component. When that goes away, nobody waits for the answer any more. */
export function useTask<What extends string>() {
  const [task, show] = useState<Task<What>>({ at: "idle" });
  const [{ run, clear, leave }] = useState(() => runner<What>(show));
  useEffect(() => leave, [leave]);
  return {
    task,
    run,
    clear,
    /** What is said about it while it runs, or null. */
    busy: (what: What) => (task.at === "busy" && task.what === what ? task.says : null)
  };
}
