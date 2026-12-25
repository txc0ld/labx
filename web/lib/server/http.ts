import type { Answer, Api, PurchaseRefusal } from "@/lib/raffle/api";
import { parse, stringify } from "@/lib/raffle/json";

/** A refusal that the person using the site can act on. Its message is shown to them as it is. */
export class Refusal extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly purchase?: PurchaseRefusal
  ) {
    super(message);
  }
}

/** What went wrong, by kind. Messages can carry node addresses and keys, so they never reach a log. */
export function kindOf(error: unknown): string {
  const names: string[] = [];
  for (let cause = error; cause instanceof Error; cause = cause.cause) names.push(cause.name);
  return [...new Set(names)].join(": ") || typeof error;
}

export function log(event: string, details: Record<string, unknown>): void {
  console.log(JSON.stringify({ event, ...details }));
}

type Reply<R extends keyof Api> = { data: Api[R]["data"]; now: number };
type Options = {
  /** How often one address may ask in a minute. An office or a phone network can have many people behind one. */
  perMinute: number;
  /** How long Vercel's edge may answer for this server. */
  cacheSeconds?: number;
};

/** Runs a route. Anything that is not a Refusal is LABx's problem, not the visitor's. */
export async function answer<R extends keyof Api>(
  request: Request,
  route: R,
  { perMinute, cacheSeconds }: Options,
  run: () => Promise<Reply<R>>
): Promise<Response> {
  const send = (body: Answer<Api[R]["data"]>, status: number, cache = "no-store") =>
    new Response(stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": cache } });
  try {
    limit(request, route, perMinute);
    const { data, now } = await run();
    const cache = cacheSeconds && `public, max-age=0, s-maxage=${cacheSeconds}, stale-while-revalidate=30`;
    return send({ ok: true, data, now }, 200, cache || undefined);
  } catch (error) {
    if (error instanceof Refusal) return send({ ok: false, error: error.message, purchase: error.purchase }, error.status);
    log("route-failed", { route, reason: kindOf(error) });
    return send({ ok: false, error: "LABx can't reach the network right now. Try again in a moment." }, 503);
  }
}

export const nonsense = () => new Refusal("That request didn't make sense. Reload the page and try again.");

/** Reads at most `most` bytes, and gives up with null when there is more. */
export async function readCapped(source: Request | Response, most: number): Promise<string | null> {
  const reader = source.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader?.read();
    if (!next || next.done) return Buffer.concat(chunks).toString("utf8");
    total += next.value.byteLength;
    if (total > most) {
      await reader?.cancel();
      return null;
    }
    chunks.push(next.value);
  }
}

/** The JSON a visitor sent. Nothing in it can be trusted yet: see parse.ts. */
export async function readBody(request: Request): Promise<unknown> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) throw nonsense();
  const text = await readCapped(request, 20_000);
  if (text === null) throw nonsense();
  try {
    return parse(text);
  } catch {
    throw nonsense();
  }
}

const visits = new Map<string, { count: number; until: number }>();

/**
 * At most `most` requests a minute from each address. Every server counts for itself, which is enough to keep one visitor
 * from using up LABx's node, its gas or its quota with a trusted source.
 */
function limit(request: Request, what: string, most: number): void {
  // Vercel sets this header itself, so a visitor cannot choose it.
  const visitor = request.headers.get("x-real-ip") ?? "unknown";
  const key = `${what} ${visitor}`;
  const now = Date.now();
  const seen = visits.get(key);
  if (!seen || seen.until <= now) {
    for (const [old, { until }] of visits) if (until <= now) visits.delete(old);
    visits.set(key, { count: 1, until: now + 60_000 });
  } else if (++seen.count > most) {
    throw new Refusal("That's a lot of requests. Wait a minute and try again.", 429);
  }
}
