import { z } from "zod";
import { adminError, authorizeAdminRequest, ownedAdminSession, revalidateAdminIdentity } from "@/lib/admin-request";
import { AdminSessionError } from "@/lib/admin-session";
import { getAdminOperationRead, getAnalysisResult } from "@/lib/admin-sandbox";
import { adminAnalysisPageSchema, adminOperationStatusSchema, getAnalysisResultOutputSchema } from "@/lib/admin-sandbox-contract";

const querySchema = z.strictObject({
  id: z.uuid(),
  assistantId: z.uuid(),
  toolCallId: z.string().min(1).max(256).regex(/^[^\s\p{Cc}\p{Cf}]+$/u),
  page: z.string().regex(/^[1-9][0-9]?$/).transform(Number).pipe(adminAnalysisPageSchema).optional(),
});

// Strip internal fields and deliver report rows only through the bounded page reader.
const publicOperationSchema = z.object(adminOperationStatusSchema.omit({ report: true }).shape);

export async function GET(request: Request) {
  try {
    const owner = await authorizeAdminRequest(request);
    const { search, searchParams } = new URL(request.url);
    if (search.length > 2048) throw new AdminSessionError(400);
    const params = Object.fromEntries(searchParams);
    const query = querySchema.safeParse(params);
    if (!query.success || Object.keys(params).length !== searchParams.size) throw new AdminSessionError(400);
    const { id, assistantId, toolCallId, page } = query.data;
    const session = await ownedAdminSession(owner, id);
    const turn = Object.values(session.turns).find(item => item.assistantId === assistantId);
    if (!turn) throw new AdminSessionError(404);

    const context = {
      id: session.id, authId: session.authId, ownerHash: session.ownerHash,
      messageId: turn.messageId, assistantId: turn.assistantId, runId: turn.runId,
    };
    const canonicalTerminal = turn.state === "completed" || turn.state === "failed";
    const read = context.runId ? await getAdminOperationRead(context, assistantId, toolCallId, canonicalTerminal) : undefined;
    const record = read?.operation;
    const operation = record ? publicOperationSchema.parse(record.report ? { ...record, stdout: "" } : record) : null;
    if (operation && (operation.assistantId !== assistantId || operation.toolCallId !== toolCallId)) {
      throw new AdminSessionError(404);
    }
    const analysis = page !== undefined && operation?.status === "completed" && record?.report
      ? getAnalysisResultOutputSchema.parse(await getAnalysisResult(context, { assistantId, toolCallId, page }))
      : undefined;
    if (analysis?.status === "historical" && (analysis.assistantId !== assistantId || analysis.toolCallId !== toolCallId ||
        analysis.operationId !== operation?.operationId || analysis.page !== page)) {
      throw new AdminSessionError(404);
    }
    if (analysis?.status === "unavailable" && analysis.page !== undefined && analysis.page !== page) {
      throw new AdminSessionError(404);
    }

    await revalidateAdminIdentity(owner);
    const headers = new Headers({ "Cache-Control": "no-store" });
    // Absence is conclusive only after the owned ledger read succeeds. A receipt or
    // matching unresolved claim takes precedence over the canonical turn state.
    headers.set("X-Admin-Operation-Lifecycle", (read?.terminal ?? canonicalTerminal) ? "terminal" : "pending");
    return Response.json({ operation, analysis }, { headers });
  } catch (error) {
    return adminError(error);
  }
}
