import { normalizeUIMessageStreamParts } from "@ai-sdk/workflow";
import { readUIMessageStream, UIMessageStreamError, type UIMessageChunk } from "ai";
import { getRun } from "workflow/api";
import { WorkflowWorldError } from "workflow/errors";
import type { ShoppingUIMessage } from "./agent";
import { createShoppingReplayStream, RESPONSE_ERROR, shoppingSnapshot, ShoppingStreamOverflowError } from "./shopping-http";
import { finishTurn } from "./shopping-session";

export type ShoppingTurnContext = { id: string; ownerHash: string; messageId: string; assistantId: string; runId?: string };

export async function finalizeShoppingTurn(context: ShoppingTurnContext & { runId: string }, failed: boolean): Promise<"completed" | "failed"> {
  "use step";
  const run = getRun(context.runId);
  let state: "completed" | "failed" = failed ? "failed" : "completed";
  let message: ShoppingUIMessage | undefined;
  try {
    // Never wait for this run's returnValue here: this step completes the run.
    const readable = run.getReadable({ startIndex: 0 });
    let count: number;
    try { count = (await readable.getTailIndex()) + 1; }
    catch (error) {
      // A failed run may have produced no stream. Service/read failures must
      // still retry so persisted tool results are not permanently discarded.
      if (failed && WorkflowWorldError.is(error) && error.status === 404) count = 0;
      else throw error;
    }
    const replay = createShoppingReplayStream({
      readable: shoppingSnapshot(readable, count), returnValue: Promise.resolve(),
    }, context.assistantId, 0, true);
    // Match WorkflowChatTransport, which counts wire chunks before repairing
    // dropped starts and duplicate ends. Never change the replay cursor here.
    const chunks = normalizeUIMessageStreamParts(replay);
    const stream = new ReadableStream<UIMessageChunk>({
      async pull(controller) {
        let next = await chunks.next();
        // Skip expected model errors on failed turns. Read errors still reject.
        while (failed && !next.done && next.value.type === "error") next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      async cancel() { await chunks.return(undefined); },
    });
    for await (const snapshot of readUIMessageStream<ShoppingUIMessage>({ stream, terminateOnError: true })) message = snapshot;
    if (!failed && message?.parts.some(part => (part.type === "text" || part.type === "reasoning") && part.state === "streaming")) throw new Error("Incomplete response history.");
  } catch (error) {
    if (!(error instanceof ShoppingStreamOverflowError || UIMessageStreamError.isInstance(error))) {
      throw new Error("Response history could not be saved.");
    }
    // Retrying the same persisted parts cannot repair these failures.
    state = "failed";
    message = { id: context.assistantId, role: "assistant", parts: [{ type: "text", text: RESPONSE_ERROR }] };
  }
  // A text-end closes a part, but the overall response can still fail.
  if (state === "failed" && message) {
    for (const part of message.parts) {
      if (part.type === "text" || part.type === "reasoning") part.state = "streaming";
    }
  }
  const session = await finishTurn(context.id, context.ownerHash, context.messageId, message?.parts.length ? message : undefined, state, context.runId);
  const savedState = session.turns[context.messageId].state;
  if (savedState !== "completed" && savedState !== "failed") throw new Error("Response history could not be saved.");
  console.info("[shopping.chat.saved]", { runId: context.runId, failed: savedState === "failed" });
  return savedState;
}
