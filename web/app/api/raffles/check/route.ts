import { answer, limit, readBody } from "@/lib/server/http";
import { chainTime } from "@/lib/server/chain";
import { nftRequest } from "@/lib/server/parse";
import { checkNft } from "@/lib/server/trusted-source";

export const POST = (request: Request) =>
  answer("POST /api/raffles/check", async () => {
    limit(request, "check", 30);
    const [nft, now] = await Promise.all([checkNft(nftRequest(await readBody(request))), chainTime()]);
    return { data: { nft }, now };
  });
