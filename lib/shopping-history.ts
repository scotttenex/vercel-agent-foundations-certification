import { isToolUIPart, safeValidateUIMessages } from "ai";
import type { ShoppingUIMessage } from "./agent";
import { shoppingRequestSchema } from "./shopping-contract";
import { ShoppingSessionError } from "./shopping-session";
import { shoppingTools } from "./tools";

// Only canonical server history enters here. Failed or incomplete calls carry
// no completed store facts; they must not poison a later model invocation.
export async function prepareShoppingHistory(id: string, messages: ShoppingUIMessage[], failedAssistantIds: ReadonlySet<string> = new Set()) {
  if (messages.length > 40 || messages.some(message => message.parts.length > 100)) {
    throw new ShoppingSessionError(413, "This conversation is too long. Please start a new chat.");
  }
  const canonical = messages.map(message => ({
    ...message,
    parts: message.role === "assistant" ? message.parts.filter(part => {
      if (isToolUIPart(part)) return part.state === "output-available";
      if (part.type === "text" || part.type === "reasoning") {
        return part.state !== "streaming" && !failedAssistantIds.has(message.id);
      }
      return true;
    }) : message.parts,
  })).filter(message => message.parts.length > 0);
  const parsed = shoppingRequestSchema.safeParse({ id, messages: canonical });
  if (parsed.success) {
    const validated = await safeValidateUIMessages<ShoppingUIMessage>({ messages: parsed.data.messages, tools: shoppingTools });
    if (validated.success) return validated.data;
  }
  throw new ShoppingSessionError(400, "This conversation cannot continue. Please start a new chat.");
}
