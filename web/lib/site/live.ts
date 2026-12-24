"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { callApi, type Api } from "@/lib/raffle/api";
import { WalletProblem } from "@/lib/wallet/wallet";

type Get = Extract<keyof Api, `GET ${string}`>;
export type Snapshot<T> = { data: T; now: number };

/**
 * Keeps what a page shows up to date: asks the site's API again every few seconds while the page is in view, and at once
 * when someone comes back to it. A failed read leaves the last good answer in place.
 */
export function useLive<R extends Get>(
  route: R,
  path: string | null,
  {
    initial,
    seconds = 8,
    enough
  }: {
    initial?: Snapshot<Api[R]["data"]>;
    seconds?: number;
    /** Nothing is asked again as long as this is true of the answer in hand. */
    enough?: (data: Api[R]["data"]) => boolean;
  } = {}
) {
  const [snapshot, setSnapshot] = useState(initial ?? null);
  const [failed, setFailed] = useState(false);
  const wanted = useRef(path);
  const done = useRef(false);
  done.current = snapshot !== null && (enough?.(snapshot.data) ?? false);

  const refresh = useCallback(async (): Promise<Snapshot<Api[R]["data"]> | null> => {
    if (!path) return null;
    try {
      // Every GET route has no body, which the type of callApi cannot see through R.
      const next = await (callApi as (route: Get, path: string) => Promise<Snapshot<Api[R]["data"]>>)(route, path);
      if (wanted.current === path) {
        setSnapshot(next);
        setFailed(false);
      }
      return next;
    } catch {
      if (wanted.current === path) setFailed(true);
      return null;
    }
  }, [route, path]);

  useEffect(() => {
    // Another path is another question: the last answer does not belong to it.
    if (wanted.current !== path) setSnapshot(null);
    wanted.current = path;
    if (!path) return;
    let timer: ReturnType<typeof setTimeout>;
    let gone = false;
    const again = () => {
      timer = setTimeout(async () => {
        if (!document.hidden && !done.current) await refresh();
        if (!gone) again();
      }, seconds * 1000);
    };
    const onShow = () => void (!document.hidden && !done.current && refresh());
    void refresh();
    again();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      gone = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [path, refresh, seconds]);

  return { snapshot, failed, refresh };
}

/** The chain's time, counted on from the last answer. Follows the chain, not the visitor's clock. */
export function useChainTime(now: number): number {
  const [time, setTime] = useState(now);
  useEffect(() => {
    const [start, from] = [performance.now(), now];
    setTime(now);
    const timer = setInterval(() => setTime(from + Math.floor((performance.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [now]);
  return time;
}

/** Waits until `check` finds what it looks for, asking every two seconds. Null when it takes longer than `seconds`. */
export async function until<T>(check: () => Promise<T | null | undefined | false>, seconds: number): Promise<T | null> {
  const end = performance.now() + seconds * 1000;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (performance.now() > end) return null;
    await new Promise(done => setTimeout(done, 2000));
  }
}

/** Whether a transaction has gone through, as far as LABx can tell now. Throws words for the person when it failed. */
export async function wentThrough(hash: string): Promise<boolean> {
  const answer = await callApi("GET /api/transactions/[hash]", `/api/transactions/${hash}`).catch(() => null);
  if (answer?.data.status === "failed") throw new Error("The network refused the transaction. Nothing changed.");
  return answer?.data.status === "success";
}

/** The message of an error that was written for the person. Anything else is too technical to show. */
export const words = (error: unknown) =>
  error instanceof Error && error.message.length < 200 ? error.message : "That didn't work. Try again.";

/** What became of a step that a wallet was asked for: `nothing` when it is certain that nothing was sent, `maybe` when it is not. */
export function whatHappened(error: unknown, nothing: string, maybe: string): string {
  if (!(error instanceof WalletProblem)) return words(error);
  return `${error.message} ${error.kind === "unclear" ? maybe : nothing}`.trimEnd();
}
