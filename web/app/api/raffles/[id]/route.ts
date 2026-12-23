import { answer } from "@/lib/server/http";
import { getRaffle } from "@/lib/server/raffles";

type Context = { params: Promise<{ id: string }> };

export const GET = (request: Request, { params }: Context) =>
  answer(request, "GET /api/raffles/[id]", { perMinute: 1200, cacheSeconds: 3 }, async () => getRaffle((await params).id));
