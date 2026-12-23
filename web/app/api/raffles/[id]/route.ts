import { answer } from "@/lib/server/http";
import { getRaffle } from "@/lib/server/raffles";

type Context = { params: Promise<{ id: string }> };

export const GET = (_: Request, { params }: Context) =>
  answer("GET /api/raffles/[id]", async () => getRaffle((await params).id), { cacheSeconds: 3 });
