import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/** Ethereum has no raffle contract yet, and its site is already online. */
describe("the site on a network where LABx is not open", () => {
  const asked = vi.fn(() => Promise.reject(new Error("nobody should be asked")));
  beforeAll(() => {
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("CRON_SECRET", "test cron secret");
    vi.stubGlobal("fetch", asked);
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("says so, and asks no node, wallet or mail service for anything", async () => {
    const { GET: list } = await import("@/app/api/raffles/route");
    const answer = await list(new Request("http://localhost/api/raffles"));
    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({ ok: false, error: "LABx isn't open on Ethereum yet." });

    const { GET: run } = await import("@/app/api/cron/raffles/route");
    const headers = { authorization: "Bearer test cron secret" };
    const report = await run(new Request("http://localhost/api/cron/raffles", { headers }));
    expect({ status: report.status, body: await report.json() }).toEqual({ status: 200, body: { result: "not-open" } });
    expect((await run(new Request("http://localhost/api/cron/raffles"))).status).toBe(401);
    expect(asked).not.toHaveBeenCalled();
  });
});
