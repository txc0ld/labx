import { chainTime } from "@/lib/server/chain";
import { answer, limit } from "@/lib/server/http";
import { address } from "@/lib/server/parse";
import { walletNfts } from "@/lib/server/trusted-source";

type Context = { params: Promise<{ address: string }> };

export const GET = (request: Request, { params }: Context) =>
  answer("GET /api/accounts/[address]/nfts", async () => {
    limit(request, "nfts", 20);
    const [nfts, now] = await Promise.all([walletNfts(address((await params).address)), chainTime()]);
    return { data: { nfts }, now };
  });
