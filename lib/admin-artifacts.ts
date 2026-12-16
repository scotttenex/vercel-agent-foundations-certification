import { FatalError } from "workflow";
import {
  adminAnalysisPreviewSchema,
  type ReturnsHistoryInput, type ReturnsHistoryOutput,
  type SalesAnalyticsInput, type SalesAnalyticsOutput,
  type InventoryStockInput, type InventoryStockOutput,
} from "./admin-contract";
import type { AdminAnalysisInput } from "./admin-analysis";
import { ADMIN_ANALYSIS_LIMITS } from "./admin-analysis-contract";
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
  const output: Preview = {
    analysis: {
      sourceKind: artifact.sourceKind, fetchedCount: artifact.coverage.fetchedCount,
      shownCount: 0, omittedCount: artifact.rows.length,
      coverage: { state: artifact.coverage.state, reasons: artifact.coverage.reasons },
      responseWindow: artifact.responseWindow,
      ...(artifact.sourceKind === "sales" ? { sourceCurrency: artifact.sourceCurrency } : {}),
      ...("artifactId" in staged ? { artifactId: staged.artifactId } : { artifactUnavailable: staged.error }),
    },
    data: [], notice: "Source-backed calculation input. Preview only; omitted rows remain in the workspace. Stock observations are current, not a historical snapshot.",
  };
  // Bound the WHOLE result, including coverage and ownership handle. Keep rows
  // intact: never silently truncate a field or alter a calculation input.
  for (const row of preview.rows.slice(0, 3)) {
    const candidate = { ...output, analysis: { ...output.analysis, shownCount: output.data.length + 1,
      omittedCount: artifact.rows.length - output.data.length - 1 }, data: [...output.data, row] };
    if (!adminAnalysisPreviewSchema.safeParse(candidate).success) break;
    Object.assign(output, candidate);
  }
  return adminAnalysisPreviewSchema.parse(output);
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
  const pages = [{ requestedFilters, result: first }];
  const seen = new Set<number>();
  let current = first;
  let rows = first.data.length;
  while (current.meta?.pagination.hasNextPage && pages.length < ADMIN_ANALYSIS_LIMITS.inventoryPages && rows < ADMIN_ANALYSIS_LIMITS.inventoryRows) {
    const pagination = current.meta.pagination;
    if (seen.has(pagination.page) || pagination.page !== (pages.at(-1)!.requestedFilters.page ?? 1)) break;
    seen.add(pagination.page);
    const nextFilters = { ...requestedFilters, page: pagination.page + 1 };
    const next = await load({ ...nextFilters, analysis: true });
    pages.push({ requestedFilters: nextFilters, result: next });
    rows += next.data.length;
    current = next;
    if (!next.meta || next.meta.pagination.page !== nextFilters.page) break;
  }
  return prepare(context, toolCallId, first.analysisFetchedAt, { sourceKind: "inventory", requestedFilters,
    pages: pages.map(page => {
      const { analysisFetchedAt: _time, ...records } = page.result;
      return { requestedFilters: page.requestedFilters, result: records };
    }) });
}
