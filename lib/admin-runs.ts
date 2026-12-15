import { getHookByToken, getRun, resumeHook, start } from "workflow/api";
import { HookConflictError, HookNotFoundError } from "workflow/errors";
import { adminChatFlow } from "./workflows/admin-chat-flow";
import { finalizeAdminTurn } from "./admin-completion";
import { prepareAdminHistory } from "./admin-history";
import {
  adminSessionKey, AdminSessionError, attachAdminRun, claimAdminWake, failUnadmittedAdminTurn,
  readAdminSession, releaseAdminWake, type AdminSession, type AdminTurn, type AdminTurnContext,
} from "./admin-session";
import { hash } from "./shopping-session";

function turnContext(session: AdminSession, turn: AdminTurn): AdminTurnContext {
  return {
    id: session.id, authId: session.authId, ownerHash: session.ownerHash,
    messageId: turn.messageId, assistantId: turn.assistantId,
  };
}

export async function ensureAdminRun(session: AdminSession, turn: AdminTurn, canWake?: () => Promise<boolean>) {
  const context = turnContext(session, turn);
  const token = `admin:${hash(`${adminSessionKey(context)}:${turn.messageId}`)}`;
  if (turn.runId) {
    // Missing attached runs are never replaced. Only wake the original owner.
    const run = getRun(turn.runId);
    if (!await run.exists) throw new AdminSessionError(404);
    if (await run.status === "pending" && Date.now() - (await run.createdAt).getTime() >= 60000) {
      const hook = await getHookByToken(token);
      if (hook.runId !== turn.runId) throw new AdminSessionError(404);
      // Polling readers can close while hook/claim I/O is in flight. Admission
      // callers omit this guard so accepted work still survives disconnects.
      if (canWake && !await canWake()) return run;
      const claimId = await claimAdminWake(context, turn.runId);
      if (claimId) {
        if (canWake && !await canWake()) await releaseAdminWake(context, turn.runId, claimId);
        else await resumeHook(hook, { type: "admin-admission-recovery" });
      }
    }
    return run;
  }
  if (session.activeMessageId !== turn.messageId || turn.state !== "starting") throw new AdminSessionError(409);
  const owner = { id: session.authId, ownerHash: session.ownerHash };
  let history;
  try { history = await prepareAdminHistory(owner, session.messages.slice(0, turn.historyCount)); }
  catch (error) {
    if (error instanceof AdminSessionError && error.status === 400) {
      // Release a corrupt reservation only if no admission owns the token.
      try { await getHookByToken(token); }
      catch (lookupError) {
        if (!HookNotFoundError.is(lookupError)) throw lookupError;
        await failUnadmittedAdminTurn(context);
      }
    }
    throw error;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let runId: string;
    try {
      const run = await start(adminChatFlow, [history, context], { hook: { token, minRetention: "2 days" } });
      runId = run.runId;
    } catch (error) {
      if (HookConflictError.is(error) && error.conflictingRunId) runId = error.conflictingRunId;
      else {
        try { runId = (await getHookByToken(token)).runId; }
        catch { throw error; }
      }
    }
    if (!await getRun(runId).exists) {
      // A pending candidate may never materialize. Only the SDK's release
      // of its hook permits another attempt with this same admission token.
      try { await resumeHook(token, { type: "admin-admission-recovery" }); }
      catch (error) {
        if (HookNotFoundError.is(error) && attempt === 0) continue;
        throw new AdminSessionError(503);
      }
      if (!await getRun(runId).exists) throw new AdminSessionError(503);
    }
    await attachAdminRun(context, runId);
    return getRun(runId);
  }
  throw new AdminSessionError(503);
}

export async function reconcileAdminSession(session: AdminSession) {
  if (!session.activeMessageId) return session;
  const turn = session.turns[session.activeMessageId];
  let run;
  try { run = await ensureAdminRun(session, turn); }
  catch (error) {
    if (error instanceof AdminSessionError && error.status === 400) {
      const repaired = await readAdminSession(session);
      if (!repaired.activeMessageId) return repaired;
    }
    throw error;
  }
  const status = await run.status;
  if (["completed", "failed", "cancelled"].includes(status)) {
    await finalizeAdminTurn({ ...turnContext(session, turn), runId: run.runId }, status !== "completed");
  }
  return readAdminSession(session);
}
