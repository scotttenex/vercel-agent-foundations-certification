import { createUIMessageStreamResponse } from "ai";
import { getRun } from "workflow/api";
import { after } from "next/server";
import { createShoppingRunStream } from "@/lib/shopping-run-stream";
import { ShoppingSessionError } from "@/lib/shopping-session";
import { checkShoppingOrigin, ownedShoppingSession, shoppingError } from "@/lib/shopping-request";
import { ensureShoppingRun } from "@/lib/shopping-runs";

export const maxDuration = 300;
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    checkShoppingOrigin(request);
    const url = new URL(request.url);
    const cursor = url.searchParams.get("startIndex") ?? "0";
    if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) throw new ShoppingSessionError(400, "Send a valid stream position.");
    const conversation = url.searchParams.get("id");
    if (!conversation) throw new ShoppingSessionError(404, "Conversation not found or expired.");
    const session = await ownedShoppingSession(conversation);
    const { id: runId } = await params;
    const turn = Object.values(session.turns).find(turn => turn.runId === runId);
    if (!turn) throw new ShoppingSessionError(404, "Conversation not found or expired.");
    const admission = session.activeMessageId === turn.messageId ? ensureShoppingRun(session, turn) : Promise.resolve(getRun(runId));
    after(() => admission.then(() => {}, () => {}));
    const run = await admission;
    if (!(await run.exists)) throw new ShoppingSessionError(404, "Conversation not found or expired.");
    const { stream, settled } = createShoppingRunStream(session, turn, run, Number(cursor), request.signal);
    after(settled);
    return createUIMessageStreamResponse({ stream, headers: { "x-workflow-run-id": runId, "Cache-Control": "no-store" } });
  } catch (error) { return shoppingError(error); }
}

// Next otherwise delegates HEAD to GET without consuming/cancelling its body.
export function HEAD() {
  return new Response(null, { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } });
}
