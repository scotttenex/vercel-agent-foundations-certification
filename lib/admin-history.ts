import { isToolUIPart, safeValidateUIMessages } from "ai";
import type { AdminUIMessage } from "./admin-agent";
import { adminHistorySchema, inventoryStockHistoryInputSchema } from "./admin-contract";
import { AdminSessionError, type AdminOwner } from "./admin-session";
import { createAdminTools } from "./admin-tools";

export function adminHistoryTools(owner: AdminOwner) {
  const tools = createAdminTools(owner);
  return {
    ...tools,
    getInventoryStock: {
      inputSchema: inventoryStockHistoryInputSchema,
      outputSchema: tools.getInventoryStock.outputSchema,
    },
  };
}

// Use server history only. Interrupted text remains visible in the UI but
// cannot supply facts to a later turn. Preserve completed, validated reads.
export async function prepareAdminHistory(owner: AdminOwner, messages: AdminUIMessage[]) {
  if (messages.length > 40 || messages.some(message => message.parts.length > 100)) throw new AdminSessionError(413);
  const history = messages.map(message => ({
    ...message,
    parts: message.role === "assistant" ? message.parts.filter(part =>
      !(isToolUIPart(part) && (part.state !== "output-available" || part.preliminary)) &&
      !((part.type === "text" || part.type === "reasoning") && part.state === "streaming")) : message.parts,
  })).filter(message => message.parts.length);
  const parsed = adminHistorySchema.safeParse(history);
  if (parsed.success && parsed.data.at(-1)?.role === "user") {
    const validated = await safeValidateUIMessages<AdminUIMessage>({
      messages: parsed.data, tools: adminHistoryTools(owner),
    });
    if (validated.success && validated.data.every(message => message.parts.every(part => part.type !== "dynamic-tool"))) {
      return validated.data;
    }
  }
  throw new AdminSessionError(400);
}
