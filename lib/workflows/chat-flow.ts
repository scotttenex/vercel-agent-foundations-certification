import type { ModelCallStreamPart } from "@ai-sdk/workflow";
import { convertToModelMessages } from "ai";
import { getWritable } from "workflow";
import { createShoppingAgent, type ShoppingUIMessage } from "../agent";

export async function chatFlow(messages: ShoppingUIMessage[]) {
  "use workflow";

  const agent = createShoppingAgent();
  const result = await agent.stream({
    messages: await convertToModelMessages(messages, { ignoreIncompleteToolCalls: true }),
    writable: getWritable<ModelCallStreamPart>(),
  });
  // The SDK resolves streamed model errors as data rather than throwing.
  if ("error" in result) throw new Error("Shopping response failed.");
  return { messages: result.messages };
}
