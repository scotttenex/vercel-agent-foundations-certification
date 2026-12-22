import { z } from "zod";
import {
  inventoryStockInputSchema,
  inventoryStockOutputSchema,
  returnsHistoryInputSchema,
  salesAnalyticsInputSchema,
  supportAnalysisRowSchema, supportTicketsInputSchema,
  type InventoryStockOutput,
} from "./admin-contract";
import { paginationSchema } from "./shopping-contract";

export const ADMIN_ANALYSIS_LIMITS = {
  artifactBytes: 1024 * 1024,
  runArtifactBytes: 4 * 1024 * 1024,
  runArtifacts: 10,
  inventoryRows: 10_000,
  inventoryPages: 50,
  artifactPreviewBytes: 1536,
  reportBytes: 8192,
  reportRows: 20,
  reportPreviewBytes: 3072,
  previewRows: 3,
} as const;

const count = z.int().nonnegative();
const date = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const window = z.strictObject({ from: date, to: date });
const id = z.string().min(1);
const currency = z.string().regex(/^[a-z]{3}$/i);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const artifactId = z.string().regex(/^analysis_[a-f0-9]{64}$/);

export const adminAnalysisSourceKindSchema = z.enum(["returns", "sales", "inventory", "support"]);
export const adminAnalysisIdentitySchema = z.strictObject({
  conversationId: id.max(256),
  runId: id.max(256),
  toolCallId: id.max(256),
  fetchedAt: z.iso.datetime({ offset: true }),
});

const coverageState = z.enum(["complete", "partial", "unknown"]);
export const adminAnalysisCoverageReasonSchema = z.enum([
  "requested_window_differs",
  "outside_documented_history",
  "support_limit_reached",
  "support_count_mismatch",
  "support_filter_mismatch",
  "support_timestamp_invalid",
  "support_timestamp_outside_window",
  "support_duplicate_tickets",
  "returns_limit_reached",
  "returns_count_mismatch",
  "returns_selection_excludes_eligible",
  "returns_filter_mismatch",
  "return_timestamp_invalid",
  "return_timestamp_outside_window",
  "conflicting_returns",
  "return_units_out_of_range",
  "sales_count_mismatch",
  "sales_totals_mismatch",
  "sales_totals_out_of_range",
  "duplicate_sales",
  "conflicting_sales",
  "sales_ranking_unavailable",
  "sales_filtered",
  "sales_product_filter_mismatch",
  "sales_missing_products",
  "sales_currency_mismatch",
  "refund_currency_not_supplied",
  "inventory_page_failed",
  "inventory_pages_incomplete",
  "inventory_pagination_inconsistent",
  "inventory_page_limit_reached",
  "inventory_row_limit_reached",
  "inventory_duplicate_products",
  "inventory_conflicting_products",
  "inventory_observation_inconsistent",
  "inventory_not_atomic",
  "inventory_filtered",
  "inventory_missing_products",
  "actual_windows_differ",
]);
const reasons = z.array(adminAnalysisCoverageReasonSchema);
const coverage = z.strictObject({ fetchedCount: count, shownCount: count.max(3), state: coverageState, reasons });

const base = {
  ...adminAnalysisIdentitySchema.shape,
  schemaVersion: z.literal(1),
  artifactId,
  coverage,
};
const product = { productId: id, productName: z.string().nullable() };
const salesTotals = {
  unitsSold: count,
  ordersCount: count,
  revenue: count,
};

type InventoryPagination = z.infer<typeof paginationSchema>;

/** Validate a page before its rows or cursor can be used by the workflow. */
export function readInventoryAnalysisPage(result: InventoryStockOutput, page: number, limit: number, previous?: InventoryPagination) {
  const parsed = inventoryStockOutputSchema.safeParse(result);
  if (!parsed.success) return { reason: "inventory_pagination_inconsistent" } as const;
  const { data, meta } = parsed.data;
  if (!meta) return { reason: "inventory_page_failed" } as const;
  const pagination = paginationSchema.parse(meta.pagination);
  const expectedLength = Math.max(0, Math.min(limit, pagination.total - (page - 1) * limit));
  if (pagination.page !== page || pagination.limit !== limit ||
    (pagination.totalPages !== Math.ceil(pagination.total / limit) && !(pagination.total === 0 && pagination.totalPages === 1)) ||
    pagination.hasNextPage !== (page < pagination.totalPages) || pagination.hasPreviousPage !== (page > 1) ||
    (previous && (!previous.hasNextPage || previous.total !== pagination.total || previous.totalPages !== pagination.totalPages)) ||
    data.length !== expectedLength || data.some(row => !row.productId)) {
    return { reason: "inventory_pagination_inconsistent" } as const;
  }
  return { pagination, data };
}

export const adminAnalysisArtifactSchema = z.discriminatedUnion("sourceKind", [
  z.strictObject({
    ...base,
    sourceKind: z.literal("support"),
    requestedFilters: supportTicketsInputSchema.safeExtend({ analysis: z.never().optional() }),
    responseWindow: window,
    sourceMetadata: z.strictObject({ count, effectiveLimit: count.min(1).max(500), timestamp: z.literal("createdAt") }),
    rows: z.array(supportAnalysisRowSchema),
  }),
  z.strictObject({
    ...base,
    sourceKind: z.literal("returns"),
    requestedFilters: returnsHistoryInputSchema.safeExtend({ analysis: z.never().optional() }),
    responseWindow: window,
    sourceMetadata: z.strictObject({ count, effectiveLimit: count.min(1).max(500), timestamp: z.literal("createdAt") }),
    moneyUnit: z.literal("cents"),
    rows: z.array(z.strictObject({
      id,
      status: z.enum(["pending", "processing", "completed"]),
      decision: z.enum(["approved", "rejected", "needs_info"]).nullable(),
      createdAt: z.string(),
      refundAmount: count.nullable(),
      items: z.array(z.strictObject({ productId: id, quantity: count })),
    })),
  }),
  z.strictObject({
    ...base,
    sourceKind: z.literal("sales"),
    requestedFilters: salesAnalyticsInputSchema.safeExtend({ analysis: z.never().optional() }),
    responseWindow: window,
    sourceMetadata: z.strictObject({
      count,
      days: count,
      totals: z.strictObject(salesTotals),
      rowTotals: z.strictObject({
        unitsSold: count.nullable(),
        ordersCount: count.nullable(),
        revenueByCurrency: z.array(z.strictObject({ currency, revenue: count.nullable() })),
      }),
    }),
    moneyUnit: z.literal("cents"),
    sourceCurrency: currency,
    rows: z.array(z.strictObject({ ...product, ...salesTotals, currency })),
  }),
  z.strictObject({
    ...base,
    sourceKind: z.literal("inventory"),
    requestedFilters: inventoryStockInputSchema.safeExtend({ analysis: z.never().optional() }),
    responseWindow: z.null(),
    sourceMetadata: z.strictObject({
      pages: z.array(paginationSchema).min(1).max(ADMIN_ANALYSIS_LIMITS.inventoryPages),
      validatedPrefix: z.literal(true).optional(),
    }),
    rows: z.array(z.strictObject({
      ...product,
      stock: count,
      inStock: z.boolean(),
      lowStock: z.boolean(),
      updatedAt: z.string(),
    })).max(ADMIN_ANALYSIS_LIMITS.inventoryRows),
  }),
]).refine(artifact => artifact.coverage.fetchedCount >= artifact.rows.length &&
  artifact.coverage.shownCount <= artifact.rows.length, "Invalid artifact row counts.");

export const adminAnalysisReportRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("return-rate") }),
  z.strictObject({ kind: z.literal("low-stock-top-sellers"), topN: count.min(1).max(ADMIN_ANALYSIS_LIMITS.reportRows).default(5) }),
]);

const sourceReference = z.strictObject({ sourceKind: adminAnalysisSourceKindSchema, artifactId, digest });
export const adminAnalysisManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  request: adminAnalysisReportRequestSchema,
  artifacts: z.array(sourceReference.extend({ path: id })).length(2),
});

const reportSource = sourceReference.extend({
  sourceKind: adminAnalysisSourceKindSchema.exclude(["support"]),
  fetchedAt: adminAnalysisIdentitySchema.shape.fetchedAt.optional(),
  responseWindow: window.nullable(),
  coverage: coverage.omit({ shownCount: true }),
});
const returnStatus = z.enum([
  "ranked", "none_observed", "zero_sales", "sales_unavailable", "conflicting_sales",
  "conflicting_returns", "return_units_out_of_range", "returns_unavailable", "window_mismatch",
]);
const stockStatus = z.enum([
  "low_stock", "out_of_stock", "in_stock", "inventory_unavailable",
  "outside_inventory_filter", "conflicting_inventory",
]);

const returnRow = z.strictObject({
  ...product,
  salesCurrency: currency.nullable(),
  status: returnStatus,
  returnedUnits: count.nullable(),
  soldUnits: count.nullable(),
  percent: z.number().nonnegative().nullable(),
});
const stockRow = z.strictObject({
  ...product,
  rank: count.min(1),
  soldUnits: count,
  status: stockStatus,
  stock: count.nullable(),
  lowStock: z.boolean().nullable(),
  inStock: z.boolean().nullable(),
  updatedAt: z.string().nullable(),
});

const reportBase = {
  schemaVersion: z.literal(1),
  sources: z.array(reportSource).length(2),
  coverage: z.strictObject({ state: coverageState, reasons }),
  sourceCurrency: currency,
  totalRowCount: count,
};
export const adminAnalysisReportSchema = z.union([
  z.strictObject({
    ...reportBase,
    request: adminAnalysisReportRequestSchema.options[0],
    helperVersion: z.literal(["return-rate@1", "return-rate@2"]),
    selection: z.strictObject({
      status: z.literal("completed"), decision: z.literal("approved"), timestamp: z.literal("createdAt"),
    }),
    measure: z.literal("Return units per unit sold in the reporting window"),
    outcome: z.enum(["calculated", "window_mismatch", "returns_unavailable"]),
    counts: z.partialRecord(returnStatus, count),
    rows: z.array(returnRow).max(ADMIN_ANALYSIS_LIMITS.reportRows),
  }),
  z.strictObject({
    ...reportBase,
    request: adminAnalysisReportRequestSchema.options[1],
    helperVersion: z.literal(["low-stock-top-sellers@1", "low-stock-top-sellers@2"]),
    counts: z.partialRecord(stockStatus, count),
    rows: z.array(stockRow).max(ADMIN_ANALYSIS_LIMITS.reportRows),
  }),
]).refine(report => report.rows.length <= report.totalRowCount &&
  Object.values(report.counts).reduce((sum, count) => sum + count, 0) === report.totalRowCount,
"Invalid report row counts.");

export type AdminAnalysisSourceKind = z.infer<typeof adminAnalysisSourceKindSchema>;
export type AdminAnalysisIdentity = z.infer<typeof adminAnalysisIdentitySchema>;
export type AdminAnalysisCoverageReason = z.infer<typeof adminAnalysisCoverageReasonSchema>;
export type AdminAnalysisArtifact = z.infer<typeof adminAnalysisArtifactSchema>;
export type AdminAnalysisReportRequest = z.input<typeof adminAnalysisReportRequestSchema>;
export type AdminAnalysisManifest = z.input<typeof adminAnalysisManifestSchema>;
export type AdminAnalysisReport = z.infer<typeof adminAnalysisReportSchema>;
