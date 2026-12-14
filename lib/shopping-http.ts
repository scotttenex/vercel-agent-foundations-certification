import { createModelCallToUIChunkTransform, type ModelCallStreamPart } from "@ai-sdk/workflow";
import type { UIMessageChunk } from "ai";

export const RESPONSE_ERROR = "I couldn't finish that response. Please try again.";
type ShoppingReadable = ReadableStream<ModelCallStreamPart> & { getTailIndex?: () => Promise<number> };

export class ShoppingStreamOverflowError extends Error {}

function checkedCount(count: number) {
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid response stream length.");
  if (count > 100000) throw new ShoppingStreamOverflowError("Response stream exceeded its limit.");
  return count;
}

// A terminal workflow can leave its writable open. Read exactly the persisted
// tail instead of relying on EOF or discarding chunks when the run fails.
export function shoppingSnapshot(readable: ShoppingReadable, count: number) {
  let remaining = checkedCount(count);
  const reader = readable.getReader();
  return new ReadableStream<ModelCallStreamPart>({
    async pull(controller) {
      if (!remaining) {
        controller.close();
        void reader.cancel().catch(() => {});
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Response stream timed out.")), 5000); }),
        ]);
        if (result.done) throw new Error("Response stream ended before its persisted tail.");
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

function terminalAwareStream(readable: ShoppingReadable, completed: Promise<boolean>) {
  const reader = readable.getReader();
  let consumed = 0;
  let cancelled = false;
  // A tail lookup is available on real Workflow streams. The timeout fallback
  // also supports a failed source which never opened a persisted stream.
  const boundary = completed.then(async succeeded => {
    if (readable.getTailIndex) return checkedCount((await readable.getTailIndex()) + 1);
    if (succeeded) return new Promise<number>(() => {});
    return new Promise<number>(resolve => setTimeout(() => resolve(consumed), 100));
  });
  void boundary.catch(() => {});
  return new ReadableStream<ModelCallStreamPart>({
    async pull(controller) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      try {
        const result = await Promise.race([
          reader.read(),
          boundary.then(async count => {
            if (settled) return new Promise<never>(() => {});
            if (consumed >= count) return { done: true as const, value: undefined };
            return new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Response stream timed out.")), 5000); });
          }),
        ]);
        if (cancelled) return;
        if (result.done) {
          // EOF may win the race before the workflow reports its final tail.
          if (readable.getTailIndex && consumed < await boundary) throw new Error("Response stream ended before its persisted tail.");
          if (cancelled) return;
          controller.close();
          void reader.cancel().catch(() => {});
        } else { consumed++; controller.enqueue(result.value); }
      } catch (error) {
        if (!cancelled) controller.error(error);
        void reader.cancel().catch(() => {});
      } finally { settled = true; clearTimeout(timer); }
    },
    cancel() { cancelled = true; return reader.cancel().catch(() => {}); },
  });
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
  const reader = terminalAwareStream(run.readable, completed).pipeThrough(createModelCallToUIChunkTransform({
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
            const succeeded = await completed;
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
