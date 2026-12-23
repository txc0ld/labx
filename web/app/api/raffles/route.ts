import { answer } from "@/lib/server/http";
import { listRaffles } from "@/lib/server/raffles";

export const dynamic = "force-dynamic";

export const GET = () => answer("GET /api/raffles", () => listRaffles(), { cacheSeconds: 3 });
