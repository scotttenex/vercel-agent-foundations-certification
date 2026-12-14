import { getHookByToken, getRun, resumeHook, start } from "workflow/api";
import { HookConflictError, HookNotFoundError, WorkflowRunNotFoundError, RunExpiredError } from "workflow/errors";
import { chatFlow } from "./workflows/chat-flow";
import { attachRun, failUnadmittedTurn, readSession, hash, sessionKey, ShoppingSessionError, type ShoppingSession, type ShoppingTurn } from "./shopping-session";
import { finalizeShoppingTurn } from "./shopping-completion";
import { prepareShoppingHistory } from "./shopping-history";

export async function ensureShoppingRun(session: ShoppingSession, turn: ShoppingTurn) {
  // Admission identity is shared by retries, but never across environments.
  const token = `shopping:${hash(`${sessionKey(session.id)}:${turn.messageId}`)}`;
  let previousRunId: string | undefined;
  if (turn.runId) {
    const existing = getRun(turn.runId);
    if (await existing.exists) {
      if (await existing.status !== "pending" || Date.now() - (await existing.createdAt).getTime() <= 60000) return existing;
      // Same-token start wakes a stale pending owner without admitting a second run.
    } else {
      if (session.activeMessageId !== turn.messageId || !["starting", "running"].includes(turn.state)) {
        throw new ShoppingSessionError(404, "Conversation not found or expired.");
      }
      // Earlier versions could attach a candidate before it became a run.
      // Only the SDK can decide whether that candidate may still materialize.
      let owner;
      try { owner = await getHookByToken(token); }
      catch (error) { if (!HookNotFoundError.is(error)) throw error; }
      if (owner?.runId === turn.runId) {
        try { await resumeHook(token, { type: "shopping-admission-recovery" }); }
        catch (error) {
          if (!HookNotFoundError.is(error)) throw new ShoppingSessionError(503, "Shopping chat is starting. Reconnect to try again.");
          previousRunId = turn.runId;
        }
        if (!previousRunId) {
          if (!await getRun(turn.runId).exists) throw new ShoppingSessionError(503, "Shopping chat is starting. Reconnect to try again.");
          return getRun(turn.runId);
        }
      } else {
        // A free token or a different owner proves the old candidate was released.
        previousRunId = turn.runId;
      }
    }
  }
  let history;
  try { history = await prepareShoppingHistory(session.id, session.messages.slice(0, turn.historyCount)); }
  catch (error) {
    if (error instanceof ShoppingSessionError && error.status === 400 && !turn.runId) {
      // A legacy reservation can fail validation before ever reaching start.
      // Do not clear it if an ambiguous admission already owns its token.
      try { await getHookByToken(token); }
      catch (lookupError) {
        if (!HookNotFoundError.is(lookupError)) throw lookupError;
        await failUnadmittedTurn(session.id, session.ownerHash, turn.messageId);
      }
    }
    throw error;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let runId: string;
    try {
      const run = await start(chatFlow, [history, {
        id: session.id, ownerHash: session.ownerHash, messageId: turn.messageId, assistantId: turn.assistantId,
      }], { hook: { token, minRetention: "2 days" } });
      runId = run.runId;
    } catch (error) {
      if (HookConflictError.is(error) && error.conflictingRunId) runId = error.conflictingRunId;
      else {
        try { runId = (await getHookByToken(token)).runId; }
        catch { throw error; }
      }
    }
    const run = getRun(runId);
    if (!await run.exists) {
      // An admitted candidate can precede creation of the run. The SDK waits
      // for that decision or releases a candidate which cannot materialize.
      try { await resumeHook(token, { type: "shopping-admission-recovery" }); }
      catch (error) {
        if (HookNotFoundError.is(error) && attempt === 0) continue;
        throw new ShoppingSessionError(503, "Shopping chat is starting. Reconnect to try again.");
      }
      if (!await getRun(runId).exists) throw new ShoppingSessionError(503, "Shopping chat is starting. Reconnect to try again.");
    }
    await attachRun(session.id, session.ownerHash, turn.messageId, runId, previousRunId);
    console.info("[shopping.chat.accepted]", { runId, messageId: turn.messageId });
    return getRun(runId);
  }
  throw new ShoppingSessionError(503, "Shopping chat is starting. Reconnect to try again.");
}

export async function reconcileShoppingSession(session: ShoppingSession) {
  if (!session.activeMessageId) return session;
  const turn = session.turns[session.activeMessageId];
  let run;
  try { run = await ensureShoppingRun(session, turn); }
  catch (error) {
    if (WorkflowRunNotFoundError.is(error) || RunExpiredError.is(error)) throw new ShoppingSessionError(404, "Conversation not found or expired.");
    if (error instanceof ShoppingSessionError && error.status === 400) {
      const repaired = await readSession(session.id, session.ownerHash);
      if (!repaired.activeMessageId) return repaired;
    }
    throw error;
  }
  const status = await run.status;
  if (["completed", "failed", "cancelled"].includes(status)) {
    await finalizeShoppingTurn({ id: session.id, ownerHash: session.ownerHash, messageId: turn.messageId, assistantId: turn.assistantId, runId: run.runId }, status !== "completed");
  }
  return readSession(session.id, session.ownerHash);
}
