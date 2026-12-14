import { getHookByToken, getRun, start } from "workflow/api";
import { HookConflictError, WorkflowRunNotFoundError, RunExpiredError } from "workflow/errors";
import { safeValidateUIMessages } from "ai";
import type { ShoppingUIMessage } from "./agent";
import { chatFlow } from "./workflows/chat-flow";
import { attachRun, readSession, hash, sessionKey, ShoppingSessionError, type ShoppingSession, type ShoppingTurn } from "./shopping-session";
import { finalizeShoppingTurn } from "./shopping-completion";
import { shoppingRequestSchema } from "./shopping-contract";
import { shoppingTools } from "./tools";

export async function ensureShoppingRun(session: ShoppingSession, turn: ShoppingTurn) {
  if (turn.runId) return getRun(turn.runId);
  // Hash the storage namespace as well: independent environments must never
  // share an admission token, even when message IDs happen to match.
  const token = `shopping:${hash(`${sessionKey(session.id)}:${turn.messageId}`)}`;
  const history = shoppingRequestSchema.safeParse({ id: session.id, messages: session.messages.slice(0, turn.historyCount) });
  if (!history.success) throw new ShoppingSessionError(400, "This conversation cannot continue. Please start a new chat.");
  const validated = await safeValidateUIMessages<ShoppingUIMessage>({ messages: history.data.messages, tools: shoppingTools });
  if (!validated.success) throw new ShoppingSessionError(400, "This conversation cannot continue. Please start a new chat.");
  let runId: string;
  try {
    const run = await start(chatFlow, [validated.data, {
      id: session.id, ownerHash: session.ownerHash, messageId: turn.messageId, assistantId: turn.assistantId,
    }], { hook: { token, minRetention: "2 days" } });
    runId = run.runId;
  } catch (error) {
    if (HookConflictError.is(error) && error.conflictingRunId) runId = error.conflictingRunId;
    else {
      // An ambiguous HTTP outcome can still have admitted the original run.
      try { runId = (await getHookByToken(token)).runId; }
      catch { throw error; }
    }
  }
  await attachRun(session.id, session.ownerHash, turn.messageId, runId);
  console.info("[shopping.chat.accepted]", { runId, messageId: turn.messageId });
  return getRun(runId);
}

export async function reconcileShoppingSession(session: ShoppingSession) {
  if (!session.activeMessageId) return session;
  const turn = session.turns[session.activeMessageId];
  const run = await ensureShoppingRun(session, turn);
  let status: Awaited<typeof run.status>;
  try { status = await run.status; }
  catch (error) {
    if (WorkflowRunNotFoundError.is(error) || RunExpiredError.is(error)) throw new ShoppingSessionError(404, "Conversation not found or expired.");
    throw error;
  }
  if (["completed", "failed", "cancelled"].includes(status)) {
    await finalizeShoppingTurn({ id: session.id, ownerHash: session.ownerHash, messageId: turn.messageId, assistantId: turn.assistantId, runId: run.runId }, status !== "completed");
  }
  return readSession(session.id, session.ownerHash);
}
