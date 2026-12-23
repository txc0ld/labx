import { answer, readBody } from "@/lib/server/http";
import { permitRequest } from "@/lib/server/parse";
import { permitListing } from "@/lib/server/permit";

export const POST = (request: Request) =>
  answer(request, "POST /api/raffles/permit", { perMinute: 15 }, async () => permitListing(permitRequest(await readBody(request))));
