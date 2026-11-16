import { isHex } from "viem";
import { address, hash } from "@/lib/chain/validation";
import { workflowRequestBody } from "@/lib/chain/request-body";
import { deliverPurchaseReceipt, receiptAuthorizationMessage, requireReceiptFields, resendSender } from "@/lib/receipt-delivery";
import { authorizedRequest } from "@/lib/request-auth";
import { precheckVerifier, serverWorkflow, signatureVerifier } from "@/lib/chain/server";
import { activeStore } from "@/lib/store";
import { fail, json } from "@/lib/http";

export async function POST(request: Request) {
  try {
    const body = await workflowRequestBody(request);
    const key = process.env.RESEND_API_KEY;
    const from = process.env.RESEND_FROM;
    if (!key || !from) return fail(new Error("Receipt delivery is not configured."), 503);
    if (
      typeof body.to !== "string" ||
      typeof body.logIndex !== "number" ||
      typeof body.deadline !== "string" ||
      typeof body.signature !== "string" ||
      !isHex(body.signature)
    )
      throw new Error("Receipt request is invalid.");
    const input = {
      address: address(body.address),
      to: body.to,
      transactionHash: hash(body.transactionHash),
      logIndex: body.logIndex,
      deadline: body.deadline,
      signature: body.signature
    };
    // The field checks run before the signature precheck, so an invalid email or log index gets its own message whatever the signature.
    requireReceiptFields(input);
    const { context, client } = await serverWorkflow(async signed => {
      if (
        !(await authorizedRequest(
          input.address,
          input.deadline,
          input.signature,
          receiptAuthorizationMessage(input, signed.context),
          Date.now(),
          precheckVerifier
        ))
      )
        throw new Error("Receipt authorization was refused.");
    });
    const transportIdentity = createHash("sha256").update(key).digest("hex");
    const result = await deliverPurchaseReceipt(
      activeStore(),
      input,
      context,
      client,
      resendSender(key),
      from,
      transportIdentity,
      Date.now(),
      signatureVerifier(client)
    );
    return json({ ok: true, ...result });
  } catch (error) {
    // Do not expose RPC/provider URLs, headers or upstream error bodies.
    const safe =
      error instanceof Error &&
      /^(A valid|A purchase|A finalized|Receipt |Request authorization|Persistent Redis|Store )/.test(error.message);
    return fail(new Error(safe ? (error as Error).message : "Receipt request could not be completed."));
  }
}
import { createHash } from "node:crypto";
