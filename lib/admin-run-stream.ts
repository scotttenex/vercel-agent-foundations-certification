import type { UIMessageChunk } from "ai";
import type { getRun } from "workflow/api";
import { RunExpiredError, WorkflowRunNotFoundError } from "workflow/errors";
import { readAdminIdentity } from "./admin-auth";
import { createAdminReplayStream, RESPONSE_ERROR } from "./admin-http";
import { ensureAdminRun } from "./admin-runs";
import { AdminSessionError, type AdminSession, type AdminTurn } from "./admin-session";

export function createAdminRunStream(session: AdminSession, turn: AdminTurn, run: ReturnType<typeof getRun>, startIndex = 0, signal?: AbortSignal) {
  if (signal?.aborted) {
    return { stream: new ReadableStream<UIMessageChunk>({ start(controller) { controller.close(); } }), settled: () => Promise.resolve() };
  }
  // Avoid the uncancellable Run.returnValue poll on a short-lived connection.
  const completion = Promise.withResolvers<void>();
  const reader = createAdminReplayStream({
    readable: run.getReadable({ startIndex: 0 }), returnValue: completion.promise,
  }, turn.assistantId, startIndex).getReader();
  let stopped = false;
  let terminal = false;
  let createdAt: number | undefined;
  let nextCheck = Date.now() + 5000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> = Promise.resolve();
  let abort: () => void;

  function stop() {
    stopped = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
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
      const check = async () => {
        try {
          if (Date.now() >= session.expiresAt) return abort();
          const checkOwner = Date.now() >= nextCheck;
          if (checkOwner) {
            nextCheck = Date.now() + 5000;
            try { await readAdminIdentity(session.authId, session.ownerHash); }
            catch { return abort(); }
            if (stopped) return;
          }
          // A completed run can still have a slow persisted tail. Continue
          // checking ownership until the replay reader itself closes.
          if (terminal) return;
          const status = await run.status;
          if (stopped) return;
          if (["completed", "failed", "cancelled"].includes(status)) {
            terminal = true;
            if (status === "completed") completion.resolve();
            else completion.reject(new Error(RESPONSE_ERROR));
          } else if (status === "pending" && checkOwner) {
            createdAt ??= (await run.createdAt).getTime();
            if (!stopped && Date.now() - createdAt >= 60000) {
              await ensureAdminRun(session, { ...turn, runId: run.runId });
            }
          }
        } catch (error) {
          if (!stopped && (WorkflowRunNotFoundError.is(error) || RunExpiredError.is(error)
            || (error instanceof AdminSessionError && error.status === 404))) {
            terminal = true;
            completion.reject(new Error(RESPONSE_ERROR));
          }
          // Transient status errors retry while the browser is connected.
        } finally {
          if (!stopped) timer = setTimeout(() => { inFlight = check(); }, 1000);
        }
      };
      inFlight = check();
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (stopped) return;
        if (Date.now() >= session.expiresAt) return abort();
        if (next.done) { stop(); controller.close(); }
        else controller.enqueue(next.value);
      } catch {
        if (!stopped) { stop(); controller.error(new Error(RESPONSE_ERROR)); }
      }
    },
    cancel() {
      stop();
      return reader.cancel().catch(() => {});
    },
  });
  return { stream, settled: () => inFlight };
}
