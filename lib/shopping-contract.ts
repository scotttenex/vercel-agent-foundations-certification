import { z } from "zod";

export const shoppingToolNames = ["searchProducts", "getAllCategories", "getProductDetails", "returnOrder", "getReturnStatus"] as const;

export const searchProductsInputSchema = z.object({
  search: z.string().trim().max(200).optional(),
  category: z.string().trim().min(1).max(100).optional(),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(20).default(10),
});

export const productSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  price: z.number().int().nonnegative(),
  currency: z.string().regex(/^[a-z]{3}$/i),
  url: z.string().startsWith("/products/"),
  // Optional for conversations created before rich catalog results existed.
  images: z.array(z.string().url()).optional(),
});

export const paginationSchema = z.object({
  page: z.number().int().min(1),
  limit: z.number().int().min(1),
  total: z.number().int().nonnegative(),
  totalPages: z.number().int().nonnegative(),
  hasNextPage: z.boolean(),
  hasPreviousPage: z.boolean(),
});

export const searchProductsOutputSchema = z.object({
  products: z.array(productSummarySchema).max(20),
  pagination: paginationSchema.optional(),
  limit: z.number().int().min(1).max(20),
  notice: z.string(),
  error: z.string().optional(),
});

export const categoriesInputSchema = z.object({});

export const categoriesOutputSchema = z.object({
  categories: z.array(z.object({ slug: z.string(), name: z.string(), productCount: z.number().int().nonnegative() })),
  error: z.string().optional(),
});

export const productDetailsInputSchema = z.object({ productId: z.string().trim().min(1).max(200) });
export const productDetailsOutputSchema = z.object({
  product: productSummarySchema.extend({ description: z.string(), category: z.string() }).nullable(),
  stock: z.object({ productId: z.string(), stock: z.number().int().nonnegative(), inStock: z.boolean(), lowStock: z.boolean() }).nullable(),
  notice: z.string(),
  error: z.string().optional(),
  stockError: z.string().optional(),
});

export const shoppingRequestSchema = z.object({
  id: z.string().min(1).max(128),
  trigger: z.literal("submit-message").optional(),
  messages: z.array(z.object({
    id: z.string().min(1).max(128),
    role: z.enum(["user", "assistant"]),
    parts: z.array(z.unknown()).min(1).max(100),
  }).passthrough()).min(1).max(40),
}).superRefine(({ messages }, ctx) => {
  if (new Set(messages.map(message => message.id)).size !== messages.length) {
    ctx.addIssue({ code: "custom", message: "Message IDs must be unique." });
  }
  const last = messages.at(-1);
  if (last?.role !== "user" || !last.parts.some(part => {
    const text = part as { type?: unknown; text?: unknown } | null;
    return text?.type === "text" && typeof text.text === "string" && text.text.trim();
  })) {
    ctx.addIssue({ code: "custom", message: "A user message is required." });
  }
}).transform(request => ({
  ...request,
  // Invalid model arguments become dynamic-tool errors in the SDK. Omit only
  // failed calls to our known tool; they contain no successful catalog facts.
  messages: request.messages.map(message => ({
    ...message,
    parts: message.role !== "assistant" ? message.parts : message.parts.filter(part => {
      const call = part as { type?: unknown; toolName?: unknown; state?: unknown } | null;
      return !(call?.type === "dynamic-tool" && shoppingToolNames.some(name => name === call.toolName) && call.state === "output-error");
    }),
  })).filter(message => message.parts.length > 0),
})).superRefine(({ messages }, ctx) => {
  for (const message of messages) {
    for (const part of message.parts) {
      const type = (part as { type?: unknown } | null)?.type;
      const allowed = message.role === "user"
        ? ["text"]
        : ["text", "reasoning", "step-start", ...shoppingToolNames.map(name => `tool-${name}`)];
      if (typeof type !== "string" || !allowed.includes(type)) {
        ctx.addIssue({ code: "custom", message: "Unsupported message part." });
      }
    }
  }

});

export function isTransientCatalogStatus(status: number) {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}
