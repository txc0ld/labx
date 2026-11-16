import { createHash } from "node:crypto";
import { workflowRequestBody } from "@/lib/chain/request-body";
import { refuseUnsigned, serverWorkflow, signatureVerifier } from "@/lib/chain/server";
import { parseEnvelope } from "@/lib/workflow-records";
import { parseRecordsInput, previousReceiptStatus, privateRecords } from "@/lib/private-records";
import { activeStore } from "@/lib/store";
import { workflowFailure, type WorkflowStage } from "@/lib/workflow-failure";
export async function POST(request: Request) {
  let stage: WorkflowStage = "request";
  try {
    const body = parseEnvelope(await workflowRequestBody(request)),
      input = parseRecordsInput(body.input);
    stage = "deployment";
    const { context, client } = await serverWorkflow(refuseUnsigned("private records", { ...body, input }));
    stage = "records";
    const mailKey = process.env.RESEND_API_KEY;
    const records = await privateRecords(
      activeStore(),
      { ...body, input },
      context,
      signatureVerifier(client),
      mailKey ? createHash("sha256").update(mailKey).digest("hex") : null
    );
    return Response.json(
      { ok: true, agreements: records.agreements, receipts: records.receipts.map(row => ({ ...row, status: previousReceiptStatus(row) })) },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    return workflowFailure("records", stage, error, {
      invalid: "The records request was invalid.",
      refused: "Private records could not be verified for this wallet.",
      unavailable: "Private records couldn't be loaded right now. Try again in a minute."
    });
  }
}
