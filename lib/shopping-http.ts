import { createModelCallToUIChunkTransform, type ModelCallStreamPart } from "@ai-sdk/workflow";
import type { UIMessageChunk } from "ai";

export const RESPONSE_ERROR = "I couldn't finish that response. Please try again.";
const MAX_RAW_PARTS = 100_000;
type ShoppingReadable = ReadableStream<ModelCallStreamPart> & { getTailIndex?: () => Promise<number> };

export class ShoppingStreamMissingTailError extends Error {}

export class ShoppingStreamOverflowError extends Error {}

function checkedCount(count: number) {
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid response stream length.");
  return count;
}

function checkLimit(count: number) {
  if (count > MAX_RAW_PARTS) throw new ShoppingStreamOverflowError("Response stream exceeded its limit.");
}

// A terminal workflow can leave its writable open. Read exactly the persisted
// tail instead of relying on EOF or discarding chunks when the run fails.
export function shoppingSnapshot(readable: ShoppingReadable, count: number, policy?: {
  deadline: number;
  timeoutError: () => Error;
}) {
  let remaining = checkedCount(count);
  checkLimit(remaining);
  const reader = readable.getReader();
  const timeoutError = policy?.timeoutError ?? (() => new Error("Response stream timed out."));
  return new ReadableStream<ModelCallStreamPart>({
    async pull(controller) {
      if (!remaining) {
        controller.close();
        void reader.cancel().catch(() => {});
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const wait = policy ? policy.deadline - Date.now() : 5000;
        if (wait <= 0) throw timeoutError();
        const result = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeoutError()), wait); }),
        ]);
        if (policy && Date.now() >= policy.deadline) throw timeoutError();
        if (result.done) throw new ShoppingStreamMissingTailError("Response stream ended before its persisted tail.");
        remaining--;
        controller.enqueue(result.value);
      } catch (error) {
        controller.error(error);
        void reader.cancel().catch(() => {});
      } finally { clearTimeout(timer); }
    },
    cancel() { return reader.cancel().catch(() => {}); },
  });
}

function terminalAwareStream(readable: ShoppingReadable, completed: Promise<boolean>, overflow: () => void) {
  const reader = readable.getReader();
  let consumed = 0;
  let tail: number | undefined;
  let reading = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let boundary: Promise<void>;

  function stop() {
    stopped = true;
    clearTimeout(timer);
    return reader.cancel().catch(() => {});
  }

  function fail(controller: ReadableStreamDefaultController<ModelCallStreamPart>, error: unknown) {
    if (stopped) return;
    controller.error(error);
    void stop();
  }

  function endOverflow(controller: ReadableStreamDefaultController<ModelCallStreamPart>) {
    // Close normally so the SDK drains every UI chunk produced by the bounded
    // prefix (a retry commit can emit a batch). Report overflow after its flush.
    overflow();
    controller.close();
    void stop();
  }

  // Apply a known tail only when the next raw part is requested. An oversized
  // tail proves overflow once the transform has received the entire prefix.
  function guardRead(controller: ReadableStreamDefaultController<ModelCallStreamPart>) {
    if (tail === undefined) return;
    if (consumed === MAX_RAW_PARTS && tail > MAX_RAW_PARTS) return endOverflow(controller);
    if (consumed >= tail) {
      controller.close();
      void stop();
    } else {
      timer = setTimeout(() => fail(controller, new Error("Response stream timed out.")), 5000);
    }
  }

  return new ReadableStream<ModelCallStreamPart>({
    start(controller) {
      // Observe completion once instead of retaining a callback per live part.
      boundary = completed.then(async succeeded => {
        if (stopped) return;
        if (readable.getTailIndex) tail = checkedCount((await readable.getTailIndex()) + 1);
        // A failed source may never have opened a persisted stream.
        else if (!succeeded) tail = await new Promise<number>(resolve => setTimeout(() => resolve(consumed), 100));
        if (reading && !stopped) guardRead(controller);
      }).catch(error => fail(controller, error));
    },
    async pull(controller) {
      try {
        reading = true;
        guardRead(controller);
        if (stopped) return;
        const result = await reader.read();
        if (stopped) return;
        if (result.done) {
          // EOF may win the race before the workflow reports its final tail.
          if (readable.getTailIndex) await boundary;
          if (stopped) return;
          if (consumed === MAX_RAW_PARTS && tail !== undefined && tail > MAX_RAW_PARTS) return endOverflow(controller);
          if (tail !== undefined && consumed < tail) throw new ShoppingStreamMissingTailError("Response stream ended before its persisted tail.");
          controller.close();
          void stop();
        } else {
          if (++consumed > MAX_RAW_PARTS) return endOverflow(controller);
          controller.enqueue(result.value);
        }
      } catch (error) {
        fail(controller, error);
      } finally { reading = false; clearTimeout(timer); }
    },
    cancel: stop,
  }, { highWaterMark: 0 });
}

export function isAllowedShoppingOrigin(origin: string | null, requestUrl: string, development: boolean) {
  if (origin === null) return true;
  try {
    const incoming = new URL(origin);
    const target = new URL(requestUrl);
    // Origins contain no credentials, path, query, or fragment.
    if (incoming.origin !== origin) return false;
    if (development) {
      for (const url of [incoming, target]) {
        if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) url.hostname = "localhost";
      }
    }
    return incoming.origin === target.origin;
  } catch {
    return false;
  }
}

export function createShoppingUIStream(run: {
  readable: ShoppingReadable;
  returnValue: Promise<unknown>;
}, strict = false): ReadableStream<UIMessageChunk> {
  // Observe rejection immediately, including if the browser disconnects. A
  // closed SDK stream alone does not mean that the durable run succeeded.
  const completed = run.returnValue.then(() => true, () => false);
  let overflowed = false;
  const reader = terminalAwareStream(run.readable, completed, () => { overflowed = true; }).pipeThrough(createModelCallToUIChunkTransform({
    sendReasoning: false,
    onError: () => RESPONSE_ERROR,
  })).getReader();
  let finish: UIMessageChunk = { type: "finish" };
  let sawError = false;
  let cancelled = false;

  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      try {
        while (!cancelled) {
          const { value, done } = await reader.read();
          if (cancelled) return;
          if (done) {
            if (overflowed && strict) throw new ShoppingStreamOverflowError("Response stream exceeded its limit.");
            const succeeded = overflowed ? false : await completed;
            if (cancelled) return;
            if (!succeeded && !sawError) controller.enqueue({ type: "error", errorText: RESPONSE_ERROR });
            controller.enqueue(finish);
            controller.close();
            reader.releaseLock();
            return;
          }
          if (value.type === "finish") {
            finish = value;
            continue;
          }
          if (value.type === "error") sawError = true;
          controller.enqueue(value);
          return;
        }
      } catch (error) {
        if (cancelled) return;
        if (strict) controller.error(error);
        else {
          if (!sawError) controller.enqueue({ type: "error", errorText: RESPONSE_ERROR });
          controller.enqueue(finish);
          controller.close();
        }
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    },
    async cancel() {
      cancelled = true;
      // Cancel this connection's reader, leaving the durable workflow running.
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    },
  });
}

// Cursor positions count the final, guarded UI chunks, including any sanitized
// terminal error. Raw ModelCallStreamPart offsets are a different index space.
export function createShoppingReplayStream(run: Parameters<typeof createShoppingUIStream>[0], assistantId: string, startIndex = 0, strict = false) {
  let index = 0;
  return createShoppingUIStream(run, strict).pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({
    transform(chunk, controller) {
      const identified = chunk.type === "start" ? { ...chunk, messageId: assistantId } : chunk;
      if (index++ >= startIndex) controller.enqueue(identified);
    },
  }));
}
