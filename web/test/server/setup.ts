import { vi } from "vitest";
import type { RaffleChain } from "../raffle/chain";
import { testKey } from "../raffle/keys";

export const runChain = process.env.RUN_CHAIN_INTEGRATION === "1";

/** Points the site's server at a test chain, with the keys that chain expects. Import the server only after this. */
export function serveFrom(chain: Pick<RaffleChain, "url">) {
  vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "31337");
  vi.stubEnv("LABX_RPC_URL", chain.url);
  vi.stubEnv("LABX_KEEPER_PRIVATE_KEY", testKey("runner"));
  vi.stubEnv("LABX_VERIFIER_PRIVATE_KEY", testKey("verifier"));
  vi.stubEnv("CRON_SECRET", "test cron secret");
  vi.stubEnv("RESEND_API_KEY", "test resend key");
  vi.stubEnv("RESEND_FROM", "LABx <labx@example.com>");
  vi.stubEnv("LABX_ADMIN_EMAIL", "admin@example.com");
  vi.stubEnv("OPENSEA_API_KEY", "");
}

export type Mail = { key: string; subject: string; text: string };

/** Catches LABx's mail. Everything else, such as the test chain, is reached as usual. */
export function catchMail(): Mail[] {
  const mails: Mail[] = [];
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (!url.startsWith("https://api.resend.com/")) return real(input, init);
    const { subject, text } = JSON.parse(String(init?.body)) as Mail;
    mails.push({ key: new Headers(init?.headers).get("Idempotency-Key") ?? "", subject, text });
    return new Response("{}");
  });
  return mails;
}
