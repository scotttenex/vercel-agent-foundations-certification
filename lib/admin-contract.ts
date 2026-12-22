import { z } from "zod";
import { paginationSchema } from "./shopping-contract";

export const adminToolNames = [
  "getSupportTickets", "getReturnsHistory", "getInventoryStock", "getSalesAnalytics",
  "searchProducts", "getAllCategories", "getProductDetails",
  "bash", "saveMemory", "getAnalysisResult",
] as const;
export type AdminToolName = typeof adminToolNames[number];
export const ADMIN_MAX_STEPS = 12;

const date = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const dateRange = { from: date.optional(), to: date.optional() };
function ordered({ from, to }: { from?: string; to?: string }) {
  if (!from || !to) return true;
  const start = Date.parse(from);
  const dateOnlyEnd = to.length === 10;
  const end = Date.parse(to) + (dateOnlyEnd ? 86_399_999 : 0);
  if (start !== end) return start < end;
  // Date.parse truncates ISO fractions after milliseconds.
  const a = from.match(/\.(\d+)/)?.[1] ?? "";
  const b = dateOnlyEnd ? "999" : to.match(/\.(\d+)/)?.[1] ?? "";
  return a.padEnd(b.length, "0") <= b.padEnd(a.length, "0");
}
const rangeError = { message: "The start date must be on or before the end date.", path: ["to"] };
const ticketStatus = z.enum(["open", "pending", "resolved", "closed"]);
const priority = z.enum(["low", "normal", "high", "urgent"]);
const category = z.enum(["shipping", "returns", "product_quality", "sizing", "billing", "payment", "account", "other"]);
const returnStatus = z.enum(["pending", "processing", "completed"]);
const decision = z.enum(["approved", "rejected", "needs_info"]);
const limit = z.int().min(1).max(500).optional();
const productId = z.string().trim().min(1).max(200);

export const supportTicketsInputSchema = z.strictObject({
  ...dateRange,
  status: ticketStatus.optional(),
  priority: priority.optional(),
  category: category.optional(),
  assignee: z.string().trim().min(1).optional(),
  limit,
  analysis: z.boolean().optional(),
}).refine(ordered, rangeError);

export const returnsHistoryInputSchema = z.strictObject({
  ...dateRange, status: returnStatus.optional(), decision: decision.optional(), limit,
  analysis: z.boolean().optional(),
}).refine(ordered, rangeError);

const inventoryProductIds = z.array(productId.regex(/^[^,]+$/)).min(1);
// Stored inventory results can predate the product ID cap on new reads.
export const inventoryStockHistoryInputSchema = z.strictObject({
  productIds: inventoryProductIds.optional(),
  lowStock: z.boolean().optional(),
  inStock: z.boolean().optional(),
  page: z.int().min(1).optional(),
  limit: z.int().min(1).max(200).optional(),
  analysis: z.boolean().optional(),
});
export const inventoryStockInputSchema = inventoryStockHistoryInputSchema.extend({
  productIds: inventoryProductIds.max(200).optional(),
});

export const salesAnalyticsInputSchema = z.strictObject({
  ...dateRange, productId: productId.optional(), analysis: z.boolean().optional(),
}).refine(ordered, rangeError);

const count = z.int().nonnegative();
const currency = z.string().regex(/^[a-z]{3}$/i);
const rangeMeta = z.looseObject({ count, from: date, to: date }).refine(ordered, rangeError);
const product = z.object({ id: z.string(), name: z.string(), slug: z.string(), category: z.string() });
const sales = { unitsSold: count, ordersCount: count, revenue: count };

// Failed reads have no window, totals or pagination. A successful empty
// result still carries the store's real metadata.
function records<Row extends z.ZodType, Meta extends z.ZodType>(row: Row, meta: Meta) {
  return z.union([
    z.strictObject({ data: z.array(row), meta, error: z.never().optional() }),
    z.strictObject({ data: z.tuple([]), meta: z.null(), error: z.string().min(1) }),
  ]);
}

export const supportAnalysisRowSchema = z.strictObject({
  id: z.string().min(1), status: ticketStatus, priority, category,
  assignee: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(), lastMessageAt: z.string(),
});
export const supportTicketsOutputSchema = records(z.object({
  ...supportAnalysisRowSchema.shape, id: z.string(), subject: z.string(),
  customerEmail: z.string(), relatedOrderId: z.string().nullable(), relatedReturnId: z.string().nullable(),
  messagePreview: z.string(),
}), rangeMeta);

export const returnsHistoryOutputSchema = records(z.object({
  id: z.string(), orderId: z.string(), callback: z.string().nullable(),
  items: z.array(z.object({ productId: z.string(), quantity: count })),
  reason: z.string(), status: returnStatus, scheduledFireAt: z.string(),
  decision: decision.nullable(), refundAmount: count.nullable(), notes: z.string().nullable(),
  createdAt: z.string(), updatedAt: z.string(), processedAt: z.string().nullable(),
  order: z.looseObject({ id: z.string(), total: count, status: z.string() }).nullable().optional(),
}), rangeMeta);

export const inventoryStockOutputSchema = records(z.object({
  productId: z.string(), product, stock: count, inStock: z.boolean(), lowStock: z.boolean(),
  updatedAt: z.string(),
}), z.looseObject({ pagination: paginationSchema.loose() }));

export const salesAnalyticsOutputSchema = records(z.object({
  productId: z.string(), product: product.extend({ price: count }), ...sales, currency,
}), rangeMeta.safeExtend({ days: count, currency, totals: z.looseObject(sales) }));

export type SupportTicketsInput = z.infer<typeof supportTicketsInputSchema>;
export type ReturnsHistoryInput = z.infer<typeof returnsHistoryInputSchema>;
export type InventoryStockInput = z.infer<typeof inventoryStockInputSchema>;
export type SalesAnalyticsInput = z.infer<typeof salesAnalyticsInputSchema>;
export type SupportTicketsOutput = z.infer<typeof supportTicketsOutputSchema>;
export type ReturnsHistoryOutput = z.infer<typeof returnsHistoryOutputSchema>;
export type InventoryStockOutput = z.infer<typeof inventoryStockOutputSchema>;
export type SalesAnalyticsOutput = z.infer<typeof salesAnalyticsOutputSchema>;

// Full calculation inputs stay in the workspace. This additive tool-result
// variant keeps existing read results and saved conversations valid.
export const adminAnalysisPreviewSchema = z.strictObject({
  analysis: z.strictObject({
    artifactId: z.string().min(1).optional(), sourceKind: z.enum(["returns", "sales", "inventory", "support"]),
    fetchedCount: count, shownCount: count.max(3), omittedCount: count,
    coverage: z.strictObject({ state: z.enum(["complete", "partial", "unknown"]), reasons: z.array(z.string()) }),
    responseWindow: z.strictObject({ from: date, to: date }).nullable().optional(),
    sourceCurrency: currency.optional(), artifactUnavailable: z.string().optional(),
  }),
  data: z.array(z.record(z.string(), z.unknown())).max(3), notice: z.string(),
}).refine(value => value.analysis.sourceKind !== "support" || value.data.every(row => supportAnalysisRowSchema.safeParse(row).success),
  "Invalid support calculation preview.").refine(value => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 1536,
  "The analysis preview is too large.");

// Check the role-specific allowlist before safeValidateUIMessages checks
// individual tool inputs and outputs against the owned history contracts.
const messageId = z.string().min(1).max(128);
const assistantParts = z.enum(["text", "reasoning", "step-start", ...adminToolNames.map(name => `tool-${name}` as const)]);
export const adminHistorySchema = z.array(z.discriminatedUnion("role", [
  z.looseObject({
    id: messageId, role: z.literal("user"),
    parts: z.array(z.object({ type: z.literal("text"), text: z.string().regex(/\S/) })).min(1).max(100),
  }),
  z.looseObject({
    id: messageId, role: z.literal("assistant"),
    parts: z.array(z.looseObject({ type: assistantParts })).min(1).max(100),
  }),
])).min(1).max(40).refine(messages => new Set(messages.map(message => message.id)).size === messages.length,
  "Message IDs must be unique.");
