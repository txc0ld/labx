import { createHash, timingSafeEqual } from "node:crypto";
import { BaseError } from "viem";
import type { Store } from "../points";
import type { MailSender } from "../receipt-delivery";
import { ADMIN_NOTIFICATION_RECIPIENT, deliverAdminConnectionTest } from "./delivery";
import { NotificationRpcTimeoutError } from "./events";
import { processNotifications, type NotificationProcessorSource } from "./processor";
import { clientBucket } from "../http";
import { NotificationRateLimitError, parsePublicCursor, type PublicNotificationPage } from "./public-feed";

const CRON_RUNTIME_MS = 56_000;
const SOURCE_RUNTIME_MS = 12_000;

export function createNotificationsHandler(dependencies: {
  read: (args: { cursor?: string; limit?: number; client?: string }) => Promise<PublicNotificationPage>;
  trustedVercel?: boolean;
}) {
  return async function GET(request: Request): Promise<Response> {
    const search = new URL(request.url).searchParams;
    const cursor = search.get("cursor") ?? undefined;
    const limitRaw = search.get("limit");
    try {
      if (cursor !== undefined) parsePublicCursor(cursor);
      if (limitRaw !== null && !/^[1-9]\d?$/.test(limitRaw)) throw new Error("Invalid page size.");
    } catch {
      return Response.json(
        { ok: false, error: "Notification pagination is invalid." },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
    const limit = limitRaw === null ? undefined : Number(limitRaw);
    if (limit !== undefined && limit > 50) {
      return Response.json(
        { ok: false, error: "Notification pagination is invalid." },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
    try {
      const page = await dependencies.read({ cursor, limit, client: clientBucket(request, dependencies.trustedVercel ?? false) });
      return Response.json(
        { ok: true, ...page },
        { headers: { "Cache-Control": "public, max-age=30, s-maxage=60, stale-while-revalidate=60" } }
      );
    } catch (error) {
      const limited = error instanceof NotificationRateLimitError;
      return Response.json(
        {
          ok: false,
          kind: "unavailable",
          items: [],
          range: null,
          fresh: false,
          error: limited
            ? "Finalized raffle activity requests are temporarily limited. Try again in a minute."
            : "Finalized raffle activity is temporarily unavailable."
        },
        { status: limited ? 429 : 503, headers: { "Cache-Control": "no-store" } }
      );
    }
  };
}

type CronDependencies = {
  store: () => Store;
  source: () => Promise<NotificationProcessorSource>;
  sender: (apiKey: string) => MailSender;
};

export function createNotificationCronHandler(dependencies: CronDependencies) {
  return async function GET(request: Request): Promise<Response> {
    const configuration = cronConfiguration(request);
    if (configuration instanceof Response) return configuration;
    const deadline = Date.now() + CRON_RUNTIME_MS;
    let stage = "source";
    const storeErrors = new Set<unknown>();

    try {
      const source = await within(() => dependencies.source(), SOURCE_RUNTIME_MS, deadline);
      stage = "processing";
      const transportIdentity = createHash("sha256").update(configuration.apiKey).digest("hex");
      const report = await within(
        () =>
          processNotifications({
            store: watchedStore(() => dependencies.store(), storeErrors),
            source,
            sender: dependencies.sender(configuration.apiKey),
            from: configuration.from,
            transportIdentity,
            deadline
          }),
        deadline - Date.now(),
        deadline
      );
      const ok = report.status !== "degraded" && report.status !== "reconciliation-required";
      console.info("notification-cron", {
        status: report.status,
        ingestedPages: report.ingestedPages,
        ingestedEvents: report.ingestedEvents,
        checkedEvents: report.checkedEvents,
        sends: report.sends,
        accepted: report.accepted,
        pending: report.pending,
        processingFailures: report.processingFailures,
        reconciliationRequired: report.reconciliationRequired,
        ingestion: report.ingestion,
        ingestionNextBlock: report.ingestionNextBlock,
        retryNextBlock: report.retryNextBlock,
        lastIncident: report.lastIncident
      });
      return Response.json({ ok, ...report }, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      return refused("Notification processing did not complete.", { stage, category: failureCategory(error, storeErrors) });
    }
  };
}

export function createNotificationConnectionTestHandler(dependencies: CronDependencies) {
  return async function POST(request: Request): Promise<Response> {
    const configuration = cronConfiguration(request);
    if (configuration instanceof Response) return configuration;
    const deadline = Date.now() + CRON_RUNTIME_MS;
    let body: string;
    try {
      body = await request.text();
    } catch {
      return cronError("Connection test request is invalid.", 400);
    }
    if (body.length !== 0) return cronError("Connection test does not accept a request body.", 400);
    try {
      const source = await within(() => dependencies.source(), SOURCE_RUNTIME_MS, deadline);
      const result = await within(
        () =>
          deliverAdminConnectionTest({
            store: dependencies.store(),
            deployment: source.deployment,
            sender: dependencies.sender(configuration.apiKey),
            from: configuration.from,
            transportIdentity: createHash("sha256").update(configuration.apiKey).digest("hex")
          }),
        deadline - Date.now(),
        deadline
      );
      return Response.json(
        {
          ok: result.status !== "reconciliation-required",
          status: result.status,
          providerAccepted: result.status === "accepted",
          repeated: result.status === "accepted" ? result.repeated : false
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    } catch {
      return refused("Notification connection test did not complete.", {});
    }
  };
}

function cronConfiguration(request: Request): { apiKey: string; from: string } | Response {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < MIN_CRON_SECRET_LENGTH) return refused("Notification cron is not configured.", {});
  if (!validBearer(request.headers.get("authorization"), secret)) return cronError("Notification cron authorization failed.", 401);
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM;
  if (!apiKey || !from || process.env.LABX_ADMIN_EMAIL !== ADMIN_NOTIFICATION_RECIPIENT) {
    return refused("Notification delivery is not configured.", {});
  }
  return { apiKey, from };
}

/** A configured CRON_SECRET shorter than this counts as not configured. */
export const MIN_CRON_SECRET_LENGTH = 16;

/** Compares SHA-256 digests in constant time, so neither the content nor the length of the secret leaks. */
export function validBearer(header: string | null, expected: string): boolean {
  if (!header?.startsWith("Bearer ") || expected.length < MIN_CRON_SECRET_LENGTH) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(header.slice(7)), digest(expected));
}

/** Opens the run's store and remembers each error the store throws, so the failure line can name a store failure. */
function watchedStore(open: () => Store, errors: Set<unknown>): Store {
  const failed = (error: unknown): never => {
    errors.add(error);
    throw error;
  };
  let store: Store;
  try {
    store = open();
  } catch (error) {
    return failed(error);
  }
  return {
    get: key => store.get(key).catch(failed),
    set: (key, value) => store.set(key, value).catch(failed),
    setIfAbsent: entries => store.setIfAbsent(entries).catch(failed)
  };
}

/** The fixed category of the error that stopped a run, in the style of the draw runner's errorCategory. Never its text. */
function failureCategory(error: unknown, storeErrors: ReadonlySet<unknown>): "store" | "rpc" | "timeout" | "other" {
  if (storeErrors.has(error)) return "store";
  if (error instanceof CronTimeoutError || error instanceof NotificationRpcTimeoutError) return "timeout";
  // A viem error here comes from a chain read: a request that failed, or an answer viem could not use.
  return error instanceof BaseError ? "rpc" : "other";
}

class CronTimeoutError extends Error {}

/** A 503 that also leaves a log line, as the draw runner's do. The detail is a fixed label, never an error message. */
function refused(error: string, detail: Record<string, string>): Response {
  console.error("notification-cron", { ok: false, error, ...detail });
  return cronError(error, 503);
}

function cronError(error: string, status: number): Response {
  return Response.json({ ok: false, error }, { status, headers: { "Cache-Control": "no-store" } });
}

async function within<T>(operation: () => Promise<T>, milliseconds: number, deadline: number): Promise<T> {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0 || Date.now() >= deadline) {
    throw new CronTimeoutError("Notification request timed out.");
  }
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CronTimeoutError("Notification source timed out.")), milliseconds);
      })
    ]);
    if (Date.now() - started > milliseconds || Date.now() > deadline) throw new CronTimeoutError("Notification request timed out.");
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
