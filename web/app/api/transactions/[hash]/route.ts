import { answer } from "@/lib/server/http";
import { hash } from "@/lib/server/parse";
import { getTransaction } from "@/lib/server/raffles";

type Context = { params: Promise<{ hash: string }> };

export const GET = (request: Request, { params }: Context) =>
  answer(request, "GET /api/transactions/[hash]", { perMinute: 120 }, async () => getTransaction(hash((await params).hash)));
