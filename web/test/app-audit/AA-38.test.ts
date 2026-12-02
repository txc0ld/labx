/**
 * App audit 2026-11-14, candidate AA-38: non-OK Resend and Upstash answers leave the response body unread and uncancelled.
 *
 * resendSender returns false on a non-2xx status (lib/receipt-delivery.ts:106) and redisResult throws "Store request
 * failed." (lib/store.ts:315) without reading or cancelling response.body. Upstash's abort timer is cleared in finally
 * (lib/store.ts:309), so nothing ever aborts that body, and Resend's AbortSignal.timeout(10_000)
 * (lib/receipt-delivery.ts:104) releases it only when it fires. Expected, as lib/wallet-nfts-server.ts:103-111 does and
 * test/wallet-nfts.test.ts:188-195 checks: every provider body is read to the end or cancelled by the time the call
 * settles, on the refused path as on the accepted one.
 *
 * Drives the real Resend sender and the real Upstash store the way the receipt route, the notification cron and
 * activeStore() call them. Only the providers' HTTP endpoints (global fetch) are faked. The fake honours the request
 * signal like undici, which cancels a response body when its request is aborted. From web/:
 *   npx vitest run test/app-audit/AA-38.test.ts
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { resendSender, type MailPayload } from "../../lib/receipt-delivery";
import { upstashStore } from "../../lib/store";

type ProviderAnswer = { response: Response; drained: boolean; cancelled: boolean };

/** A provider answer whose body records whether the caller read it to the end or cancelled it. */
function providerAnswer(status: number, text: string): ProviderAnswer {
  let sent = false;
  const answer = { drained: false, cancelled: false } as ProviderAnswer;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (sent) {
          answer.drained = true;
          controller.close();
          return;
        }
        sent = true;
        controller.enqueue(new TextEncoder().encode(text));
      },
      cancel() {
        answer.cancelled = true;
      }
    },
    { highWaterMark: 0 }
  );
  answer.response = new Response(body, { status, headers: { "Content-Type": "application/json" } });
  return answer;
}

/** Global fetch that answers with `answer`. Like undici, aborting the request cancels a body still unread. */
function provider(answer: ProviderAnswer) {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (_input, init) => {
      const signal = init?.signal;
      signal?.addEventListener(
        "abort",
        () => {
          answer.response.body?.cancel(signal.reason).catch(() => undefined);
        },
        { once: true }
      );
      return answer.response;
    })
  );
}

function released(answer: ProviderAnswer) {
  return answer.drained || answer.cancelled;
}

const payload: MailPayload = {
  from: "LABx <receipts@example.com>",
  to: "buyer@example.com",
  subject: "fixture",
  html: "<p>fixture</p>",
  text: "fixture"
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Resend sender response bodies (AA-38)", () => {
  it("control: reads an accepted send's body to the end", async () => {
    const answer = providerAnswer(200, JSON.stringify({ id: "fixture-message" }));
    provider(answer);
    const delivered = await resendSender("fixture-not-a-real-key")(payload, "fixture-key");
    expect({ delivered, bodyReleased: released(answer) }).toEqual({ delivered: true, bodyReleased: true });
  });

  it("releases a refused send's body before reporting it unacknowledged", async () => {
    const answer = providerAnswer(503, JSON.stringify({ name: "application_error", message: "Service unavailable" }));
    provider(answer);
    const delivered = await resendSender("fixture-not-a-real-key")(payload, "fixture-key");
    expect({ delivered, bodyReleased: released(answer) }).toEqual({ delivered: false, bodyReleased: true });
  });
});

describe("Upstash store response bodies (AA-38)", () => {
  it("control: reads a successful read's body to the end", async () => {
    const answer = providerAnswer(200, JSON.stringify({ result: "saved commitment" }));
    provider(answer);
    const read = await upstashStore("https://redis.example", "test-token")
      .get("reserve:existing")
      .catch((error: Error) => error.message);
    expect({ read, bodyReleased: released(answer) }).toEqual({ read: "saved commitment", bodyReleased: true });
  });

  it("releases a refused read's body before failing the read", async () => {
    const answer = providerAnswer(503, JSON.stringify({ error: "unavailable" }));
    provider(answer);
    const read = await upstashStore("https://redis.example", "test-token")
      .get("reserve:existing")
      .catch((error: Error) => error.message);
    expect({ read, bodyReleased: released(answer) }).toEqual({ read: "Store request failed.", bodyReleased: true });
  });
});
