import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/** labx.art was online before there was a raffle contract on Ethereum. */
describe("the site on a network where LABx is not open", () => {
  const asked = vi.fn(() => Promise.reject(new Error("nobody should be asked")));
  beforeAll(() => {
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("CRON_SECRET", "test cron secret");
    vi.stubGlobal("fetch", asked);
    vi.doMock("@/lib/raffle/deployments", async real => {
      const all = await real<typeof import("@/lib/raffle/deployments")>();
      return { ...all, network: { ...all.network, deployment: null } };
    });
  });
  afterAll(() => {
    vi.doUnmock("@/lib/raffle/deployments");
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("says so, and asks no node, wallet or mail service for anything", async () => {
    const { GET: list } = await import("@/app/api/raffles/route");
    const answer = await list(new Request("http://localhost/api/raffles"));
    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({ ok: false, error: "LABx isn't open yet." });

    const { GET: run } = await import("@/app/api/cron/raffles/route");
    const headers = { authorization: "Bearer test cron secret" };
    const report = await run(new Request("http://localhost/api/cron/raffles", { headers }));
    expect({ status: report.status, body: await report.json() }).toEqual({ status: 200, body: { result: "not-open" } });
    expect((await run(new Request("http://localhost/api/cron/raffles"))).status).toBe(401);
    expect(asked).not.toHaveBeenCalled();
  });

  it("shows nothing from the test site, nothing unfinished, and no way into something that is not there", async () => {
    const { Shell } = await import("@/components/Shell");
    const pages: Record<string, () => Promise<{ default: (props: never) => ReactElement | Promise<ReactElement> }>> = {
      "/": () => import("@/app/page"),
      "/raffle/1": () => import("@/app/raffle/[id]/page"),
      "/sell": () => import("@/app/sell/page"),
      "/my": () => import("@/app/my/page"),
      "/how-it-works": () => import("@/app/how-it-works/page"),
      "/rules": () => import("@/app/rules/page"),
      "/about": () => import("@/app/about/page"),
      "/privacy": () => import("@/app/privacy/page"),
      "/nothing": () => import("@/app/not-found")
    };
    for (const [path, load] of Object.entries(pages)) {
      const page = await (await load()).default({ params: Promise.resolve({ id: "1" }), searchParams: Promise.resolve({}) } as never);
      const html = renderToStaticMarkup(createElement(Shell, null, page));
      const text = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
      expect(text, path).toContain("Raffle rules");
      expect(text.match(/\b(test\w*|sepolia|faucet|free|no value|real value|draft|counsel|coming soon)\b/gi) ?? [], path).toEqual([]);
      expect(text.match(/Connect wallet|See (open|all) raffles/g) ?? [], path).toEqual([]);
      if (["/", "/raffle/1", "/sell", "/my"].includes(path)) expect(text, path).toContain("LABx isn&#x27;t open yet");
    }
  });
});
