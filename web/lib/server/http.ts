import type { Answer, Api } from "@/lib/raffle/api";
import { parse, stringify } from "@/lib/raffle/json";

/** A refusal that the person using the site can act on. Its message is shown to them as it is. */
export class Refusal extends Error {
  constructor(
    message: string,
    readonly status = 400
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

/** Runs a route. Anything that is not a Refusal is LABx's problem, not the visitor's. */
export async function answer<R extends keyof Api>(
  route: R,
  run: () => Promise<Reply<R>>,
  options: { cacheSeconds?: number } = {}
): Promise<Response> {
  const send = (body: Answer<Api[R]["data"]>, status: number, cache = "no-store") =>
    new Response(stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": cache } });
  try {
    const { data, now } = await run();
    const cache = options.cacheSeconds && `public, max-age=0, s-maxage=${options.cacheSeconds}, stale-while-revalidate=30`;
    return send({ ok: true, data, now }, 200, cache || undefined);
  } catch (error) {
    if (error instanceof Refusal) return send({ ok: false, error: error.message }, error.status);
    log("route-failed", { route, reason: kindOf(error) });
    return send({ ok: false, error: "LABx can't reach the network right now. Try again in a moment." }, 503);
  }
}

export const nonsense = () => new Refusal("That request didn't make sense. Reload the page and try again.");

const MAX_BODY = 20_000;

/** The JSON a visitor sent. Nothing in it can be trusted yet: see parse.ts. */
export async function readBody(request: Request): Promise<unknown> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) throw nonsense();
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) throw nonsense();
  const text = await request.text();
  if (text.length > MAX_BODY) throw nonsense();
  try {
    return parse(text);
  } catch {
    throw nonsense();
  }
}

const visits = new Map<string, { count: number; until: number }>();

/**
 * At most `most` requests a minute for each visitor. Every server counts for itself, which is enough to keep one visitor
 * from using up LABx's node, its gas or its quota with a trusted source.
 */
export function limit(request: Request, what: string, most: number): void {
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
