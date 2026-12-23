import { answer, limit, readBody } from "@/lib/server/http";
import { permitRequest } from "@/lib/server/parse";
import { permitListing } from "@/lib/server/permit";

export const POST = (request: Request) =>
  answer("POST /api/raffles/permit", async () => {
    limit(request, "permit", 15);
    return permitListing(permitRequest(await readBody(request)));
  });
