import type { UIMessageChunk } from "ai";
import { createShoppingReplayStream, RESPONSE_ERROR } from "./shopping-http";

// Reuse the SDK attempt/deduplication, terminal-tail and raw-part bounds.
// One wire chunk per guarded chunk keeps the persisted and live cursors equal.
export { shoppingSnapshot as adminSnapshot, ShoppingStreamOverflowError as AdminStreamOverflowError, RESPONSE_ERROR } from "./shopping-http";

export function createAdminReplayStream(...args: Parameters<typeof createShoppingReplayStream>) {
  return createShoppingReplayStream(...args).pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({
    transform(chunk, controller) {
      // Provider-executed tool failures and abort reasons can bypass onError.
      if (chunk.type === "abort") controller.enqueue({ type: "abort" });
      else if (chunk.type === "tool-output-error") {
        controller.enqueue({ type: chunk.type, toolCallId: chunk.toolCallId, errorText: RESPONSE_ERROR });
      } else if (chunk.type === "tool-input-error") {
        controller.enqueue({
          type: chunk.type, toolCallId: chunk.toolCallId, toolName: chunk.toolName,
          dynamic: chunk.dynamic, input: null, errorText: RESPONSE_ERROR,
        });
      } else controller.enqueue(chunk);
    },
  }));
}
