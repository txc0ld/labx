/**
 * App audit 2026-11-14, candidate AA-27: /api/points has no error handling.
 *
 * GET /api/points awaits readPoints(activeStore(), address) without a try/catch. When the store cannot answer (Neon
 * unreachable, a points row that is not JSON, or no storage provider on Vercel), the handler rejects instead of returning
 * a Response. Next.js 15.5.27 then sends an empty 500 (next/dist/build/templates/app-route.js:385-388), and Profile, which
 * calls response.json() before it checks the status, shows "Unexpected end of JSON input" under "Points unavailable".
 * Expected, as the bot check-in route answers for the same store since AC-1: a fixed JSON 503 that the page's pointsBody
 * parser shows as written, here the page's own fallback text "Points are unavailable.".
 *
 * Drives the real route handler and the real store selection the way Profile's fetch reaches them. Only the Neon HTTP
 * endpoint (global fetch) and the environment are faked. From web/:
 *   npx vitest run test/app-audit/AA-27.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "../../app/api/points/route";

const WALLET = "0x0dae6E01A88826b4E77d717d9639B64F749C0152";
const POINTS_KEY = "points:0x0dae6e01a88826b4e77d717d9639b64f749c0152";
const DATABASE_URL = "postgresql://fixture:private@db.example/labx?sslmode=require";

/** A Neon HTTP answer to the store's SELECT, in the shape the serverless driver parses. */
function rows(values: string[]): Response {
  return Response.json({
    fields: [{ name: "value", dataTypeID: 25 }],
    rows: values.map(value => [value]),
    command: "SELECT",
    rowCount: values.length
  });
}

/** A Neon endpoint that holds `value` under the wallet's points key and nothing else. */
function neonHolding(value: string) {
  return vi.fn<typeof fetch>(async (_input, init) => {
    const { params } = JSON.parse(String(init?.body)) as { params: unknown[] };
    return rows(params[0] === POINTS_KEY ? [value] : []);
  });
}

/** The request Profile sends on load and on Retry points. */
function profileRequest() {
  return GET(new Request(`http://localhost/api/points?address=${WALLET}`));
}

beforeEach(() => {
  vi.stubEnv("VERCEL", undefined);
  vi.stubEnv("LABX_STORE", "neon");
  vi.stubEnv("DATABASE_URL", DATABASE_URL);
  vi.stubEnv("NEON_DATABASE", undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.7:5432");
    })
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("GET /api/points when the store cannot answer (AA-27)", () => {
  it("control: returns the saved balance from a healthy Neon store", async () => {
    vi.stubGlobal("fetch", neonHolding(JSON.stringify({ balance: 20, lastDay: "2026-11-13" })));
    const response = await profileRequest();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, address: WALLET, balance: 20, lastDay: "2026-11-13", persistent: true });
  });

  it.each([
    ["Neon is unreachable", () => {}],
    [
      "the points row is not JSON",
      () => {
        vi.stubGlobal("fetch", neonHolding("{not json"));
      }
    ],
    [
      "no storage provider is set on Vercel",
      () => {
        vi.stubEnv("VERCEL", "1");
        vi.stubEnv("LABX_STORE", undefined);
      }
    ]
  ])("answers a fixed JSON 503 that Profile can show when %s", async (_, breakStore) => {
    breakStore();
    const answer = profileRequest();
    await expect(answer, "the handler must answer, not throw").resolves.toBeInstanceOf(Response);
    const response = await answer;
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, error: "Points are unavailable." });
    // The log line is a fixed label, so no store host or error text reaches the logs.
    expect(vi.mocked(console.error).mock.calls).toEqual([["points unavailable"]]);
  });
});
