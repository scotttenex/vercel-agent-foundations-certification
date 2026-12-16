import type { UIMessageChunk } from "ai";
import type { getRun } from "workflow/api";
import { RunExpiredError, WorkflowRunNotFoundError } from "workflow/errors";
import { readAdminIdentity } from "./admin-auth";
import { createAdminReplayStream, RESPONSE_ERROR } from "./admin-http";
import { wakeAdminRun } from "./admin-wake";
import { AdminSessionError, type AdminSession, type AdminTurn } from "./admin-session";

export function createAdminRunStream(session: AdminSession, turn: AdminTurn, run: ReturnType<typeof getRun>, startIndex = 0, signal?: AbortSignal) {
  if (signal?.aborted) {
    return { stream: new ReadableStream<UIMessageChunk>({ start(controller) { controller.close(); } }), settled: () => Promise.resolve() };
  }
  // Avoid the uncancellable Run.returnValue poll on a short-lived connection.
  const completion = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const reader = createAdminReplayStream({
    readable: run.getReadable({ startIndex: 0 }), returnValue: completion.promise,
  }, turn.assistantId, startIndex).getReader();
  let stopped = false;
  let terminal = false;
  let waking = false;
  const wakeTasks = new Set<Promise<void>>();
  let authorizedUntil = 0;
  let authorization: Promise<boolean> | undefined;
  let nextWake = Date.now() + 5000;
  let authTimer: ReturnType<typeof setTimeout> | undefined;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void;

  function stop() {
    stopped = true;
    clearTimeout(authTimer);
    clearTimeout(statusTimer);
    clearTimeout(expiryTimer);
    signal?.removeEventListener("abort", abort);
    closed.resolve();
  }

  // Both the heartbeat and delivery gate share one check. Workflow status and
  // wake operations cannot delay it, and an overdue check cannot release data.
  function authorize(): Promise<boolean> {
    if (stopped) return Promise.resolve(false);
    if (Date.now() >= session.expiresAt) { abort(); return Promise.resolve(false); }
    if (authorization) return authorization;
    if (Date.now() < authorizedUntil) return Promise.resolve(true);
    authorization = (async () => {
      try {
        while (!stopped) {
          const identity = await readAdminIdentity(session.authId, session.ownerHash);
          if (stopped) return false;
          authorizedUntil = Math.min(identity.expiresAt, session.expiresAt, identity.verifiedAt + 5000);
          if (Date.now() >= session.expiresAt) { abort(); return false; }
          // A delayed reply can contain a pre-logout snapshot. Refresh it while
          // delivery stays gated instead of granting it another five seconds.
          if (Date.now() >= authorizedUntil) continue;
          clearTimeout(authTimer);
          authTimer = setTimeout(function recheck() {
            if (stopped) return;
            // Node timers can fire just before the wall-clock deadline.
            const remaining = authorizedUntil - Date.now();
            if (remaining > 0) authTimer = setTimeout(recheck, remaining);
            else void authorize();
          }, authorizedUntil - Date.now());
          return true;
        }
        return false;
      } catch { abort(); return false; }
      finally { authorization = undefined; }
    })();
    return authorization;
  }

  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      abort = () => {
        if (stopped) return;
        stop();
        controller.close();
        void reader.cancel().catch(() => {});
      };
      signal?.addEventListener("abort", abort, { once: true });
      expiryTimer = setTimeout(abort, Math.max(0, session.expiresAt - Date.now()));
      void authorize();
      const failMissingRun = (error: unknown) => {
        if (!stopped && !terminal && (WorkflowRunNotFoundError.is(error) || RunExpiredError.is(error)
          || (error instanceof AdminSessionError && error.status === 404))) {
          terminal = true;
          completion.reject(new Error(RESPONSE_ERROR));
        }
      };
      const wake = async () => {
        waking = true;
        try {
          const canWake = async () => !terminal && !stopped && await authorize() && !stopped && !terminal;
          await wakeAdminRun(session, { ...turn, runId: run.runId }, canWake);
        } catch (error) {
          failMissingRun(error);
          // Transient wake failures retry without suspending status polling.
        } finally { waking = false; }
      };
      const launchWake = () => {
        const task = wake();
        wakeTasks.add(task);
        void task.finally(() => wakeTasks.delete(task));
      };
      const checkStatus = async () => {
        try {
          const status = await run.status;
          if (stopped || terminal) return;
          if (["completed", "failed", "cancelled"].includes(status)) {
            terminal = true;
            if (status === "completed") completion.resolve();
            else completion.reject(new Error(RESPONSE_ERROR));
          } else if (status === "pending" && !waking && Date.now() >= nextWake) {
            nextWake = Date.now() + 5000;
            launchWake();
          }
        } catch (error) {
          failMissingRun(error);
          // Transient status errors retry while the browser is connected.
        } finally {
          if (!stopped && !terminal) statusTimer = setTimeout(() => { void checkStatus(); }, 1000);
        }
      };
      launchWake();
      void checkStatus();
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (!await authorize() || stopped) return;
        if (next.done) { stop(); controller.close(); }
        else controller.enqueue(next.value);
      } catch {
        if (!stopped) {
          stop();
          controller.error(new Error(RESPONSE_ERROR));
          void reader.cancel().catch(() => {});
        }
      }
    },
    cancel() {
      stop();
      void reader.cancel().catch(() => {});
    },
  });
  // Keep bounded wake/claim cleanup alive after the reader closes. Status and
  // authorization reads remain independent and cannot hold this lifetime open.
  return { stream, settled: async () => { await closed.promise; await Promise.all(wakeTasks); } };
}
