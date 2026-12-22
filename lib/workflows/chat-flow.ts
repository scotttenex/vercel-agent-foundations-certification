import type { ModelCallStreamPart } from "@ai-sdk/workflow";
import { convertToModelMessages } from "ai";
import { getWritable, getWorkflowMetadata } from "workflow";
import { finalizeShoppingTurn, type ShoppingTurnContext } from "../shopping-completion";
import { createShoppingAgent, type ShoppingUIMessage } from "../agent";

export async function chatFlow(messages: ShoppingUIMessage[], context?: ShoppingTurnContext) {
  "use workflow";

  let result;
  let modelError: unknown;
  try {
    const agent = createShoppingAgent(context && { id: context.id, ownerHash: context.ownerHash, messageId: context.messageId });
    result = await agent.stream({
      messages: await convertToModelMessages(messages, { ignoreIncompleteToolCalls: true }),
      writable: getWritable<ModelCallStreamPart>(),
    });
  } catch (error) {
    modelError = error;
  }

  // A final tool call at the step limit or truncated prose can resolve normally.
  // Retry persistence independently of the model and any completed tools.
  const failed = !result || "error" in result || result.finishReason !== "stop";
  const state = context
    ? await finalizeShoppingTurn({ ...context, runId: getWorkflowMetadata().workflowRunId }, failed)
    : undefined;
  if (!result || failed) throw modelError ?? new Error("Shopping response failed.");
  if (state === "failed") throw new Error("Shopping response could not be saved.");
  return { messages: result.messages };
}
