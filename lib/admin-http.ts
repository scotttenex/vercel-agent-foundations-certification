import type { UIMessageChunk } from "ai";
import { createShoppingUIStream, type createShoppingReplayStream, RESPONSE_ERROR, shoppingSnapshot } from "./shopping-http";

export { ShoppingStreamOverflowError as AdminStreamOverflowError,
  ShoppingStreamMissingTailError as AdminStreamMissingTailError, RESPONSE_ERROR } from "./shopping-http";

const SNAPSHOT_TIMEOUT_MS = 5000;

export class AdminStreamReadTimeoutError extends Error {}

export function adminSnapshot(readable: Parameters<typeof shoppingSnapshot>[0], count: number) {
  return shoppingSnapshot(readable, count, {
    deadline: Date.now() + SNAPSHOT_TIMEOUT_MS,
    timeoutError: () => new AdminStreamReadTimeoutError("Response stream prefix timed out."),
  });
}

export async function readAdminStreamBoundary<T>(read: () => PromiseLike<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Response stream boundary lookup timed out.")), SNAPSHOT_TIMEOUT_MS);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

export function createAdminReplayStream(...[run, assistantId, startIndex = 0, strict = false]: Parameters<typeof createShoppingReplayStream>) {
  const toolNames = new Map<string, string>();
  let index = 0;
  // Process from raw offset zero before cursor slicing, including on reconnect.
  // Retain one guarded chunk per SDK chunk so cursor positions stay stable.
  return createShoppingUIStream(run, strict).pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({
    transform(chunk, controller) {
      let safe: UIMessageChunk = chunk.type === "start" ? { ...chunk, messageId: assistantId } : chunk;
      if (chunk.type === "start-step" || chunk.type === "finish-step" || chunk.type === "reset-step") toolNames.clear();
      if (chunk.type === "tool-input-start") toolNames.set(chunk.toolCallId, chunk.toolName);
      if (chunk.type === "tool-input-available" || chunk.type === "tool-input-error" ||
          chunk.type === "tool-output-available" || chunk.type === "tool-output-error" || chunk.type === "tool-output-denied") {
        toolNames.delete(chunk.toolCallId);
      }
      if (chunk.type === "tool-input-delta" &&
          (!toolNames.has(chunk.toolCallId) || toolNames.get(chunk.toolCallId) === "saveMemory")) {
        safe = { ...chunk, inputTextDelta: "" };
      } else if (chunk.type === "tool-input-available" && chunk.toolName === "saveMemory") {
        safe = { ...chunk, input: { key: "shared-context", kind: "context", text: "Memory update requested." } };
      } else if (chunk.type === "abort") safe = { type: "abort" };
      else if (chunk.type === "tool-output-error") {
        safe = { type: chunk.type, toolCallId: chunk.toolCallId, errorText: RESPONSE_ERROR };
      } else if (chunk.type === "tool-input-error") {
        safe = { type: chunk.type, toolCallId: chunk.toolCallId, toolName: chunk.toolName,
          dynamic: chunk.dynamic, input: null, errorText: RESPONSE_ERROR };
      }
      if (index++ >= startIndex) controller.enqueue(safe);
    },
  }));
}
