import { z } from "zod";
import { ADMIN_ANALYSIS_LIMITS, adminAnalysisReportSchema } from "./admin-analysis-contract";

const id = z.string().min(1).max(256);
const bytes = (value: string) => new TextEncoder().encode(value).byteLength;
const boundedText = (limit: number) => z.string().max(limit).refine(value => bytes(value) <= limit);
const description = z.string().trim().min(1).max(200);
const artifactIds = z.array(z.string().regex(/^analysis_[a-f0-9]{64}$/)).max(10)
  .refine(ids => new Set(ids).size === ids.length, "Select each artifact once.");

export const bashInputSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("report"), description, artifactIds: artifactIds.refine(ids => ids.length === 2),
    reportKind: z.enum(["return-rate", "low-stock-top-sellers"]),
    topN: z.int().min(1).max(20).optional(),
  }).refine(input => input.reportKind !== "return-rate" || input.topN === undefined),
  z.strictObject({
    mode: z.literal("script"), description, artifactIds,
    script: boundedText(8192).refine(value => value.trim().length > 0 && !value.includes("\0")),
  }),
]);

const reference = { operationId: id, assistantId: id, toolCallId: id };
const commandDetail = {
  ...reference,
  exitCode: z.int().nullable(), stdout: boundedText(16 * 1024), stderr: boundedText(16 * 1024),
  truncated: z.boolean(), message: z.string().max(240).optional(), durationMs: z.int().nonnegative().optional(),
};

const reportPreviewFields = {
  shownRowCount: z.int().min(0).max(ADMIN_ANALYSIS_LIMITS.previewRows),
  availableRowCount: z.int().min(0).max(ADMIN_ANALYSIS_LIMITS.reportRows),
};
const previewSchemas = adminAnalysisReportSchema.options.map(schema => schema.safeExtend(reportPreviewFields));
const reportPreviewSchema = z.union(previewSchemas as [(typeof previewSchemas)[number], (typeof previewSchemas)[number]])
  .refine(report => report.rows.length === report.shownRowCount && report.availableRowCount >= report.shownRowCount);

export const bashOutputSchema = z.strictObject({
  ...commandDetail,
  status: z.enum(["completed", "failed", "uncertain"]), verified: z.boolean(), report: reportPreviewSchema.optional(),
}).refine(value => bytes(JSON.stringify(value)) <= 3072 && value.verified === !!value.report &&
  (!value.verified || (value.status === "completed" && value.exitCode === 0)));

export const adminOperationStatusSchema = z.strictObject({
  ...commandDetail,
  command: boundedText(512).optional(),
  status: z.enum(["queued", "running", "completed", "failed", "uncertain"]),
  report: adminAnalysisReportSchema.optional(),
});

export const saveMemoryInputSchema = z.strictObject({
  key: z.string().trim().min(1).max(80).refine(value => !/[\p{Cc}\p{Cf}]/u.test(value)),
  kind: z.enum(["preference", "correction", "context"]),
  text: z.string().trim().min(1).max(400),
});
export const saveMemoryOutputSchema = z.strictObject({
  ...reference, status: z.enum(["saved", "failed", "uncertain"]),
  revision: z.int().positive().optional(), key: z.string().max(80).optional(), message: z.string().max(240).optional(),
}).refine(value => bytes(JSON.stringify(value)) <= 1024 &&
  (value.status !== "saved" || (value.revision !== undefined && value.key !== undefined)));

export const adminAnalysisPageSchema = z.int().min(1).max(ADMIN_ANALYSIS_LIMITS.reportRows);
const analysisPagination = { page: adminAnalysisPageSchema.optional(), nextPage: adminAnalysisPageSchema.optional() };

export const getAnalysisResultInputSchema = z.strictObject({
  assistantId: id, toolCallId: id, page: analysisPagination.page, productId: id.optional(),
}).refine(input => input.page === undefined || input.productId === undefined);
export const getAnalysisResultOutputSchema = z.union([
  z.strictObject({ status: z.literal("unavailable"), message: z.string().max(240), ...analysisPagination }),
  z.strictObject({ ...reference, status: z.literal("historical"), report: reportPreviewSchema, ...analysisPagination }),
]).refine(value => bytes(JSON.stringify(value)) <= ADMIN_ANALYSIS_LIMITS.reportPreviewBytes &&
  (value.nextPage === undefined || (value.page !== undefined && value.nextPage === value.page + 1)));

export type BashInput = z.infer<typeof bashInputSchema>;
export type BashOutput = z.infer<typeof bashOutputSchema>;
export type SaveMemoryInput = z.infer<typeof saveMemoryInputSchema>;
export type SaveMemoryOutput = z.infer<typeof saveMemoryOutputSchema>;
export type GetAnalysisResultOutput = z.infer<typeof getAnalysisResultOutputSchema>;
export type AdminOperationStatus = z.infer<typeof adminOperationStatusSchema>;
export type ReportPreview = z.infer<typeof reportPreviewSchema>;
