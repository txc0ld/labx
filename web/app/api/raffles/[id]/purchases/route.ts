import { answer } from "@/lib/server/http";
import { getPurchases } from "@/lib/server/raffles";

type Context = { params: Promise<{ id: string }> };

export const GET = (_: Request, { params }: Context) =>
  answer("GET /api/raffles/[id]/purchases", async () => getPurchases((await params).id), { cacheSeconds: 3 });
