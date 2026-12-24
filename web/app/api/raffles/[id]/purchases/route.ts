import { answer } from "@/lib/server/http";
import { getPurchases } from "@/lib/server/raffles";

type Context = { params: Promise<{ id: string }> };

export const GET = (request: Request, { params }: Context) =>
  answer(request, "GET /api/raffles/[id]/purchases", { perMinute: 600, cacheSeconds: 3 }, async () => getPurchases((await params).id));
