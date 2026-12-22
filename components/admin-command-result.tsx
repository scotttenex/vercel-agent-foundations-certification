"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import {
  adminOperationStatusSchema, bashInputSchema, bashOutputSchema, getAnalysisResultOutputSchema,
  saveMemoryInputSchema, saveMemoryOutputSchema, type ReportPreview,
} from "@/lib/admin-sandbox-contract";

export type AdminOperationScope = {
  conversationId: string;
  assistantId: string;
  toolCallId: string;
  access: boolean;
  reconnecting: boolean;
  onAccessLost?: () => void;
};

type OperationPart = {
  state: string;
  input?: unknown;
  output?: unknown;
};

type Coverage = { state: "complete" | "partial" | "unknown"; reasons: string[] };
const coverageLabels = { complete: "Complete", partial: "Partial", unknown: "Unknown" };
export const analysisSourceLabels = { support: "Support tickets", sales: "Sales", returns: "Returns", inventory: "Inventory" };
const reasonLabels: Record<string, string> = {
  actual_windows_differ: "The returned reporting windows differ",
  inventory_not_atomic: "Inventory was observed across multiple pages at different times",
  requested_window_differs: "The returned dates differ from the requested dates",
  support_limit_reached: "The support lookup reached its ticket limit",
  support_count_mismatch: "The reported ticket count differs from the number fetched",
  support_filter_mismatch: "Some tickets do not match the requested filters",
  support_timestamp_invalid: "Some ticket timestamps could not be verified",
  support_timestamp_outside_window: "Some tickets were created outside the reporting window",
  support_duplicate_tickets: "The lookup returned repeated ticket IDs",
  returns_limit_reached: "The returns lookup reached its record limit",
  returns_count_mismatch: "The reported returns count differs from the number of rows fetched",
  inventory_page_failed: "An inventory page could not be fetched",
  inventory_filtered: "The inventory lookup was restricted by filters",
  inventory_pagination_inconsistent: "Inventory pages could not be reconciled",
  sales_ranking_unavailable: "The sales ranking is unavailable because sales records conflict",
  return_timestamp_invalid: "An eligible return has an invalid timestamp",
  return_timestamp_outside_window: "An eligible return falls outside the reporting window",
};

export function AnalysisCoverage({ coverage }: { coverage: Coverage }) {
  return (
    <div className="space-y-1">
      <p>Coverage <span className="font-medium">{coverageLabels[coverage.state]}</span></p>
      {coverage.reasons.length > 0 && (
        <ul className="list-disc ps-4 text-muted-foreground">
          {coverage.reasons.map((reason, index) => (
            <li key={index}>{Object.hasOwn(reasonLabels, reason) ? reasonLabels[reason] : reason.replaceAll("_", " ")}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function AnalysisWindow({ window }: { window: { from: string; to: string } }) {
  return <><time dateTime={window.from}>{window.from}</time> to <time dateTime={window.to}>{window.to}</time></>;
}

const reportLabels = { "return-rate": "Product return rates", "low-stock-top-sellers": "Low-stock top sellers" };
const rowStatuses = {
  none_observed: "No eligible returns observed", zero_sales: "Zero sales",
  sales_unavailable: "Sales unavailable", conflicting_sales: "Conflicting sales records",
  conflicting_returns: "Conflicting returns records", return_units_out_of_range: "Returned units exceed the supported range",
  returns_unavailable: "Returns unavailable", window_mismatch: "Reporting windows differ",
  low_stock: "Low stock", out_of_stock: "Out of stock", in_stock: "In stock",
  inventory_unavailable: "Inventory unavailable", outside_inventory_filter: "Outside the inventory filter",
  conflicting_inventory: "Conflicting inventory records",
};
const percentFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

function ReportRows({ report }: { report: ReportPreview }) {
  if (!report.rows.length) return null;
  return (
    <ul aria-label="Report rows" className="divide-y rounded-md border px-3 [&>li]:py-2">
      {report.rows.map(row => (
        <li key={row.productId}>
          <h4 className="font-medium">{row.productName || row.productId}</h4>
          {row.productName && <p className="text-muted-foreground">{row.productId}</p>}
          {"returnedUnits" in row ? (
            <>
              <p>{row.returnedUnits ?? "Unknown"} returned units · {row.soldUnits ?? "Unknown"} sold units</p>
              <p>{row.percent !== null ? `${percentFormat.format(row.percent)}%` : "Rate unavailable"}
                {row.status !== "ranked" && ` · ${rowStatuses[row.status]}`}</p>
            </>
          ) : (
            <>
              <p>Sales rank {row.rank} · {row.soldUnits} units sold</p>
              <p>{row.stock !== null && `${row.stock} in stock · `}{rowStatuses[row.status]}</p>
              {row.updatedAt && <p className="text-muted-foreground">Record updated <time dateTime={row.updatedAt}>{row.updatedAt}</time></p>}
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

function ReportSummary({ report }: { report: ReportPreview }) {
  return (
    <div className="space-y-2">
      <h4 className="font-medium">{reportLabels[report.request.kind]}</h4>
      {"outcome" in report ? (
        <p>Approved, completed returned units divided by units sold in the same reporting window. Returns can relate to earlier purchases.</p>
      ) : <p>Inventory observations for the top {report.request.topN} products by units sold.</p>}
      {"outcome" in report && report.outcome !== "calculated" && (
        <p>{report.outcome === "window_mismatch" ? "The source windows differ, so a rate is unavailable." : "A rate is unavailable for this returns selection."}</p>
      )}
      <ul className="space-y-1 text-muted-foreground">
        {report.sources.map(source => (
          <li key={source.sourceKind}>
            {analysisSourceLabels[source.sourceKind]} · {source.coverage.fetchedCount} fetched
            {source.responseWindow && <> · <AnalysisWindow window={source.responseWindow} /></>}
            {" · "}{source.fetchedAt
              ? <>Observed <time dateTime={source.fetchedAt}>{source.fetchedAt}</time></> : "Observation time unavailable"}
          </li>
        ))}
      </ul>
      <p>Sales currency {report.sourceCurrency}</p>
      <AnalysisCoverage coverage={report.coverage} />
      <p>{report.shownRowCount} shown · {report.totalRowCount} report rows
        {report.availableRowCount < report.totalRowCount && ` · ${report.availableRowCount} available to view`}</p>
    </div>
  );
}

export function AdminHistoricalAnalysisResult({ output }: { output: unknown }) {
  const result = getAnalysisResultOutputSchema.safeParse(output);
  if (!result.success) {
    return <p role="status" className="text-sm">Historical calculation unavailable.</p>;
  }
  if (result.data.status === "unavailable") return <p role="status" className="text-sm">{result.data.message}</p>;
  const { report } = result.data;
  return (
    <section aria-label="Historical calculation" className={cardClass}>
      <h3 className="font-semibold">Historical calculation</h3>
      <ReportSummary report={report} />
      <ReportRows report={report} />
    </section>
  );
}

const cardClass = "min-w-0 max-w-full space-y-3 rounded-lg border bg-muted/20 p-3 text-sm leading-relaxed wrap-anywhere";
const focusClass = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

function CodeBlock({ label, value }: { label: string; value: string }) {
  // Preserve tabs and line breaks while making invisible control characters explicit.
  const escaped = value.replace(/[\p{Cc}\p{Cf}]/gu, character => character === "\n" || character === "\t"
    ? character : `\\u{${character.codePointAt(0)!.toString(16)}}`);
  return (
    <div className="min-w-0 space-y-1">
      <h4 className="font-medium">{label}</h4>
      <pre aria-label={label} tabIndex={0} className={`max-h-48 w-full min-w-0 max-w-full overflow-auto rounded-md border bg-muted/60 p-2 text-xs whitespace-pre ${focusClass}`}>
        <code>{escaped}</code>
      </pre>
    </div>
  );
}

function CommandOutput({ output }: { output: { exitCode: number | null; stdout: string; stderr: string; truncated: boolean; durationMs?: number } }) {
  return (
    <div className="min-w-0 space-y-2">
      <p>{output.exitCode === null ? "Exit code unavailable" : `Exit code ${output.exitCode}`}
        {output.durationMs !== undefined && ` · ${(output.durationMs / 1000).toLocaleString("en-US")} s`}</p>
      {output.truncated && <p className="font-medium">Command output was truncated.</p>}
      {output.stdout && <CodeBlock label="Standard output" value={output.stdout} />}
      {output.stderr && <CodeBlock label="Standard error" value={output.stderr} />}
    </div>
  );
}

const publicOperationSchema = adminOperationStatusSchema.omit({ report: true });
const responseSchema = z.strictObject({
  operation: publicOperationSchema.nullable(), analysis: getAnalysisResultOutputSchema.optional(),
});
type OperationResponse = z.infer<typeof responseSchema>;

function operationUrl(scope: AdminOperationScope) {
  const { conversationId, assistantId, toolCallId } = scope;
  const query = new URLSearchParams({ id: conversationId, assistantId, toolCallId });
  return `/api/admin/chat/operations?${query}`;
}

class OperationAccessError extends Error {
  constructor(readonly status: number) { super("Calculation status unavailable."); }
}

async function readOperation(url: string, signal: AbortSignal) {
  const response = await fetch(url, {
    method: "GET", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    throw new OperationAccessError(response.status);
  }
  if (!response.ok) throw new Error("Calculation status unavailable.");
  const lifecycle = response.headers.get("X-Admin-Operation-Lifecycle");
  return {
    data: responseSchema.parse(await response.json()),
    lifecycle: lifecycle === "pending" || lifecycle === "terminal" ? lifecycle : undefined,
  };
}

type ReadState = { data?: OperationResponse; error?: "retry" | "access"; polling?: boolean; terminal?: boolean };

function useOperationRead(url: string | undefined, poll: boolean, onAccessLost?: () => void) {
  const [manualCheck, setManualCheck] = useState<{ url: string; attempt: number; once: boolean }>();
  const attempt = manualCheck && manualCheck.url === url ? manualCheck.attempt : 0;
  const manual = manualCheck?.url === url && manualCheck?.once === true;
  const [result, setResult] = useState<ReadState & { url: string; attempt: number }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    async function check(endpoint: string) {
      try {
        const { data, lifecycle } = await readOperation(endpoint, controller.signal);
        if (controller.signal.aborted) return;
        const status = data.operation?.status;
        const pending = status === undefined || status === "queued" || status === "running" ||
          (status === "uncertain" && lifecycle === "pending");
        const polling = poll && !manual && lifecycle !== "terminal" && pending;
        setResult({ url: endpoint, attempt, data, polling, terminal: lifecycle === "terminal" });
        if (polling) {
          timeout = setTimeout(() => void check(endpoint), 3000);
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof OperationAccessError && error.status === 401) onAccessLost?.();
        setResult(previous => ({
          url: endpoint, attempt, data: previous?.url === endpoint ? previous.data : undefined,
          error: error instanceof OperationAccessError ? "access" : "retry",
        }));
      }
    }
    void check(url);
    return () => {
      controller.abort();
      clearTimeout(timeout);
    };
  }, [url, attempt, manual, poll, onAccessLost]);

  function refresh(once = manual) {
    if (url) setManualCheck(previous => ({ url, attempt: previous?.url === url ? previous.attempt + 1 : 1, once }));
  }

  return {
    data: result?.url === url ? result?.data : undefined,
    error: result?.url === url && result?.attempt === attempt ? result?.error : undefined,
    loading: !!url && (result?.url !== url || result.attempt !== attempt),
    manual,
    polling: result?.url === url && result?.attempt === attempt && result.polling === true,
    terminal: result?.url === url && result?.attempt === attempt && result.terminal === true,
    retry: () => refresh(),
    check: () => refresh(true),
  };
}

function RetryButton({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return <Button type="button" variant="outline" className="min-h-11 max-w-full whitespace-normal" onClick={onClick}>{children}</Button>;
}

function CalculationDetails({ scope, showReportSummary }: { scope: AdminOperationScope; showReportSummary: boolean }) {
  const [page, setPage] = useState(1);
  const [hasReport, setHasReport] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const nextButton = useRef<HTMLButtonElement>(null);
  const forward = useRef(false);
  const { data, error, loading, retry } = useOperationRead(scope.access ? `${operationUrl(scope)}&page=${page}` : undefined, false, scope.onAccessLost);
  const analysis = data?.analysis;
  const report = analysis?.status === "historical" ? analysis.report : undefined;
  const hasPagination = !!report || analysis?.nextPage !== undefined;
  const nextPage = analysis?.page === page ? analysis.nextPage : undefined;
  const unavailable = loading || !!error || !scope.access;
  useEffect(() => {
    if (hasPagination) setHasReport(true);
  }, [hasPagination]);
  useEffect(() => {
    if (unavailable || analysis?.page !== page || !forward.current) return;
    forward.current = false;
    if (nextPage === undefined && document.activeElement === nextButton.current) heading.current?.focus();
  }, [unavailable, analysis, page, nextPage]);
  function navigate(target: number | undefined, ahead: boolean) {
    if (unavailable || target === undefined || target < 1) return;
    forward.current = ahead;
    setPage(target);
  }
  return (
    <div className="min-w-0 space-y-3 border-t pt-3" aria-busy={loading}>
      {loading && <p role="status">Loading calculation details…</p>}
      {(!scope.access || error === "access") && <p role="status">Access to calculation details has ended.</p>}
      {error === "retry" && <>
        <p role="status">Calculation details could not be loaded.</p>
        <RetryButton onClick={retry}>Retry loading details</RetryButton>
      </>}
      {data && !data.operation && <p role="status">Calculation details are unavailable for this result.</p>}
      {data?.operation?.command && <CodeBlock label="Executed command" value={data.operation.command} />}
      {data?.operation && <CommandOutput output={data.operation} />}
      {analysis?.status === "unavailable" && <p role="status">{analysis.message}</p>}
      {report && <>
        {showReportSummary && <ReportSummary report={report} />}
        <ReportRows report={report} />
      </>}
      {(hasReport || hasPagination) && <nav aria-label="Report pages" className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" className="min-h-11 aria-disabled:opacity-50" aria-disabled={unavailable || page === 1}
          onClick={() => navigate(page > 1 ? page - 1 : undefined, false)}>Previous rows</Button>
        <h4 ref={heading} tabIndex={-1} className={focusClass}>Page {page}</h4>
        <Button ref={nextButton} type="button" variant="outline" className="min-h-11 aria-disabled:opacity-50" aria-disabled={unavailable || nextPage === undefined}
          onClick={() => navigate(nextPage, true)}>Next rows</Button>
      </nav>}
    </div>
  );
}

function CalculationDisclosure({ scope, showReportSummary }: { scope: AdminOperationScope; showReportSummary: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="min-w-0" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className={`min-h-11 cursor-pointer rounded-md py-3 font-medium hover:underline ${focusClass}`}>View calculation</summary>
      {open && <CalculationDetails scope={scope} showReportSummary={showReportSummary} />}
    </details>
  );
}

export function AdminCommandResult({ kind, part, active, scope }: {
  kind: "bash" | "saveMemory"; part: OperationPart; active: boolean; scope?: AdminOperationScope;
}) {
  const isMemory = kind === "saveMemory";
  const bashInput = !isMemory ? bashInputSchema.safeParse(part.input).data : undefined;
  const memoryInput = isMemory ? saveMemoryInputSchema.safeParse(part.input).data : undefined;
  const bashResult = !isMemory && part.state === "output-available" ? bashOutputSchema.safeParse(part.output).data : undefined;
  const memoryResult = isMemory && part.state === "output-available" ? saveMemoryOutputSchema.safeParse(part.output).data : undefined;
  const candidate = bashResult ?? memoryResult;
  const receipt = !scope || (candidate?.assistantId === scope.assistantId && candidate.toolCallId === scope.toolCallId) ? candidate : undefined;
  const terminal = !!receipt && receipt.status !== "uncertain";
  const pending = part.state === "input-available" && !!(bashInput ?? memoryInput);
  const canReadStatus = !!scope?.access && (pending || receipt?.status === "uncertain");
  const { data, error, loading, manual, polling, terminal: readTerminal, retry, check } = useOperationRead(canReadStatus && scope ? operationUrl(scope) : undefined, true, scope?.onAccessLost);
  const operation = data?.operation;
  const working = active || !!scope?.reconnecting;
  const preparing = (part.state === "input-streaming" && working) || (pending && (working || loading));
  const status = terminal ? receipt.status
    : operation?.status ?? receipt?.status ?? (readTerminal && pending ? "uncertain" : preparing ? "queued" : pending ? "uncertain" : "failed");

  let statusLabel: string;
  switch (status) {
    case "saved": statusLabel = "Saved to shared memory"; break;
    case "completed": statusLabel = isMemory ? "Saved to shared memory" : "Calculation completed"; break;
    case "running": statusLabel = isMemory ? "Saving shared memory" : "Running calculation"; break;
    case "queued": statusLabel = isMemory ? "Preparing memory update" : "Preparing calculation"; break;
    case "uncertain": statusLabel = isMemory ? "Memory save outcome uncertain" : "Calculation outcome uncertain"; break;
    default: statusLabel = isMemory ? "Memory save failed" : "Calculation failed";
  }

  const report = receipt === bashResult ? bashResult?.report : undefined;
  const output = receipt === bashResult && terminal ? bashResult : operation ?? (receipt === bashResult ? bashResult : undefined);
  const message = terminal ? receipt.message : operation?.message ?? receipt?.message;
  const description = bashInput?.description;
  const showDisclosure = !!scope && !isMemory && (status === "completed" || status === "failed");
  const canCheckStatus = canReadStatus && !error && !loading && !polling &&
    (status === "uncertain" || (manual && (status === "queued" || status === "running")));
  return (
    <section aria-label={isMemory ? "Shared memory" : "Calculation"} className={cardClass}>
      <div className="space-y-1">
        <h3 className="font-semibold"><span role="status">{statusLabel}</span></h3>
        {scope?.reconnecting && (status === "queued" || status === "running" || status === "uncertain") && (
          <p role="status" className="text-muted-foreground">Reconnecting to this conversation…</p>
        )}
        {description && <p>{description}</p>}
        {isMemory && <p className="text-muted-foreground">Shared across admin conversations for this store.</p>}
      </div>
      {receipt === memoryResult && memoryResult?.status === "saved" && (
        <>
          <p><span className="font-medium">{memoryResult.key}</span></p>
          <p>Revision {memoryResult.revision}</p>
        </>
      )}
      {bashInput?.mode === "report" && !report && <p>{reportLabels[bashInput.reportKind]}</p>}
      {bashInput?.mode === "script" && <CodeBlock label="Bash script" value={bashInput.script} />}
      {bashInput?.mode === "script" && status === "completed" && <p>Exploratory output</p>}
      {report && <><ReportSummary report={report} /><ReportRows report={report} /></>}
      {!isMemory && output && (terminal || output.exitCode !== null || output.stdout || output.stderr || output.truncated) && <CommandOutput output={output} />}
      {status === "failed" && <p>{message ?? (isMemory ? "The memory update could not be confirmed." : "The calculation could not finish. Try asking for a narrower result.")}</p>}
      {status === "uncertain" && <p className="text-muted-foreground">{message ?? "The final outcome is still unconfirmed."}</p>}
      {error === "retry" && <>
        <p role="status">Could not check the latest status.</p>
        <RetryButton onClick={retry}>Retry status check</RetryButton>
      </>}
      {canCheckStatus && <RetryButton onClick={check}>Check status</RetryButton>}
      {error === "access" && <p role="status">Access to this operation has ended.</p>}
      {showDisclosure && scope && <CalculationDisclosure scope={scope} showReportSummary={!report} />}
    </section>
  );
}
