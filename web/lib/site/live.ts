"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { callApi, type Api } from "@/lib/raffle/api";
import { Trouble, words } from "@/lib/trouble";
import { WalletProblem } from "@/lib/wallet/wallet";

type Get = Extract<keyof Api, `GET ${string}`>;
export type Snapshot<T> = { data: T; now: number };

/** What a page knows of something it keeps reading. Once there was an answer it stays "ready", also while a later read fails. */
export type Live<T> = { at: "loading" | "failing"; snapshot: null } | { at: "ready"; snapshot: Snapshot<T> };
const LOADING = { at: "loading", snapshot: null } as const;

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
): Live<Api[R]["data"]> & { refresh: () => Promise<Snapshot<Api[R]["data"]> | null> } {
  const [known, setKnown] = useState<{ path: string | null; live: Live<Api[R]["data"]> }>(() => ({
    path,
    live: initial ? { at: "ready", snapshot: initial } : LOADING
  }));
  // Another path is another question: the last answer does not belong to it.
  const live = known.path === path ? known.live : LOADING;
  const wanted = useRef(path);

  const refresh = useCallback(async (): Promise<Snapshot<Api[R]["data"]> | null> => {
    if (!path) return null;
    try {
      // Every GET route has no body, which the type of callApi cannot see through R.
      const next = await (callApi as (route: Get, path: string) => Promise<Snapshot<Api[R]["data"]>>)(route, path);
      if (wanted.current === path) setKnown({ path, live: { at: "ready", snapshot: next } });
      return next;
    } catch {
      if (wanted.current === path)
        setKnown(last => (last.path === path && last.live.at === "ready" ? last : { path, live: { at: "failing", snapshot: null } }));
      return null;
    }
  }, [route, path]);

  const ask = useEffectEvent(async () => {
    const done = live.at === "ready" && enough?.(live.snapshot.data);
    if (!document.hidden && !done) await refresh();
  });

  useEffect(() => {
    wanted.current = path;
    if (!path) return;
    let timer: ReturnType<typeof setTimeout>;
    let gone = false;
    const again = () => {
      timer = setTimeout(async () => {
        await ask();
        if (!gone) again();
      }, seconds * 1000);
    };
    const onShow = () => void ask();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- It sets nothing before there is an answer.
    void refresh();
    again();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      gone = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [path, refresh, seconds]);

  return { ...live, refresh };
}

/** The chain's time, counted on from the last answer. Follows the chain, not the visitor's clock. */
export function useChainTime(now: number): number {
  const [since, setSince] = useState({ now, seconds: 0 });
  // What was counted from another answer does not belong to this one, not even when the same time comes again.
  if (since.now !== now) setSince({ now, seconds: 0 });
  useEffect(() => {
    const start = performance.now();
    const timer = setInterval(() => setSince({ now, seconds: Math.floor((performance.now() - start) / 1000) }), 1000);
    return () => clearInterval(timer);
  }, [now]);
  return now + (since.now === now ? since.seconds : 0);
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

/** Whether a transaction has gone through, as far as LABx can tell now. Throws a Trouble when it failed. */
export async function wentThrough(hash: string): Promise<boolean> {
  const answer = await callApi("GET /api/transactions/[hash]", `/api/transactions/${hash}`).catch(() => null);
  if (answer?.data.status === "failed") throw new Trouble("The network refused the transaction. Nothing changed.");
  return answer?.data.status === "success";
}

/** Waits until `look` finds what a transaction did. Null when that takes longer than `seconds`. Throws a Trouble when it failed. */
export const untilSeen = <T>(hash: string, look: () => Promise<T | null | undefined | false>, seconds: number): Promise<T | null> =>
  until(async () => {
    const found = await look();
    if (!found) await wentThrough(hash);
    return found;
  }, seconds);

/** What became of a step that a wallet was asked for: `nothing` when it is certain that nothing was sent, `maybe` when it is not. */
export function whatHappened(error: unknown, nothing: string, maybe: string): string {
  if (!(error instanceof WalletProblem)) return words(error);
  return `${error.message} ${error.kind === "unclear" ? maybe : nothing}`.trimEnd();
}
