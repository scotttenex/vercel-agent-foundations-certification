import type { ModelCallStreamPart } from "@ai-sdk/workflow";
import { convertToModelMessages } from "ai";
import { getWritable, getWorkflowMetadata } from "workflow";
import { finalizeShoppingTurn, type ShoppingTurnContext } from "../shopping-completion";
import { createShoppingAgent, type ShoppingUIMessage } from "../agent";

export async function chatFlow(messages: ShoppingUIMessage[], context?: ShoppingTurnContext) {
  "use workflow";

  try {
    const agent = createShoppingAgent();
    const result = await agent.stream({
      messages: await convertToModelMessages(messages, { ignoreIncompleteToolCalls: true }),
      writable: getWritable<ModelCallStreamPart>(),
    });
    // The SDK resolves streamed model errors as data rather than throwing.
    if ("error" in result) throw new Error("Shopping response failed.");
    if (context) {
      await finalizeShoppingTurn({ ...context, runId: getWorkflowMetadata().workflowRunId }, false);
    }
    return { messages: result.messages };
  } catch (error) {
    if (context) {
      await finalizeShoppingTurn({ ...context, runId: getWorkflowMetadata().workflowRunId }, true);
    }
    throw error;
  }
}
