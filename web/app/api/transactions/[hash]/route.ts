import { answer } from "@/lib/server/http";
import { hash } from "@/lib/server/parse";
import { getTransaction } from "@/lib/server/raffles";

type Context = { params: Promise<{ hash: string }> };

export const GET = (_: Request, { params }: Context) =>
  answer("GET /api/transactions/[hash]", async () => getTransaction(hash((await params).hash)));
