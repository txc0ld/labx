import { answer } from "@/lib/server/http";
import { getEntrant } from "@/lib/server/raffles";

type Context = { params: Promise<{ id: string; address: string }> };

export const GET = (request: Request, { params }: Context) =>
  answer(request, "GET /api/raffles/[id]/entrants/[address]", { perMinute: 600 }, async () => {
    const { id, address } = await params;
    return getEntrant(id, address, new URL(request.url).searchParams.get("payment"));
  });
