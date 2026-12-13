import { z } from "zod";

export const searchProductsInputSchema = z.object({
  search: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(20).default(10),
});

export const searchProductsOutputSchema = z.object({
  products: z.array(z.object({
    id: z.string(),
    name: z.string(),
    price: z.number().int().nonnegative(),
    currency: z.string(),
    url: z.string().startsWith("/products/"),
  })).max(20),
  limit: z.number().int().min(1).max(20),
  notice: z.string(),
  error: z.string().optional(),
});

export const shoppingRequestSchema = z.object({
  id: z.string().min(1).max(128),
  trigger: z.literal("submit-message").optional(),
  messages: z.array(z.object({
    id: z.string().min(1).max(128),
    role: z.enum(["user", "assistant"]),
    parts: z.array(z.unknown()).min(1).max(100),
  }).passthrough()).min(1).max(40),
}).transform(request => ({
  ...request,
  // Invalid model arguments become dynamic-tool errors in the SDK. Omit only
  // failed calls to our known tool; they contain no successful catalog facts.
  messages: request.messages.map(message => ({
    ...message,
    parts: message.role !== "assistant" ? message.parts : message.parts.filter(part => {
      const call = part as { type?: unknown; toolName?: unknown; state?: unknown } | null;
      return !(call?.type === "dynamic-tool" && call.toolName === "searchProducts" && call.state === "output-error");
    }),
  })).filter(message => message.parts.length > 0),
})).superRefine(({ messages }, ctx) => {
  if (new Set(messages.map(message => message.id)).size !== messages.length) {
    ctx.addIssue({ code: "custom", message: "Message IDs must be unique." });
  }
  for (const message of messages) {
    for (const part of message.parts) {
      const type = (part as { type?: unknown } | null)?.type;
      const allowed = message.role === "user"
        ? ["text"]
        : ["text", "reasoning", "step-start", "tool-searchProducts"];
      if (typeof type !== "string" || !allowed.includes(type)) {
        ctx.addIssue({ code: "custom", message: "Unsupported message part." });
      }
    }
  }
  const last = messages.at(-1);
  if (last?.role !== "user" || !last.parts.some(part => {
    const text = part as { type?: unknown; text?: unknown } | null;
    return text?.type === "text" && typeof text.text === "string" && text.text.trim();
  })) {
    ctx.addIssue({ code: "custom", message: "A user message is required." });
  }
});

export function isTransientCatalogStatus(status: number) {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}
