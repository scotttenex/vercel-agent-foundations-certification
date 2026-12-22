import { FatalError } from "workflow";
import {
  adminAnalysisPreviewSchema,
  type SupportTicketsInput, type SupportTicketsOutput,
  type ReturnsHistoryInput, type ReturnsHistoryOutput,
  type SalesAnalyticsInput, type SalesAnalyticsOutput,
  type InventoryStockInput, type InventoryStockOutput,
} from "./admin-contract";
import type { AdminAnalysisInput } from "./admin-analysis";
import { ADMIN_ANALYSIS_LIMITS, readInventoryAnalysisPage } from "./admin-analysis-contract";
import { readAdminIdentity } from "./admin-auth";
import type { AdminWorkspaceContext } from "./admin-sandbox";

type Observed<T> = T & { analysisFetchedAt?: string };
type Preview = ReturnType<typeof adminAnalysisPreviewSchema.parse>;

async function prepareArtifactStep(context: AdminWorkspaceContext, toolCallId: string, fetchedAt: string, input: AdminAnalysisInput) {
  "use step";
  await readAdminIdentity(context.authId, context.ownerHash);
  const { prepareAdminAnalysisArtifact } = await import("./admin-analysis");
  try {
    return { prepared: prepareAdminAnalysisArtifact({ conversationId: context.id, runId: context.runId, toolCallId, fetchedAt }, input) };
  } catch {
    return { prepared: null, error: "The calculation input exceeds its limits or contains inconsistent records. Narrow the selection." };
  }
}

async function stageArtifactStep(context: AdminWorkspaceContext, toolCallId: string, artifact: unknown) {
  "use step";
  const { stageAdminArtifact } = await import("./admin-sandbox");
  return stageAdminArtifact(context, toolCallId, artifact);
}

async function prepare(context: AdminWorkspaceContext, toolCallId: string, fetchedAt: string | undefined, input: AdminAnalysisInput): Promise<Preview> {
  if (!fetchedAt) throw new FatalError("The store observation time is missing. Fetch fresh records before calculating.");
  const result = await prepareArtifactStep(context, toolCallId, fetchedAt, input);
  if (!result.prepared) {
    return adminAnalysisPreviewSchema.parse({
      analysis: { sourceKind: input.sourceKind, fetchedCount: 0, shownCount: 0, omittedCount: 0,
        coverage: { state: "unknown", reasons: ["artifact_unavailable"] },
        artifactUnavailable: result.error ?? "No calculation input was prepared." },
      data: [], notice: "Calculation input unavailable. The original store lookup can still be requested without analysis mode.",
    });
  }
  const { artifact, preview } = result.prepared;
  const staged = await stageArtifactStep(context, toolCallId, artifact);
  const notice = (omittedCount: number) => "Source-backed calculation preview." +
    ("artifactId" in staged && omittedCount > 0 ? " The omitted rows remain in the workspace." : "") +
    (artifact.sourceKind === "inventory" ? " Stock was observed at lookup time." : "");
  const output: Preview = {
    analysis: {
      sourceKind: artifact.sourceKind, fetchedCount: artifact.coverage.fetchedCount,
      shownCount: 0, omittedCount: artifact.rows.length,
      coverage: { state: artifact.coverage.state, reasons: artifact.coverage.reasons },
      responseWindow: artifact.responseWindow,
      ...(artifact.sourceKind === "sales" ? { sourceCurrency: artifact.sourceCurrency } : {}),
      ...("artifactId" in staged ? { artifactId: staged.artifactId } : { artifactUnavailable: staged.error }),
    },
    data: [], notice: notice(artifact.rows.length),
  };
  // Bound the WHOLE result, including coverage and ownership handle. Keep rows
  // intact: never silently truncate a field or alter a calculation input.
  for (const row of preview.rows.slice(0, 3)) {
    const omittedCount = artifact.rows.length - output.data.length - 1;
    const candidate = { ...output, analysis: { ...output.analysis, shownCount: output.data.length + 1,
      omittedCount }, data: [...output.data, row], notice: notice(omittedCount) };
    if (!adminAnalysisPreviewSchema.safeParse(candidate).success) break;
    Object.assign(output, candidate);
  }
  return adminAnalysisPreviewSchema.parse(output);
}

export function prepareSupportAnalysis(context: AdminWorkspaceContext, toolCallId: string, input: SupportTicketsInput, result: Observed<SupportTicketsOutput>) {
  const { analysis: _analysis, ...requestedFilters } = input;
  const { analysisFetchedAt, ...records } = result;
  return prepare(context, toolCallId, analysisFetchedAt, { sourceKind: "support", requestedFilters, result: records });
}

export function prepareReturnsAnalysis(context: AdminWorkspaceContext, toolCallId: string, input: ReturnsHistoryInput, result: Observed<ReturnsHistoryOutput>) {
  const { analysis: _analysis, ...requestedFilters } = input;
  const { analysisFetchedAt, ...records } = result;
  return prepare(context, toolCallId, analysisFetchedAt, { sourceKind: "returns", requestedFilters, result: records });
}

export function prepareSalesAnalysis(context: AdminWorkspaceContext, toolCallId: string, input: SalesAnalyticsInput, result: Observed<SalesAnalyticsOutput>) {
  const { analysis: _analysis, ...requestedFilters } = input;
  const { analysisFetchedAt, ...records } = result;
  return prepare(context, toolCallId, analysisFetchedAt, { sourceKind: "sales", requestedFilters, result: records });
}

export async function prepareInventoryAnalysis(context: AdminWorkspaceContext, toolCallId: string, input: InventoryStockInput,
  first: Observed<InventoryStockOutput>, load: (input: InventoryStockInput) => Promise<Observed<InventoryStockOutput>>) {
  const { analysis: _analysis, ...requestedFilters } = input;
  const pages: { requestedFilters: InventoryStockInput; result: InventoryStockOutput }[] = [];
  let filters = requestedFilters;
  let observation = first;
  let previous: NonNullable<InventoryStockOutput["meta"]>["pagination"] | undefined;
  let rows = 0;
  while (pages.length < ADMIN_ANALYSIS_LIMITS.inventoryPages) {
    const { analysisFetchedAt: _time, ...result } = observation;
    pages.push({ requestedFilters: filters, result });
    const checked = readInventoryAnalysisPage(result, filters.page ?? 1, filters.limit ?? 50, previous);
    if (checked.reason) break;
    const { data, pagination } = checked;
    rows += data.length;
    if (!pagination.hasNextPage || pages.length === ADMIN_ANALYSIS_LIMITS.inventoryPages || rows >= ADMIN_ANALYSIS_LIMITS.inventoryRows) break;
    previous = pagination;
    filters = { ...requestedFilters, page: pagination.page + 1 };
    observation = await load({ ...filters, analysis: true });
  }
  return prepare(context, toolCallId, first.analysisFetchedAt, { sourceKind: "inventory", requestedFilters, pages });
}
