import type { getRun } from "workflow/api";
import { RunExpiredError, WorkflowRunNotFoundError } from "workflow/errors";
import type { UIMessageChunk } from "ai";
import { createShoppingReplayStream, RESPONSE_ERROR } from "./shopping-http";
import { ensureShoppingRun } from "./shopping-runs";
import { ShoppingSessionError, type ShoppingSession, type ShoppingTurn } from "./shopping-session";

export function createShoppingRunStream(session: ShoppingSession, turn: ShoppingTurn, run: ReturnType<typeof getRun>, startIndex = 0, signal?: AbortSignal) {
  if (signal?.aborted) {
    return { stream: new ReadableStream<UIMessageChunk>({ start(controller) { controller.close(); } }), settled: () => Promise.resolve() };
  }
  // Run.returnValue starts an independent SDK poll which cannot be cancelled.
  // Observe terminal status here so closing this reader also stops its I/O.
  const completion = Promise.withResolvers<void>();
  const reader = createShoppingReplayStream({
    readable: run.getReadable({ startIndex: 0 }), returnValue: completion.promise,
  }, turn.assistantId, startIndex).getReader();
  let stopped = false;
  let monitoring = true;
  let createdAt: number | undefined;
  let nextWakeCheck = Date.now() + 5000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> = Promise.resolve();
  let abort: () => void;

  function stopMonitoring() {
    monitoring = false;
    clearTimeout(timer);
  }
  function stop() {
    stopped = true;
    stopMonitoring();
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
          const status = await run.status;
          if (stopped) return;
          if (["completed", "failed", "cancelled"].includes(status)) {
            stopMonitoring();
            if (status === "completed") completion.resolve();
            else completion.reject(new Error(RESPONSE_ERROR));
            return;
          }
          if (status === "pending" && Date.now() >= nextWakeCheck) {
            nextWakeCheck = Date.now() + 5000;
            createdAt ??= (await run.createdAt).getTime();
            if (!stopped && Date.now() - createdAt >= 60000) {
              // Redis supplies the shared throttle; age alone never proves a
              // previous wake happened, including during a slow admission.
              await ensureShoppingRun(session, { ...turn, runId: run.runId });
            }
          }
        } catch (error) {
          if (!stopped && (WorkflowRunNotFoundError.is(error) || RunExpiredError.is(error)
            || (error instanceof ShoppingSessionError && error.status === 404))) {
            stopMonitoring();
            completion.reject(new Error(RESPONSE_ERROR));
          }
          // Transient reads retry while connected. after() retains an in-flight
          // wake when this reader leaves; it never keeps a polling loop alive.
        } finally {
          if (monitoring && !stopped) timer = setTimeout(() => { inFlight = check(); }, 1000);
        }
      };
      inFlight = check();
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (stopped) return;
        if (next.done) { stop(); controller.close(); }
        else controller.enqueue(next.value);
      } catch (error) {
        if (!stopped) { stop(); controller.error(error); }
      }
    },
    cancel() {
      stop();
      return reader.cancel().catch(() => {});
    },
  });
  return { stream, settled: () => inFlight };
}
