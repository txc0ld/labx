export function json(data: unknown, status = 200) {
  return Response.json(data, { status });
}

export function fail(error: unknown, status = 400) {
  const message = error instanceof Error ? error.message : "Request failed";
  return json({ ok: false, error: message }, status);
}

/** A rate-limit key for the request's client. Only Vercel's edge sets x-vercel-forwarded-for, so anywhere else every request shares one key. */
export function clientBucket(request: Request, trustedVercel: boolean): string {
  if (!trustedVercel) return "local-or-unknown";
  const value = request.headers.get("x-vercel-forwarded-for");
  if (!value || value.length > 64 || value.includes(",") || !/^[0-9a-fA-F:.]+$/.test(value)) return "vercel-unknown";
  return value.toLowerCase();
}
