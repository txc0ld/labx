import { testKey } from "../raffle/keys";

/** What the scheduler shows the site before it runs the draws. */
export const SCHEDULER = "only for this computer";

/** The site's settings on a chain of this computer. Whatever else is set here, it sends no mail and does not ask OpenSea. */
export const settings = (chain: { url: string }) => ({
  ...process.env,
  NEXT_PUBLIC_CHAIN_ID: "31337",
  LABX_RPC_URL: chain.url,
  LABX_KEEPER_PRIVATE_KEY: testKey("runner"),
  LABX_VERIFIER_PRIVATE_KEY: testKey("verifier"),
  CRON_SECRET: SCHEDULER,
  RESEND_API_KEY: "",
  OPENSEA_API_KEY: ""
});
