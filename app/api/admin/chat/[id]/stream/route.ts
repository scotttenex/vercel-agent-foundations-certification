import { createUIMessageStreamResponse } from "ai";
import { after } from "next/server";
import { getRun } from "workflow/api";
import { adminError, authorizeAdminRequest, ownedAdminSession, revalidateAdminIdentity } from "@/lib/admin-request";
import { createAdminRunStream } from "@/lib/admin-run-stream";
import { ensureAdminRun } from "@/lib/admin-runs";
import { AdminSessionError } from "@/lib/admin-session";

export const maxDuration = 300;

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const owner = await authorizeAdminRequest(request);
    const query = new URL(request.url).searchParams;
    const cursor = query.get("startIndex") ?? "0";
    if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) throw new AdminSessionError(400);
    const session = await ownedAdminSession(owner, query.get("id"));
    const { id: runId } = await params;
    const turn = Object.values(session.turns).find(turn => turn.runId === runId);
    if (!runId || !turn) throw new AdminSessionError(404);
    const admission = session.activeMessageId === turn.messageId ? ensureAdminRun(session, turn) : Promise.resolve(getRun(runId));
    after(() => admission.then(() => {}, () => {}));
    const run = await admission;
    if (!await run.exists) throw new AdminSessionError(404);
    await revalidateAdminIdentity(owner);
    const { stream, settled } = createAdminRunStream(session, turn, run, Number(cursor), request.signal);
    after(settled);
    return createUIMessageStreamResponse({
      stream,
      headers: { "x-workflow-run-id": runId, "x-admin-revision": String(session.revision), "Cache-Control": "no-store" },
    });
  } catch (error) { return adminError(error); }
}

// Next would otherwise run GET without consuming or cancelling its reader.
export function HEAD() {
  return new Response(null, { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } });
}
