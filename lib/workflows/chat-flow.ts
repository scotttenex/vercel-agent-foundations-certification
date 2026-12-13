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
  return { messages: result.messages };
}
