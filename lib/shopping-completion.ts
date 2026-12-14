import { readUIMessageStream } from "ai";
import { getRun } from "workflow/api";
import { WorkflowWorldError } from "workflow/errors";
import type { ShoppingUIMessage } from "./agent";
import { createShoppingReplayStream, shoppingSnapshot } from "./shopping-http";
import { finishTurn } from "./shopping-session";

export type ShoppingTurnContext = { id: string; ownerHash: string; messageId: string; assistantId: string; runId?: string };

export async function finalizeShoppingTurn(context: ShoppingTurnContext & { runId: string }, failed: boolean) {
  "use step";
  const run = getRun(context.runId);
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
    const stream = createShoppingReplayStream({ readable: shoppingSnapshot(readable, count), returnValue: Promise.resolve() }, context.assistantId, 0, true)
      .pipeThrough(new TransformStream({ transform(chunk, controller) {
        // Expected model errors mark a failed turn; reconstruction errors
        // error the stream itself and propagate to the durable step.
        if (!(failed && chunk.type === "error")) controller.enqueue(chunk);
      } }));
    for await (const snapshot of readUIMessageStream<ShoppingUIMessage>({ stream, terminateOnError: true })) message = snapshot;
    if (!failed && message?.parts.some(part => (part.type === "text" || part.type === "reasoning") && part.state === "streaming")) throw new Error("Incomplete response history.");
  } catch {
    throw new Error("Response history could not be saved.");
  }
  const session = await finishTurn(context.id, context.ownerHash, context.messageId, message?.parts.length ? message : undefined, failed ? "failed" : "completed", context.runId);
  if (!failed && session.turns[context.messageId].state === "failed") throw new Error("Response history exceeded its limit.");
  console.info("[shopping.chat.saved]", { runId: context.runId, failed });
}
