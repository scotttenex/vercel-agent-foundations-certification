import { randomUUID } from "node:crypto";
import { getHookByToken, getRun, resumeHook } from "workflow/api";
import { readAdminIdentity } from "./admin-auth";
import {
  adminSessionKey, AdminSessionError, claimAdminWake, releaseAdminWake,
  type AdminSession, type AdminTurn,
} from "./admin-session";
import { hash } from "./shopping-session";

// Workflow SDK reads/resumes cannot be cancelled. Stop waiting at the deadline,
// and gate every later side effect so a late reply cannot begin new work.
function within<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function wakeAdminRun(session: AdminSession, turn: AdminTurn, canWake?: () => Promise<boolean>) {
  if (!turn.runId || session.activeMessageId !== turn.messageId) return;
  const runId = turn.runId;
  const context = { id: session.id, authId: session.authId, ownerHash: session.ownerHash,
    messageId: turn.messageId, assistantId: turn.assistantId };
  const claimId = randomUUID();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("Recovery deadline exceeded.")), 10000);
  let claiming: Promise<string | false> | undefined;
  let dispatched = false;
  const allowed = async () => {
    deadline.signal.throwIfAborted();
    if (Date.now() >= session.expiresAt) return false;
    if (canWake) {
      const active = await canWake();
      deadline.signal.throwIfAborted();
      if (!active) return false;
    }
    await readAdminIdentity(session.authId, session.ownerHash, deadline.signal);
    deadline.signal.throwIfAborted();
    if (Date.now() >= session.expiresAt) return false;
    if (!canWake) return true;
    const active = await canWake();
    deadline.signal.throwIfAborted();
    return active;
  };
  try {
    await within((async () => {
      const run = getRun(runId);
      const status = await run.status;
      deadline.signal.throwIfAborted();
      if (status !== "pending") return;
      const createdAt = await run.createdAt;
      deadline.signal.throwIfAborted();
      if (Date.now() - createdAt.getTime() < 60000) return;
      if (!await allowed()) return;
      const hook = await getHookByToken(`admin:${hash(`${adminSessionKey(context)}:${turn.messageId}`)}`);
      deadline.signal.throwIfAborted();
      if (hook.runId !== runId) throw new AdminSessionError(404);
      if (!await allowed()) return;
      claiming = claimAdminWake(context, runId, claimId, deadline.signal);
      const claimed = await claiming;
      deadline.signal.throwIfAborted();
      if (!claimed || !await allowed()) return;
      const currentStatus = await run.status;
      deadline.signal.throwIfAborted();
      if (currentStatus !== "pending" || !await allowed()) return;
      // No await between the final deadline check and dispatch.
      deadline.signal.throwIfAborted();
      dispatched = true;
      await resumeHook(hook, { type: "admin-admission-recovery" });
    })(), deadline.signal);
  } finally {
    clearTimeout(timer);
    deadline.abort();
    if (claiming && !dispatched) {
      const cleanup = new AbortController();
      const cleanupTimer = setTimeout(() => cleanup.abort(), 10000);
      try {
        // Settle the original write first: releasing before a delayed commit
        // could leave an unused claim behind. Failures may still have committed.
        await within(claiming.catch(() => {}), cleanup.signal);
        await within(releaseAdminWake(context, runId, claimId, cleanup.signal), cleanup.signal);
      } catch {
        // Exact-ID cleanup is best effort; the existing throttle bounds failure.
      } finally { clearTimeout(cleanupTimer); cleanup.abort(); }
    }
  }
}
