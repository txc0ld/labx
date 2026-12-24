import { answer } from "@/lib/server/http";
import { getAccount } from "@/lib/server/raffles";

type Context = { params: Promise<{ address: string }> };

export const GET = (request: Request, { params }: Context) =>
  answer(request, "GET /api/accounts/[address]", { perMinute: 600 }, async () => getAccount((await params).address));
