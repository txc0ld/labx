import { chainTime } from "@/lib/server/chain";
import { answer, readBody } from "@/lib/server/http";
import { nftRequest } from "@/lib/server/parse";
import { checkNft } from "@/lib/server/trusted-source";

export const POST = (request: Request) =>
  answer(request, "POST /api/raffles/check", { perMinute: 30 }, async () => {
    const [nft, now] = await Promise.all([checkNft(nftRequest(await readBody(request))), chainTime()]);
    return { data: { nft }, now };
  });
