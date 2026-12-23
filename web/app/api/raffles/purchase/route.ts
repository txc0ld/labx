import { answer, readBody } from "@/lib/server/http";
import { purchaseRequest } from "@/lib/server/parse";
import { sendPurchase } from "@/lib/server/purchase";

export const maxDuration = 30;

export const POST = (request: Request) =>
  answer(request, "POST /api/raffles/purchase", { perMinute: 60 }, async () => sendPurchase(purchaseRequest(await readBody(request))));
