import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  inventoryStockInputSchema,
  returnsHistoryInputSchema,
  returnsHistoryOutputSchema,
  salesAnalyticsInputSchema,
  salesAnalyticsOutputSchema,
  supportTicketsInputSchema, supportTicketsOutputSchema,
  type SupportTicketsInput, type SupportTicketsOutput,
  type InventoryStockInput,
  type InventoryStockOutput,
  type ReturnsHistoryInput,
  type ReturnsHistoryOutput,
  type SalesAnalyticsInput,
  type SalesAnalyticsOutput,
} from "./admin-contract";
import {
  ADMIN_ANALYSIS_LIMITS as limits,
  adminAnalysisArtifactSchema,
  adminAnalysisIdentitySchema,
  adminAnalysisManifestSchema,
  adminAnalysisReportRequestSchema,
  adminAnalysisReportSchema,
  readInventoryAnalysisPage,
  type AdminAnalysisArtifact,
  type AdminAnalysisCoverageReason,
  type AdminAnalysisIdentity,
  type AdminAnalysisManifest,
  type AdminAnalysisReport,
  type AdminAnalysisReportRequest,
} from "./admin-analysis-contract";
import {
  analysisBound,
  analysisDigest,
  analysisSourceKinds,
  analysisWindow,
  compareAnalysisInstants,
  consistentStock,
  eligibleReturnTimestampIssue,
  groupAnalysisProducts,
  groupAnalysisReturns,
  runAdminAnalysisReport,
} from "./admin-analysis-helper.mjs";

type Artifact<Kind extends AdminAnalysisArtifact["sourceKind"]> = Extract<AdminAnalysisArtifact, { sourceKind: Kind }>;
type InventoryPage = { requestedFilters: InventoryStockInput; result: InventoryStockOutput };

export type AdminAnalysisInput =
  | { sourceKind: "support"; requestedFilters: SupportTicketsInput; result: SupportTicketsOutput }
  | { sourceKind: "returns"; requestedFilters: ReturnsHistoryInput; result: ReturnsHistoryOutput }
  | { sourceKind: "sales"; requestedFilters: SalesAnalyticsInput; result: SalesAnalyticsOutput }
  | ({ sourceKind: "inventory" } & InventoryPage)
  | { sourceKind: "inventory"; requestedFilters: InventoryStockInput; pages: readonly InventoryPage[] };

type Coverage = AdminAnalysisArtifact["coverage"];
export type AdminAnalysisArtifactPreview = {
  artifactId: string;
  sourceKind: AdminAnalysisArtifact["sourceKind"];
  responseWindow: AdminAnalysisArtifact["responseWindow"];
  coverage: Coverage;
  sourceCount: number;
  sourceCurrency?: string;
  moneyUnit?: "cents";
  stagedCount: number;
  omittedCount: number;
  rows: AdminAnalysisArtifact["rows"][number][];
};

export type PreparedAdminAnalysisArtifact = {
  artifact: AdminAnalysisArtifact;
  json: string;
  digest: string;
  preview: AdminAnalysisArtifactPreview;
};

export class AdminAnalysisLimitError extends Error {
  readonly limit: "artifact_bytes" | "artifact_preview_bytes" | "inventory_pages" | "inventory_rows" | "report_preview_bytes";

  constructor(limit: AdminAnalysisLimitError["limit"]) {
    super("Analysis exceeds its size limits. Narrow the date range or product selection.");
    this.name = "AdminAnalysisLimitError";
    this.limit = limit;
  }
}

const byteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const maxSafeInteger = BigInt(Number.MAX_SAFE_INTEGER);
const sum = (left: bigint, right: number) => left + BigInt(right);
const safeTotal = (value: bigint) => value > maxSafeInteger ? null : Number(value);
const documentedHistoryMs = 180 * 24 * 60 * 60 * 1000;

const returnsResult = returnsHistoryOutputSchema.options[0];
const salesResult = salesAnalyticsOutputSchema.options[0];

function artifactId(identity: AdminAnalysisIdentity, sourceKind: AdminAnalysisInput["sourceKind"]) {
  return `analysis_${analysisDigest(JSON.stringify([identity.conversationId, identity.runId, identity.toolCallId, sourceKind]))}`;
}

function coverage(fetchedCount: number, partial: AdminAnalysisCoverageReason[], unknown: AdminAnalysisCoverageReason[] = [],
  notes: AdminAnalysisCoverageReason[] = []): Coverage {
  return {
    fetchedCount,
    shownCount: 0,
    state: partial.length > 0 ? "partial" : unknown.length > 0 ? "unknown" : "complete",
    reasons: [...new Set([...partial, ...unknown, ...notes])],
  };
}

function dateCoverage(requested: { from?: string; to?: string }, actual: NonNullable<ReturnType<typeof analysisWindow>>, fetchedAt: string) {
  const partial: AdminAnalysisCoverageReason[] = [];
  const unknown: AdminAnalysisCoverageReason[] = [];
  const from = analysisBound(requested.from);
  const to = analysisBound(requested.to, true);
  if ((from && compareAnalysisInstants(from, actual.from) !== 0) || (to && compareAnalysisInstants(to, actual.to) !== 0)) {
    partial.push("requested_window_differs");
  }
  // Be conservative about windows beyond the documented history.
  const observed = analysisBound(fetchedAt);
  if (observed && compareAnalysisInstants(actual.from, { ...observed, milliseconds: observed.milliseconds - documentedHistoryMs }) <= 0) {
    unknown.push("outside_documented_history");
  }
  return { partial, unknown };
}

function buildSupport(identity: AdminAnalysisIdentity, input: Extract<AdminAnalysisInput, { sourceKind: "support" }>): Artifact<"support"> | null {
  const { analysis: _analysis, ...requestedFilters } = supportTicketsInputSchema.parse(input.requestedFilters);
  const actual = analysisWindow(input.result.meta);
  if (!actual) return null;
  const { data, meta: { from, to, count } } = supportTicketsOutputSchema.options[0].parse(input.result);
  const { partial, unknown } = dateCoverage(requestedFilters, actual, identity.fetchedAt);
  const effectiveLimit = requestedFilters.limit ?? 25;
  const rows = data.map(({ id, status, priority, category, assignee, createdAt, updatedAt, lastMessageAt }) => ({
    id, status, priority, category, assignee, createdAt, updatedAt, lastMessageAt,
  }));
  if (rows.length >= effectiveLimit) partial.push("support_limit_reached");
  if (count !== rows.length) partial.push("support_count_mismatch");
  if (new Set(rows.map(row => row.id)).size !== rows.length) partial.push("support_duplicate_tickets");
  for (const key of ["status", "priority", "category", "assignee"] as const) {
    if (requestedFilters[key] && rows.some(row => row[key] !== requestedFilters[key])) partial.push("support_filter_mismatch");
  }
  for (const row of rows) {
    if ([row.createdAt, row.updatedAt, row.lastMessageAt].some(value => value.length <= 10 || !analysisBound(value))) {
      unknown.push("support_timestamp_invalid");
    }
    const created = analysisBound(row.createdAt);
    if (created && (compareAnalysisInstants(created, actual.from) < 0 || compareAnalysisInstants(created, actual.to) > 0)) {
      partial.push("support_timestamp_outside_window");
    }
  }
  return {
    ...identity, schemaVersion: 1, sourceKind: input.sourceKind, artifactId: artifactId(identity, input.sourceKind),
    requestedFilters, responseWindow: { from, to }, sourceMetadata: { count, effectiveLimit, timestamp: "createdAt" },
    coverage: coverage(rows.length, partial, unknown), rows,
  };
}

function buildReturns(identity: AdminAnalysisIdentity, input: Extract<AdminAnalysisInput, { sourceKind: "returns" }>): Artifact<"returns"> | null {
  const { analysis: _analysis, ...requestedFilters } = returnsHistoryInputSchema.parse(input.requestedFilters);
  const actual = analysisWindow(input.result.meta);
  if (!actual) return null;
  const { data, meta } = returnsResult.parse(input.result);
  const { from, to, count } = meta;
  const responseWindow = { from, to };
  const { partial, unknown } = dateCoverage(requestedFilters, actual, identity.fetchedAt);
  const effectiveLimit = requestedFilters.limit ?? 25;
  const rows = data.map(({ id, status, decision, createdAt, refundAmount, items }) => ({
    id, status, decision, createdAt, refundAmount, items,
  }));
  // Documented count is the size of data, so it cannot prove completeness at the limit.
  if (rows.length >= effectiveLimit) partial.push("returns_limit_reached");
  if (count !== rows.length) partial.push("returns_count_mismatch");
  if ((requestedFilters.status && requestedFilters.status !== "completed") ||
    (requestedFilters.decision && requestedFilters.decision !== "approved")) {
    partial.push("returns_selection_excludes_eligible");
  }
  if (rows.some(row => (requestedFilters.status && row.status !== requestedFilters.status) ||
    (requestedFilters.decision && row.decision !== requestedFilters.decision))) partial.push("returns_filter_mismatch");
  if ([...groupAnalysisReturns(rows).values()].some(records => records.length > 1)) partial.push("conflicting_returns");
  for (const row of rows) {
    const issue = eligibleReturnTimestampIssue(row, actual);
    if (issue && !partial.includes(issue)) partial.push(issue);
  }

  return {
    ...identity, schemaVersion: 1, sourceKind: input.sourceKind, artifactId: artifactId(identity, input.sourceKind),
    requestedFilters, responseWindow, sourceMetadata: { count, effectiveLimit, timestamp: "createdAt" },
    moneyUnit: "cents", coverage: coverage(rows.length, partial, unknown, ["refund_currency_not_supplied"]), rows,
  };
}

function buildSales(identity: AdminAnalysisIdentity, input: Extract<AdminAnalysisInput, { sourceKind: "sales" }>): Artifact<"sales"> | null {
  const { analysis: _analysis, ...requestedFilters } = salesAnalyticsInputSchema.parse(input.requestedFilters);
  const actual = analysisWindow(input.result.meta);
  if (!actual) return null;
  const { data, meta } = salesResult.parse(input.result);
  const { from, to, count, days, currency, totals } = meta;
  const responseWindow = { from, to };
  const { partial, unknown } = dateCoverage(requestedFilters, actual, identity.fetchedAt);
  const rows = data.map(({ productId, product, unitsSold, ordersCount, revenue, currency }) => ({
    productId, productName: product.name || null, unitsSold, ordersCount, revenue, currency,
  }));
  const currencyTotals = new Map<string, bigint>();
  const unitsSold = safeTotal(rows.reduce((total, row) => sum(total, row.unitsSold), BigInt(0)));
  const ordersCount = safeTotal(rows.reduce((total, row) => sum(total, row.ordersCount), BigInt(0)));
  for (const row of rows) {
    const code = row.currency.toUpperCase();
    currencyTotals.set(code, sum(currencyTotals.get(code) ?? BigInt(0), row.revenue));
  }
  const revenueByCurrency = [...currencyTotals.keys()].sort().map(currency => ({
    currency, revenue: safeTotal(currencyTotals.get(currency)!),
  }));
  const matchingCurrency = revenueByCurrency.every(row => row.currency === currency.toUpperCase());
  const revenue = revenueByCurrency.length ? revenueByCurrency[0].revenue : 0;
  const rowTotals = { unitsSold, ordersCount, revenueByCurrency };

  if (count !== rows.length) partial.push("sales_count_mismatch");
  if (!matchingCurrency) partial.push("sales_currency_mismatch");
  if (unitsSold === null || ordersCount === null || revenueByCurrency.some(row => row.revenue === null)) {
    partial.push("sales_totals_out_of_range");
  }
  if (unitsSold !== totals.unitsSold || ordersCount !== totals.ordersCount || (matchingCurrency && revenue !== totals.revenue)) {
    partial.push("sales_totals_mismatch");
  }
  if (requestedFilters.productId) {
    partial.push("sales_filtered");
    if (rows.some(row => row.productId !== requestedFilters.productId)) partial.push("sales_product_filter_mismatch");
  }
  const groups = groupAnalysisProducts(rows);
  if (groups.size !== rows.length) partial.push("duplicate_sales");
  if ([...groups.values()].some(records => records.length > 1)) partial.push("conflicting_sales");

  return {
    ...identity, schemaVersion: 1, sourceKind: input.sourceKind, artifactId: artifactId(identity, input.sourceKind),
    requestedFilters, responseWindow, sourceMetadata: {
      count, days, totals: { unitsSold: totals.unitsSold, ordersCount: totals.ordersCount, revenue: totals.revenue }, rowTotals,
    },
    moneyUnit: "cents", sourceCurrency: currency, coverage: coverage(rows.length, partial, unknown), rows,
  };
}

function buildInventory(identity: AdminAnalysisIdentity, input: Extract<AdminAnalysisInput, { sourceKind: "inventory" }>): Artifact<"inventory"> | null {
  const { analysis: _analysis, ...requestedFilters } = inventoryStockInputSchema.parse(input.requestedFilters);
  const pages = "pages" in input ? input.pages : [input];
  if (pages.length > limits.inventoryPages) throw new AdminAnalysisLimitError("inventory_pages");
  if (pages.length === 0) return null;
  const rows: Artifact<"inventory">["rows"] = [];
  const pagination: Artifact<"inventory">["sourceMetadata"]["pages"] = [];
  const partial = new Set<AdminAnalysisCoverageReason>();
  const notes: AdminAnalysisCoverageReason[] = [];
  const { page: firstPage, ...filters } = requestedFilters;
  const first = firstPage ?? 1;
  const limit = filters.limit ?? 50;

  for (const [index, page] of pages.entries()) {
    const parsed = inventoryStockInputSchema.safeParse(page.requestedFilters);
    const checked = parsed.success ? parsed.data : null;
    const { page: requestedPage, analysis: _analysis, ...pageFilters } = checked ?? {};
    if (!checked || JSON.stringify(pageFilters) !== JSON.stringify(filters) || (requestedPage ?? 1) !== first + index) {
      partial.add("inventory_pagination_inconsistent");
      break;
    }
    if (index === 0 && page.result.data.length > limits.inventoryRows) throw new AdminAnalysisLimitError("inventory_rows");
    const candidate = readInventoryAnalysisPage(page.result, first + index, limit, pagination.at(-1));
    if (candidate.reason) {
      partial.add(candidate.reason);
      break;
    }
    const { data, pagination: current } = candidate;
    if (rows.length + data.length > limits.inventoryRows) throw new AdminAnalysisLimitError("inventory_rows");
    pagination.push(current);
    for (const { productId, product, stock, inStock, lowStock, updatedAt } of data) {
      const row = { productId, productName: product.name || null, stock, inStock, lowStock, updatedAt };
      if (!consistentStock(row) || (filters.lowStock !== undefined && filters.lowStock !== lowStock) ||
        (filters.inStock !== undefined && filters.inStock !== inStock) ||
        (filters.productIds && !filters.productIds.includes(productId))) partial.add("inventory_observation_inconsistent");
      rows.push(row);
    }
  }

  const last = pagination.at(-1);
  if (!last) return null;
  if (first > 1 || last.hasNextPage || last.page < last.totalPages) partial.add("inventory_pages_incomplete");
  if (last.hasNextPage && pagination.length === limits.inventoryPages) partial.add("inventory_page_limit_reached");
  if (last.hasNextPage && rows.length === limits.inventoryRows) partial.add("inventory_row_limit_reached");
  if (pagination.length > 1) notes.push("inventory_not_atomic");
  if (filters.productIds || filters.lowStock !== undefined || filters.inStock !== undefined) notes.push("inventory_filtered");
  const groups = groupAnalysisProducts(rows);
  if (groups.size !== rows.length) partial.add("inventory_duplicate_products");
  if ([...groups.values()].some(records => records.length > 1)) partial.add("inventory_conflicting_products");

  return {
    ...identity, schemaVersion: 1, sourceKind: input.sourceKind, artifactId: artifactId(identity, input.sourceKind),
    requestedFilters, responseWindow: null, sourceMetadata: { pages: pagination, validatedPrefix: true },
    coverage: coverage(rows.length, [...partial], [], notes), rows: [...groups.values()].flat(),
  };
}

function artifactPreview(artifact: AdminAnalysisArtifact): AdminAnalysisArtifactPreview {
  const preview: AdminAnalysisArtifactPreview = {
    artifactId: artifact.artifactId,
    sourceKind: artifact.sourceKind,
    responseWindow: artifact.responseWindow,
    coverage: { ...artifact.coverage, shownCount: 0 },
    sourceCount: artifact.sourceKind === "inventory" ? artifact.sourceMetadata.pages[0].total : artifact.sourceMetadata.count,
    stagedCount: artifact.rows.length,
    omittedCount: artifact.coverage.fetchedCount,
    rows: [],
  };
  if ("moneyUnit" in artifact) preview.moneyUnit = artifact.moneyUnit;
  if (artifact.sourceKind === "sales") preview.sourceCurrency = artifact.sourceCurrency;
  if (byteLength(preview) > limits.artifactPreviewBytes) throw new AdminAnalysisLimitError("artifact_preview_bytes");
  for (const row of artifact.rows.slice(0, limits.previewRows)) {
    preview.rows.push(row);
    preview.coverage.shownCount++;
    preview.omittedCount--;
    if (byteLength(preview) > limits.artifactPreviewBytes) {
      preview.rows.pop();
      preview.coverage.shownCount--;
      preview.omittedCount++;
      break;
    }
  }
  return preview;
}

/** Pass identity and fetchedAt captured by the authorized, durable store-read step. */
export function prepareAdminAnalysisArtifact(identity: AdminAnalysisIdentity, input: AdminAnalysisInput): PreparedAdminAnalysisArtifact | null {
  const binding = adminAnalysisIdentitySchema.parse(identity);
  const projected = input.sourceKind === "support" ? buildSupport(binding, input)
    : input.sourceKind === "returns" ? buildReturns(binding, input)
    : input.sourceKind === "sales" ? buildSales(binding, input) : buildInventory(binding, input);
  if (!projected) return null;
  const artifact = adminAnalysisArtifactSchema.parse(projected);
  const preview = artifactPreview(artifact);
  artifact.coverage.shownCount = preview.coverage.shownCount;
  const { json, digest } = serializeArtifact(artifact);
  return { artifact, json, digest, preview };
}

function serializeArtifact(artifact: AdminAnalysisArtifact) {
  if (artifact.artifactId !== artifactId(artifact, artifact.sourceKind)) {
    throw new Error("Analysis artifact does not match its server-owned identity.");
  }
  const json = JSON.stringify(artifact);
  if (Buffer.byteLength(json, "utf8") > limits.artifactBytes) throw new AdminAnalysisLimitError("artifact_bytes");
  return { json, digest: analysisDigest(json) };
}

/** Pure report calculation for fixture verification. Production invokes the installed helper in Sandbox. */
export function computeAdminAnalysisReport(request: AdminAnalysisReportRequest, inputs: readonly AdminAnalysisArtifact[]): AdminAnalysisReport {
  const normalized = adminAnalysisReportRequestSchema.parse(request);
  const entries = inputs.map(input => {
    const artifact = adminAnalysisArtifactSchema.parse(input);
    return { artifact, digest: serializeArtifact(artifact).digest };
  });
  return adminAnalysisReportSchema.parse(runAdminAnalysisReport(normalized, entries));
}

/** Install as a protected .mjs file and invoke Node with the server-owned manifest path. */
export function getAdminAnalysisHelperSource(): string {
  return readFileSync(join(process.cwd(), "lib", "admin-analysis-helper.mjs"), "utf8");
}

/** Use for stdout from the application-selected helper and its trusted manifest only. */
export function parseAdminAnalysisReport(stdout: string, expected: AdminAnalysisManifest): AdminAnalysisReport {
  if (Buffer.byteLength(stdout, "utf8") > limits.reportBytes) throw new Error("Analysis report exceeds the byte limit.");
  const manifest = adminAnalysisManifestSchema.parse(expected);
  const report = adminAnalysisReportSchema.parse(JSON.parse(stdout));
  const kinds = analysisSourceKinds(manifest.request.kind);
  if (JSON.stringify(report.request) !== JSON.stringify(manifest.request) ||
    !kinds.every((kind, index) => {
      const actual = report.sources[index];
      const bound = manifest.artifacts.find(source => source.sourceKind === kind);
      return bound && kind === actual.sourceKind && bound.artifactId === actual.artifactId && bound.digest === actual.digest;
    })) {
    throw new Error("Analysis report does not match the selected request and artifact digests.");
  }
  return report;
}

export type AdminAnalysisReportPreview = AdminAnalysisReport & { shownRowCount: number; availableRowCount: number };

export function previewAdminAnalysisReport(report: AdminAnalysisReport, byteBudget: number = limits.reportPreviewBytes): AdminAnalysisReportPreview {
  const { rows } = report;
  const budget = Math.min(limits.reportPreviewBytes, byteBudget);
  const preview = {
    ...report, rows: rows.slice(0, limits.previewRows),
    shownRowCount: Math.min(rows.length, limits.previewRows), availableRowCount: rows.length,
  };
  if (!Number.isSafeInteger(budget)) throw new AdminAnalysisLimitError("report_preview_bytes");
  while (preview.rows.length > 0 && byteLength(preview) > budget) {
    preview.rows.pop();
    preview.shownRowCount--;
  }
  if (byteLength(preview) > budget) throw new AdminAnalysisLimitError("report_preview_bytes");
  return preview as AdminAnalysisReportPreview;
}
