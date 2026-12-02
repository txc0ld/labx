import { isHex } from "viem";
import { address, hash } from "@/lib/chain/validation";
import { workflowRequestBody } from "@/lib/chain/request-body";
import { agreementMessage, recordAgreement } from "@/lib/agreement-record";
import { authorizedRequest } from "@/lib/request-auth";
import { activeStore } from "@/lib/store";
import { precheckVerifier, serverWorkflow, signatureVerifier } from "@/lib/chain/server";
import { raffleAbi } from "@/lib/chain/abi";
import { requirePublishedTerms, TERMS_VERSION } from "@/lib/published-terms";
export async function POST(request: Request) {
  try {
    const body = await workflowRequestBody(request);
    if (typeof body?.pieceId !== "string" || !/^[1-9]\d{0,77}$/.test(body.pieceId)) throw new Error("An on-chain raffle ID is required.");
    if (
      body.terms !== true ||
      body.rules !== true ||
      body.age !== true ||
      typeof body.deadline !== "string" ||
      typeof body.signature !== "string" ||
      !isHex(body.signature)
    )
      throw new Error("Signed agreements are required.");
    const input = {
      address: address(body.address),
      pieceId: body.pieceId,
      terms: true,
      rules: true,
      age: true,
      termsHash: hash(body.termsHash),
      deadline: body.deadline,
      signature: body.signature
    };
    const { context, client, block } = await serverWorkflow(async signed => {
      if (
        !(await authorizedRequest(
          input.address,
          input.deadline,
          input.signature,
          agreementMessage(input, signed.context),
          Date.now(),
          precheckVerifier
        ))
      )
        throw new Error("Agreement authorization was refused.");
    });
    const policy = await client.readContract({
      address: context.contract,
      abi: raffleAbi,
      functionName: "getRafflePolicy",
      args: [BigInt(body.pieceId)],
      blockNumber: block.number
    });
    requirePublishedTerms(policy.termsHash);
    const result = await recordAgreement(activeStore(), input, context, Date.now(), signatureVerifier(client));
    return Response.json(
      { ok: true, recorded: true, ...result, termsHash: context.termsHash, version: TERMS_VERSION },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    return Response.json(
      { ok: false, error: "Agreement was not saved. Verify the published terms, wallet authorization and persistent storage." },
      { status: 400 }
    );
  }
}
