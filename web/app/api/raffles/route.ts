import { answer } from "@/lib/server/http";
import { listRaffles } from "@/lib/server/raffles";

export const dynamic = "force-dynamic";

export const GET = (request: Request) => answer(request, "GET /api/raffles", { perMinute: 1200, cacheSeconds: 3 }, () => listRaffles());
