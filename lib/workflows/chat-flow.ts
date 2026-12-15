import type { ModelCallStreamPart } from "@ai-sdk/workflow";
import { convertToModelMessages } from "ai";
import { getWritable, getWorkflowMetadata } from "workflow";
import { finalizeShoppingTurn, type ShoppingTurnContext } from "../shopping-completion";
import { createShoppingAgent, type ShoppingUIMessage } from "../agent";

export async function chatFlow(messages: ShoppingUIMessage[], context?: ShoppingTurnContext) {
  "use workflow";

  let result;
  try {
    const agent = createShoppingAgent(context && { id: context.id, ownerHash: context.ownerHash, messageId: context.messageId });
    result = await agent.stream({
      messages: await convertToModelMessages(messages, { ignoreIncompleteToolCalls: true }),
      writable: getWritable<ModelCallStreamPart>(),
    });
    // The SDK resolves streamed model errors as data rather than throwing.
    if ("error" in result) throw new Error("Shopping response failed.");
  } catch (error) {
    if (context) {
      await finalizeShoppingTurn({ ...context, runId: getWorkflowMetadata().workflowRunId }, true);
    }
    throw error;
  }
  // Finalization retries independently of model execution. A bounded failed
  // result must fail this run without reconstructing that output a second time.
  if (context) {
    const state = await finalizeShoppingTurn({ ...context, runId: getWorkflowMetadata().workflowRunId }, false);
    if (state === "failed") throw new Error("Shopping response could not be saved.");
  }
  return { messages: result.messages };
}
