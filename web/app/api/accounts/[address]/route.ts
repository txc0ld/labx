import { answer } from "@/lib/server/http";
import { getAccount } from "@/lib/server/raffles";

type Context = { params: Promise<{ address: string }> };

export const GET = (_: Request, { params }: Context) =>
  answer("GET /api/accounts/[address]", async () => getAccount((await params).address));
