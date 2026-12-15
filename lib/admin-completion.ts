import { normalizeUIMessageStreamParts } from "@ai-sdk/workflow";
import { readUIMessageStream, UIMessageStreamError, type UIMessageChunk } from "ai";
import { getRun } from "workflow/api";
import { WorkflowWorldError } from "workflow/errors";
import type { AdminUIMessage } from "./admin-agent";
import { adminSnapshot, AdminStreamOverflowError, createAdminReplayStream, RESPONSE_ERROR } from "./admin-http";
import { finishAdminTurn, type AdminTurnContext } from "./admin-session";

export async function finalizeAdminTurn(context: AdminTurnContext & { runId: string }, failed: boolean): Promise<"completed" | "failed"> {
  "use step";
  const run = getRun(context.runId);
  let state: "completed" | "failed" = failed ? "failed" : "completed";
  let message: AdminUIMessage | undefined;
  try {
    // Read only persisted parts. Waiting for this workflow's returnValue here
    // would deadlock, and a terminal failure can leave the writable open.
    const readable = run.getReadable({ startIndex: 0 });
    let count: number;
    try { count = (await readable.getTailIndex()) + 1; }
    catch (error) {
      if (failed && WorkflowWorldError.is(error) && error.status === 404) count = 0;
      else throw error;
    }
    const replay = createAdminReplayStream({
      readable: adminSnapshot(readable, count), returnValue: Promise.resolve(),
    }, context.assistantId, 0, true);
    // Repair duplicate ends and dropped starts after counting wire chunks,
    // just as WorkflowChatTransport does on a reconnect.
    const chunks = normalizeUIMessageStreamParts(replay);
    const stream = new ReadableStream<UIMessageChunk>({
      async pull(controller) {
        let next = await chunks.next();
        while (failed && !next.done && next.value.type === "error") next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      async cancel() { await chunks.return(undefined); },
    });
    for await (const snapshot of readUIMessageStream<AdminUIMessage>({ stream, terminateOnError: true })) message = snapshot;
    if (!failed && message?.parts.some(part => (part.type === "text" || part.type === "reasoning") && part.state === "streaming")) {
      throw new Error("Incomplete response history.");
    }
  } catch (error) {
    // Retry storage/transient read failures without discarding completed tools.
    if (!(error instanceof AdminStreamOverflowError || UIMessageStreamError.isInstance(error))) {
      throw new Error("Response history could not be saved.");
    }
    state = "failed";
    message = { id: context.assistantId, role: "assistant", parts: [{ type: "text", text: RESPONSE_ERROR }] };
  }
  if (state === "failed" && message) {
    // A part can end before the turn fails. Keep it out of future model input.
    for (const part of message.parts) {
      if (part.type === "text" || part.type === "reasoning") part.state = "streaming";
    }
  }
  const saved = await finishAdminTurn(context, message?.parts.length ? message : undefined, state);
  const result = saved.turns[context.messageId].state;
  if (result !== "completed" && result !== "failed") throw new Error("Response history could not be saved.");
  return result;
}
