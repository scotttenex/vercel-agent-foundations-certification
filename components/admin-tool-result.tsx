import { memo, type ReactNode } from "react";
import { getToolName } from "ai";
import type { AdminUIMessage } from "@/lib/admin-agent";
import {
  adminAnalysisPreviewSchema, adminToolNames, type AdminToolName,
  inventoryStockHistoryInputSchema, inventoryStockOutputSchema,
  returnsHistoryInputSchema, returnsHistoryOutputSchema,
  salesAnalyticsInputSchema, salesAnalyticsOutputSchema,
  supportTicketsInputSchema, supportTicketsOutputSchema,
} from "@/lib/admin-contract";
import { categoriesOutputSchema, productDetailsOutputSchema, searchProductsOutputSchema } from "@/lib/shopping-contract";
import { formatPrice } from "@/lib/format";
import { ShoppingToolResult } from "@/components/shopping-tool-result";
import {
  AdminCommandResult, AdminHistoricalAnalysisResult, AnalysisCoverage, AnalysisWindow,
  analysisSourceLabels, type AdminOperationScope,
} from "@/components/admin-command-result";

type AdminToolPart = Extract<AdminUIMessage["parts"][number], { type: `tool-${string}` | "dynamic-tool" }>;

const labels = {
  getSupportTickets: "Support tickets",
  getReturnsHistory: "Returns history",
  getInventoryStock: "Inventory",
  getSalesAnalytics: "Sales",
  searchProducts: "Products",
  getAllCategories: "Categories",
  getProductDetails: "Product details",
} satisfies Record<Exclude<AdminToolName, "bash" | "saveMemory" | "getAnalysisResult">, string>;

function Records({ title, filters, metadata, children, emptyMessage = "No records returned for this selection." }: {
  title: string;
  filters: (string | undefined)[];
  metadata: ReactNode;
  children: ReactNode[];
  emptyMessage?: string | null;
}) {
  const applied = filters.filter(Boolean).join(" · ");
  return (
    <section aria-label={title} className="min-w-0 rounded-lg border text-sm leading-relaxed wrap-anywhere">
      <div className="space-y-1 rounded-t-lg bg-muted/50 px-3 py-2">
        <h3 className="font-semibold">{title}</h3>
        {applied && <p>{applied}</p>}
        {metadata}
      </div>
      {children.length ? (
        <ul className="divide-y border-t px-3 [&>li]:py-2.5">{children}</ul>
      ) : emptyMessage && <p role="status" className="border-t p-3">{emptyMessage}</p>}
    </section>
  );
}

type DateRange = { from: string; to: string; count: number };

function WindowSummary({ meta, shown, limit }: { meta: DateRange; shown: number; limit?: number }) {
  return (
    <>
      <p><time dateTime={meta.from}>{meta.from}</time> to <time dateTime={meta.to}>{meta.to}</time></p>
      <p>Reported count {meta.count} · {shown} shown{limit && ` · Limit ${limit}`}</p>
      {limit && (
        <p className="text-muted-foreground">
          {shown >= limit || meta.count > shown
            ? "More records may match. Narrow the date range to check."
            : "This lookup has a limit and doesn’t report additional pages."}
        </p>
      )}
    </>
  );
}

function quantity(count: number, unit: string) {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

function returnAmount(cents: number | null, currency: unknown) {
  if (cents === null) return "not reported";
  return typeof currency === "string" && /^[a-z]{3}$/i.test(currency)
    ? formatPrice(cents, currency)
    : `${quantity(cents, "cent")} (currency not provided)`;
}

function salesLine({ unitsSold, ordersCount, revenue }: {
  unitsSold: number; ordersCount: number; revenue: number;
}, currency: string) {
  return `${quantity(unitsSold, "unit")} · ${quantity(ordersCount, "order")} · ${formatPrice(revenue, currency)} ${currency.toUpperCase()} revenue`;
}

const sources = {
  getSupportTickets: "support", getReturnsHistory: "returns", getInventoryStock: "inventory", getSalesAnalytics: "sales",
} as const;

function AnalysisPreview({ value }: { value: ReturnType<typeof adminAnalysisPreviewSchema.parse> }) {
  const { analysis, data } = value;
  const { sourceKind, fetchedCount, shownCount, omittedCount, responseWindow, sourceCurrency, coverage, artifactUnavailable } = analysis;
  return (
    <Records title={`${analysisSourceLabels[sourceKind]} calculation input`} filters={[]} metadata={
      <>
        {responseWindow && <p><AnalysisWindow window={responseWindow} /></p>}
        {sourceKind === "inventory" && <p>Stock observations</p>}
        {sourceCurrency && <p>Source currency {sourceCurrency}</p>}
        {(fetchedCount > 0 || !artifactUnavailable) && <p>{fetchedCount} fetched · {shownCount} shown · {omittedCount} omitted</p>}
        <AnalysisCoverage coverage={coverage} />
        {artifactUnavailable && <p role="status">{artifactUnavailable}</p>}
        {data.length === 0 && !artifactUnavailable && <p>No preview rows included.</p>}
      </>
    } emptyMessage={null}>
      {data.map((row, index) => {
        const name = row.productName ?? row.productId ?? row.id;
        const label = typeof name === "string" && name ? name : "Source record";
        return <li key={index}>
          <h4 className="font-medium">{sourceKind === "returns" && label !== "Source record" ? `Return ${label}` : label}</h4>
          {sourceKind === "support" && (
            <p>{[row.status, row.priority, row.category, row.assignee ?? "Unassigned"].filter(value => typeof value === "string").join(" · ")}</p>
          )}
          {sourceKind === "sales" && typeof row.unitsSold === "number" && <p>{quantity(row.unitsSold, "unit")} sold</p>}
          {sourceKind === "inventory" && typeof row.stock === "number" && (
            <p>{quantity(row.stock, "unit")}{row.inStock === false ? " · Out of stock" : row.lowStock === true ? " · Low stock" : ""}</p>
          )}
          {sourceKind === "inventory" && typeof row.updatedAt === "string" && <p className="text-muted-foreground">Record updated {row.updatedAt}</p>}
          {sourceKind === "returns" && typeof row.status === "string" && (
            <p>{row.status}{typeof row.decision === "string" && ` · Decision ${row.decision.replaceAll("_", " ")}`}</p>
          )}
        </li>;
      })}
    </Records>
  );
}

export const AdminToolResult = memo(function AdminToolResult({ part, active, scope }: {
  part: AdminToolPart; active: boolean; scope?: AdminOperationScope;
}) {
  const toolName = getToolName(part);
  const name = adminToolNames.find(tool => tool === toolName);
  if (!name) return null;
  if (name === "bash" || name === "saveMemory") {
    return part.type === "dynamic-tool" ? null : <AdminCommandResult kind={name} part={part} active={active} scope={scope} />;
  }
  if (name === "getAnalysisResult") {
    if (part.type === "dynamic-tool") return null;
    return part.state === "output-available"
      ? <AdminHistoricalAnalysisResult output={part.output} />
      : <p role="status" className="text-sm">{part.state.startsWith("input") && active ? "Looking up the historical calculation…" : "Historical calculation unavailable."}</p>;
  }
  const title = labels[name];
  const unavailable = <p role="status" className="text-sm">{title} lookup failed. Please try again.</p>;
  const recordFailure = (error: string) => error === "The requested record could not be found. Check the ID and try again."
    ? <p role="status">{title} record not found. Check the ID.</p>
    : unavailable;
  if (part.state === "output-error" || part.state === "output-denied") return unavailable;
  if (part.state !== "output-available") {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {active ? `Looking up ${title.toLowerCase()}…` : `${title} lookup interrupted. Please try again.`}
      </p>
    );
  }

  const inventoryFilters = name === "getInventoryStock" ? inventoryStockHistoryInputSchema.safeParse(part.input ?? {}) : undefined;
  if (inventoryFilters && !inventoryFilters.success) return unavailable;
  if (name === "getSupportTickets" || name === "getReturnsHistory" || name === "getInventoryStock" || name === "getSalesAnalytics") {
    const output = part.output;
    const preview = adminAnalysisPreviewSchema.safeParse(
      output && typeof output === "object" && "analysis" in output && !("notice" in output)
        ? { ...output, notice: "" } : output,
    );
    if (preview.success) {
      return preview.data.analysis.sourceKind === sources[name] && preview.data.analysis.shownCount === preview.data.data.length
        ? <AnalysisPreview value={preview.data} /> : unavailable;
    }
  }

  switch (part.type) {
    case "tool-getSupportTickets": {
      const filters = supportTicketsInputSchema.safeParse(part.input ?? {});
      const result = supportTicketsOutputSchema.safeParse(part.output);
      if (!filters.success || !result.success) return unavailable;
      if (!result.data.meta) return recordFailure(result.data.error);
      const { data, meta } = result.data;
      const { status, priority, category, assignee, limit = 25 } = filters.data;
      return (
        <Records
          title={title}
          filters={[status, priority && `${priority} priority`, category?.replaceAll("_", " "), assignee && `Assigned to ${assignee}`]}
          metadata={<WindowSummary meta={meta} shown={data.length} limit={limit} />}
        >
          {data.map(ticket => (
            <li key={ticket.id}>
              <h4 className="font-medium">{ticket.subject}</h4>
              <p>{ticket.status} · {ticket.priority} priority · {ticket.assignee ? `Assigned to ${ticket.assignee}` : "Unassigned"}</p>
              <p className="text-muted-foreground">{ticket.id} · {ticket.category.replaceAll("_", " ")}</p>
            </li>
          ))}
        </Records>
      );
    }
    case "tool-getReturnsHistory": {
      const filters = returnsHistoryInputSchema.safeParse(part.input ?? {});
      const result = returnsHistoryOutputSchema.safeParse(part.output);
      if (!filters.success || !result.success) return unavailable;
      if (!result.data.meta) return recordFailure(result.data.error);
      const { data, meta } = result.data;
      const { status, decision, limit = 25 } = filters.data;
      return (
        <Records
          title={title}
          filters={[status, decision?.replaceAll("_", " ")]}
          metadata={<WindowSummary meta={meta} shown={data.length} limit={limit} />}
        >
          {data.map(item => (
            <li key={item.id}>
              <h4 className="font-medium">Order {item.orderId} · Return {item.id}</h4>
              <p>{item.status} · Decision {item.decision?.replaceAll("_", " ") ?? "not reported"}</p>
              <p>Refund {returnAmount(item.refundAmount, meta.currency)}</p>
              {item.items.length > 0 && <p>Items · {item.items.map(i => `${i.productId} × ${i.quantity}`).join(", ")}</p>}
              {item.order ? (
                <p>Order {item.order.id} · {item.order.status} · Total {returnAmount(item.order.total, item.order.currency ?? meta.currency)}</p>
              ) : <p>Order details unavailable</p>}
            </li>
          ))}
        </Records>
      );
    }
    case "tool-getInventoryStock": {
      const result = inventoryStockOutputSchema.safeParse(part.output);
      if (!inventoryFilters?.success || !result.success) return unavailable;
      if (!result.data.meta) return recordFailure(result.data.error);
      const { data, meta } = result.data;
      const { productIds, lowStock, inStock } = inventoryFilters.data;
      const { page, totalPages, limit, total, hasPreviousPage, hasNextPage } = meta.pagination;
      return (
        <Records
          title={title}
          filters={[
            productIds?.join(", "),
            lowStock === undefined ? undefined : lowStock ? "Low stock only" : "Low stock excluded",
            inStock === undefined ? undefined : inStock ? "In stock only" : "Out of stock only",
          ]}
          metadata={<>
            <p>Page {page}{totalPages ? ` of ${totalPages}` : " · 0 pages"} · {quantity(total, "matching product")} · {limit} per page</p>
            <p>{hasPreviousPage ? "Previous page available" : "No previous page"} · {hasNextPage ? "Next page available" : "No next page"}</p>
          </>}
        >
          {data.map(row => (
            <li key={row.productId} className="flex flex-wrap items-center justify-between gap-x-3">
              <div className="min-w-0">
                <h4 className="font-medium">{row.product.name}</h4>
                <p className="text-muted-foreground">{row.productId}</p>
              </div>
              <p>{quantity(row.stock, "unit")} · {!row.inStock ? "Out of stock" : row.lowStock ? "Low stock" : "In stock"}</p>
            </li>
          ))}
        </Records>
      );
    }
    case "tool-getSalesAnalytics": {
      const filters = salesAnalyticsInputSchema.safeParse(part.input ?? {});
      const result = salesAnalyticsOutputSchema.safeParse(part.output);
      if (!filters.success || !result.success) return unavailable;
      if (!result.data.meta) return recordFailure(result.data.error);
      const { data, meta } = result.data;
      return (
        <Records
          title={title}
          filters={[filters.data.productId, quantity(meta.days, "day")]}
          metadata={<>
            <WindowSummary meta={meta} shown={data.length} />
            <p className="font-medium">Totals · {salesLine(meta.totals, meta.currency)}</p>
          </>}
        >
          {data.map(row => (
            <li key={row.productId}>
              <h4 className="font-medium">{row.product.name} <span className="font-normal text-muted-foreground">{row.productId}</span></h4>
              <p>{salesLine(row, row.currency)}</p>
            </li>
          ))}
        </Records>
      );
    }
    case "tool-searchProducts": {
      const result = searchProductsOutputSchema.safeParse(part.output);
      if (!result.success || result.data.error) return unavailable;
      return <ShoppingToolResult part={{ ...part, output: result.data }} active={active} />;
    }
    case "tool-getAllCategories": {
      const result = categoriesOutputSchema.safeParse(part.output);
      if (!result.success || result.data.error) return unavailable;
      return <ShoppingToolResult part={{ ...part, output: result.data }} active={active} />;
    }
    case "tool-getProductDetails": {
      const result = productDetailsOutputSchema.safeParse(part.output);
      if (!result.success) return unavailable;
      if (result.data.error === "Product not found.") return <p role="status">Product not found.</p>;
      if (result.data.error) return unavailable;
      const output = { ...result.data, notice: "", stockError: result.data.stockError ? "Current availability is unknown." : undefined };
      return <ShoppingToolResult part={{ ...part, output }} active={active} />;
    }
    default:
      return null;
  }
}, (previous, next) => {
  // The SDK copies parts as text streams. Keep completed lists intact between tokens.
  const a = previous.part;
  const b = next.part;
  const before = previous.scope;
  const after = next.scope;
  if (a.type === "tool-bash" || a.type === "tool-saveMemory" || b.type === "tool-bash" || b.type === "tool-saveMemory") {
    return a.type === b.type && a.state === b.state && a.input === b.input &&
      ("output" in a ? a.output : undefined) === ("output" in b ? b.output : undefined) &&
      previous.active === next.active && before?.conversationId === after?.conversationId &&
      before?.assistantId === after?.assistantId && before?.toolCallId === after?.toolCallId &&
      before?.access === after?.access && before?.reconnecting === after?.reconnecting && before?.onAccessLost === after?.onAccessLost;
  }
  if (a.type !== "dynamic-tool" && a.type === b.type && a.state === "output-available" && b.state === "output-available") {
    return a.input === b.input && a.output === b.output;
  }
  return a === b && previous.active === next.active;
});
