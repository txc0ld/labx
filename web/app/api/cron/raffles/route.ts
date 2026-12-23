import { timingSafeEqual } from "node:crypto";
import { network } from "@/lib/raffle/deployments";
import { kindOf, log } from "@/lib/server/http";
import { runRaffles, warn } from "@/lib/server/runner";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function allowed(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  const [given, wanted] = [request.headers.get("authorization") ?? "", `Bearer ${secret}`].map(text => Buffer.from(text));
  return Boolean(secret) && given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** Vercel calls this every minute. */
export async function GET(request: Request): Promise<Response> {
  if (!allowed(request)) return new Response("Not allowed", { status: 401 });
  if (!network.deployment) return Response.json({ result: "not-open" });
  // A node that fails once is asked again before anyone is woken up.
  for (const wait of [3_000, 0]) {
    try {
      const { result, raffles, outcomes } = await runRaffles();
      return Response.json({ result, raffles, steps: outcomes.length }, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      log("runner-failed", { reason: kindOf(error) });
      await new Promise(done => setTimeout(done, wait));
    }
  }
  await warn("runner-failed", "The draw runner can't run", [
    "No raffle is drawn, paid out or refunded until it runs again.",
    "Its log says why."
  ]);
  return Response.json({ result: "failed" }, { status: 503, headers: { "Cache-Control": "no-store" } });
}
