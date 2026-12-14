import { createModelCallToUIChunkTransform, type ModelCallStreamPart } from "@ai-sdk/workflow";
import type { UIMessageChunk } from "ai";

const RESPONSE_ERROR = "I couldn't finish that response. Please try again.";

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
  readable: ReadableStream<ModelCallStreamPart>;
  returnValue: Promise<unknown>;
}): ReadableStream<UIMessageChunk> {
  // Observe rejection immediately, including if the browser disconnects. A
  // closed SDK stream alone does not mean that the durable run succeeded.
  const completed = run.returnValue.then(() => true, () => false);
  const reader = run.readable.pipeThrough(createModelCallToUIChunkTransform({
    sendReasoning: false,
    onError: () => RESPONSE_ERROR,
  })).getReader();
  // A failed run may never close its writable (for example, if it failed
  // before calling the agent). Unblock the read so its outcome reaches chat.
  void completed.then(succeeded => {
    if (!succeeded) return reader.cancel().catch(() => {});
  });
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
      } catch {
        if (cancelled) return;
        if (!sawError) controller.enqueue({ type: "error", errorText: RESPONSE_ERROR });
        controller.enqueue(finish);
        controller.close();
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
