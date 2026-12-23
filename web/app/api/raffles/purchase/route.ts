import { answer, limit, readBody } from "@/lib/server/http";
import { purchaseRequest } from "@/lib/server/parse";
import { sendPurchase } from "@/lib/server/purchase";

export const maxDuration = 30;

export const POST = (request: Request) =>
  answer("POST /api/raffles/purchase", async () => {
    limit(request, "purchase", 15);
    return sendPurchase(purchaseRequest(await readBody(request)));
  });
