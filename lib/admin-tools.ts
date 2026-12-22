import { tool, type ToolSet } from "ai";
import { FatalError, getStepMetadata, RetryableError } from "workflow";
import type { z } from "zod";
import { AdminAuthError, readAdminIdentity } from "./admin-auth";
import {
  inventoryStockInputSchema, inventoryStockOutputSchema,
  returnsHistoryInputSchema, returnsHistoryOutputSchema,
  salesAnalyticsInputSchema, salesAnalyticsOutputSchema,
  supportTicketsInputSchema, supportTicketsOutputSchema,
  type AdminToolName, type InventoryStockInput, type ReturnsHistoryInput,
  type SalesAnalyticsInput, type SupportTicketsInput,
  adminAnalysisPreviewSchema,
} from "./admin-contract";
import {
  bashInputSchema, bashOutputSchema, saveMemoryInputSchema, saveMemoryOutputSchema,
  getAnalysisResultInputSchema, getAnalysisResultOutputSchema, type SaveMemoryOutput,
} from "./admin-sandbox-contract";
import type { AdminWorkspaceContext } from "./admin-sandbox";
import { prepareSupportAnalysis, prepareReturnsAnalysis, prepareSalesAnalysis, prepareInventoryAnalysis } from "./admin-artifacts";
import {
  ApiRequestError, getBackOfficeReturns, getBackOfficeSales, getBackOfficeStock,
  getBackOfficeSupportTickets, getCategories, getProductById, getProductsPage, getProductStock,
} from "./api";
import {
  categoriesInputSchema, categoriesOutputSchema, isTransientCatalogStatus, paginationSchema,
  productDetailsInputSchema, productDetailsOutputSchema, productSummarySchema,
  searchProductsInputSchema, searchProductsOutputSchema,
} from "./shopping-contract";
import type { Product } from "./types";

export { adminToolNames } from "./admin-contract";
export type AdminToolContext = { id: string; ownerHash: string };

function retryTransient(error: unknown) {
  if (!(error instanceof ApiRequestError || error instanceof AdminAuthError) ||
      !isTransientCatalogStatus(error.status)) return;
  const { attempt, maxAttempts } = getStepMetadata();
  if (attempt < maxAttempts) {
    throw new RetryableError("Store lookup temporarily unavailable.", { retryAfter: `${attempt}s` });
  }
}

// Called inside each fetching step, including every retry. Never checkpoint
// authorization separately from the read it protects.
async function adminRead<T, Failure>(context: AdminToolContext, read: () => Promise<T>, failed: (missing: boolean) => Failure) {
  try {
    if (typeof context?.id !== "string" || !context.id.trim() ||
        typeof context.ownerHash !== "string" || !context.ownerHash.trim()) throw new Error();
    const identity = await readAdminIdentity(context.id, context.ownerHash);
    if (identity?.id !== context.id || identity.ownerHash !== context.ownerHash ||
        identity.expiresAt <= Date.now()) throw new Error();
  } catch (error) {
    retryTransient(error);
    throw new FatalError("Could not verify the admin session. Sign in again.");
  }
  try {
    return await read();
  } catch (error) {
    retryTransient(error);
    return failed(error instanceof ApiRequestError && error.status === 404);
  }
}

function readRecords<T>(context: AdminToolContext, load: () => Promise<unknown>, output: z.ZodType<T>) {
  return adminRead(context, async () => output.parse(await load()), missing => output.parse({
    data: [], meta: null, error: missing
      ? "The requested record could not be found. Check the ID and try again."
      : "Store records are unavailable. Please try again later.",
  }));
}

async function supportTicketsStep(context: AdminToolContext, input: SupportTicketsInput) {
  "use step";
  const result = await readRecords(context, () => {
    const { analysis: _analysis, ...filters } = supportTicketsInputSchema.parse(input);
    return getBackOfficeSupportTickets(filters);
  }, supportTicketsOutputSchema);
  return observed(result, input.analysis);
}

async function returnsHistoryStep(context: AdminToolContext, input: ReturnsHistoryInput) {
  "use step";
  const result = await readRecords(context, () => {
    const { analysis: _analysis, ...filters } = returnsHistoryInputSchema.parse(input);
    return getBackOfficeReturns(filters);
  }, returnsHistoryOutputSchema);
  return observed(result, input.analysis);
}

async function inventoryStockStep(context: AdminToolContext, input: InventoryStockInput) {
  "use step";
  const result = await readRecords(context, () => {
    const { analysis: _analysis, ...filters } = inventoryStockInputSchema.parse(input);
    return getBackOfficeStock(filters);
  }, inventoryStockOutputSchema);
  return observed(result, input.analysis);
}

async function salesAnalyticsStep(context: AdminToolContext, input: SalesAnalyticsInput) {
  "use step";
  const result = await readRecords(context, () => {
    const { analysis: _analysis, ...filters } = salesAnalyticsInputSchema.parse(input);
    return getBackOfficeSales(filters);
  }, salesAnalyticsOutputSchema);
  return observed(result, input.analysis);
}

function observed<T extends object>(result: T, analysis?: boolean): T & { analysisFetchedAt?: string } {
  return analysis && "meta" in result && result.meta !== null
    ? { ...result, analysisFetchedAt: new Date().toISOString() } : result;
}

// Share the catalog contracts, but split the underlying requests so a
// category check or product lookup cannot authorize the next fetch.
async function categoriesStep(context: AdminToolContext, input: z.infer<typeof categoriesInputSchema>) {
  "use step";
  return adminRead(context, async () => {
    categoriesInputSchema.parse(input);
    return categoriesOutputSchema.parse({ categories: await getCategories({ cache: "no-store" }) });
  }, () => ({ categories: [], error: "Store categories are unavailable. Please try again later." }));
}

function summary(product: Product) {
  return productSummarySchema.parse({ ...product, url: `/products/${encodeURIComponent(product.id)}` });
}

type SearchInput = z.infer<typeof searchProductsInputSchema>;
async function productsStep(context: AdminToolContext, input: SearchInput) {
  "use step";
  return adminRead(context, async () => {
    const page = await getProductsPage(input, { cache: "no-store" });
    return searchProductsOutputSchema.parse({
      products: page.products.map(summary), pagination: paginationSchema.parse(page.pagination), limit: input.limit,
      notice: "One catalog page. Prices are integer cents.",
    });
  }, () => ({ products: [], limit: input.limit, notice: "Catalog unavailable.", error: "Could not load products. Please try again later." }));
}

async function searchProducts(context: AdminToolContext, input: SearchInput) {
  const parsed = searchProductsInputSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid product search filters.");
  const { category, limit } = parsed.data;
  if (category) {
    const result = await categoriesStep(context, {});
    if (!result.categories.some(item => item.slug === category)) {
      return { products: [], limit, notice: "Category unavailable.", error: result.error ?? "Choose a current store category." };
    }
  }
  return productsStep(context, parsed.data);
}

type DetailsInput = z.infer<typeof productDetailsInputSchema>;
async function productStep(context: AdminToolContext, input: DetailsInput) {
  "use step";
  return adminRead(context, async () => {
    const { productId } = productDetailsInputSchema.parse(input);
    const record = await getProductById(productId, { cache: "no-store" });
    if (record.id !== productId) throw new Error();
    const product = productDetailsOutputSchema.shape.product.unwrap().parse({
      ...summary(record), description: record.description, category: record.category,
    });
    return { product };
  }, missing => ({ product: null, error: missing ? "Product not found." : "Product details unavailable." }));
}

async function stockStep(context: AdminToolContext, productId: string) {
  "use step";
  return adminRead(context, async () => {
    const stock = productDetailsOutputSchema.shape.stock.unwrap().parse(await getProductStock(productId));
    if (stock.productId !== productId) throw new Error();
    return { stock };
  }, () => ({ stock: null, stockError: "Current availability is unknown." }));
}

async function getProductDetails(context: AdminToolContext, input: DetailsInput) {
  const result = await productStep(context, input);
  if (!result.product) return { ...result, stock: null, notice: "Product details unavailable." };
  const stock = await stockStep(context, result.product.id);
  return productDetailsOutputSchema.parse({ ...result, ...stock, notice: "Prices are integer cents." });
}

async function acceptInputStep(context: AdminWorkspaceContext, name: string, toolCallId: string, input: unknown) {
  "use step";
  await readAdminIdentity(context.authId, context.ownerHash);
  const { acceptAdminToolInput, adminRejectedMemoryInput } = await import("./admin-tool-budget");
  let sensitive = false;
  if (name === "saveMemory") {
    const { hasPrivateMemoryInput } = await import("./admin-memory-credentials");
    sensitive = await hasPrivateMemoryInput(input);
  }
  await acceptAdminToolInput(context, name, toolCallId, input, sensitive
    ? { retainedInput: adminRejectedMemoryInput }
    : undefined);
}

async function reserveOutputStep(context: AdminWorkspaceContext, toolCallId: string, maximumBytes: number) {
  "use step";
  await readAdminIdentity(context.authId, context.ownerHash);
  const { reserveAdminToolOutput, AdminToolBudgetError } = await import("./admin-tool-budget");
  try { await reserveAdminToolOutput(context, toolCallId, maximumBytes); return true; }
  catch (error) { if (error instanceof AdminToolBudgetError) return false; throw error; }
}

async function recordOutputStep(context: AdminWorkspaceContext, toolCallId: string, output: unknown) {
  "use step";
  const { recordAdminToolOutput, AdminToolBudgetError } = await import("./admin-tool-budget");
  try { return { output: await recordAdminToolOutput(context, toolCallId, output) }; }
  catch (error) { if (error instanceof AdminToolBudgetError) return; throw error; }
}

async function bashStep(context: AdminWorkspaceContext, toolCallId: string, input: z.infer<typeof bashInputSchema>) {
  "use step";
  const { executeAdminBash } = await import("./admin-sandbox");
  return executeAdminBash(context, toolCallId, bashInputSchema.parse(input));
}

async function saveMemoryStep(context: AdminWorkspaceContext, toolCallId: string, input: z.infer<typeof saveMemoryInputSchema>) {
  "use step";
  await readAdminIdentity(context.authId, context.ownerHash);
  const value = saveMemoryInputSchema.parse(input);
  const { hasPrivateMemoryInput } = await import("./admin-memory-credentials");
  const { reserveAdminToolOutput, AdminToolBudgetError, adminRejectedMemoryMessage } = await import("./admin-tool-budget");
  const sensitive = await hasPrivateMemoryInput(value);
  let admitted;
  try { admitted = await reserveAdminToolOutput(context, toolCallId, 1024, { input, sensitive }); }
  catch (error) { if (error instanceof AdminToolBudgetError) return; throw error; }
  if (!admitted) {
    const { hash } = await import("./shopping-session");
    return saveMemoryOutputSchema.parse({
      operationId: hash(`${context.runId}:${toolCallId}`), assistantId: context.assistantId, toolCallId,
      status: "failed", message: adminRejectedMemoryMessage,
    });
  }
  const { saveAdminMemory, loadAdminMemory } = await import("./admin-sandbox");
  const result = await saveAdminMemory(context, toolCallId, value);
  if (result.status === "saved") {
    const { recordAdminMemorySave } = await import("./admin-session");
    // The save's ledger receipt is already committed. A distinct read intent
    // can supply the correction for this run and refresh future admissions.
    const loaded = await loadAdminMemory(context, `$memory-refresh:${toolCallId}`).catch(() => ({
      status: "unavailable" as const, context: "",
    }));
    await recordAdminMemorySave(context, toolCallId, result, loaded);
  }
  return result;
}

async function analysisResultStep(context: AdminWorkspaceContext, input: z.infer<typeof getAnalysisResultInputSchema>) {
  "use step";
  const { getAnalysisResult } = await import("./admin-sandbox");
  return getAnalysisResult(context, getAnalysisResultInputSchema.parse(input));
}

function requireWorkspace(context: AdminWorkspaceContext | undefined) {
  if (!context) throw new FatalError("Start an authenticated admin conversation to use this operation.");
  return context;
}

async function budgetFailure(name: string, context: AdminWorkspaceContext, toolCallId: string) {
  "use step";
  const { hash } = await import("./shopping-session");
  const error = "This analysis exceeds the conversation limit. Narrow the request or start a new chat.";
  const reference = { operationId: hash(`${context.runId}:${toolCallId}`), assistantId: context.assistantId, toolCallId };
  switch (name) {
    case "bash": return { ...reference, status: "failed", exitCode: null, stdout: "", stderr: "", truncated: false, verified: false, message: error };
    case "saveMemory": return { ...reference, status: "failed", message: error };
    case "getAnalysisResult": return { status: "unavailable", message: error };
    case "getAllCategories": return { categories: [], error };
    case "searchProducts": return { products: [], limit: 12, notice: error, error };
    case "getProductDetails": return { product: null, stock: null, notice: error, error };
    default: return { data: [], meta: null, error };
  }
}

function withBudget<T extends ToolSet>(tools: T, context?: AdminWorkspaceContext): T {
  if (!context) return tools; // Contract/history validation never dispatches tools.
  return Object.fromEntries(Object.entries(tools).map(([name, definition]) => [name, {
    ...definition,
    // The WorkflowAgent awaits this phase for the whole model batch before
    // execution. Charge every accepted input, including ordinary lookups.
    onInputAvailable: async ({ input, toolCallId }: { input: unknown; toolCallId: string }) => {
      await acceptInputStep(context, name, toolCallId, input);
    },
    execute: async (input: unknown, options: Parameters<NonNullable<typeof definition.execute>>[1]) => {
      // Memory binds the exact input and rechecks credentials in its save step.
      if (name === "saveMemory") return definition.execute!(input, options);
      const toolCallId = options.toolCallId;
      const analysis = typeof input === "object" && input !== null && "analysis" in input && input.analysis === true;
      const maximumBytes = name === "bash" || name === "getAnalysisResult" ? 3072 : analysis ? 1536 : 262144;
      if (!await reserveOutputStep(context, toolCallId, maximumBytes)) return budgetFailure(name, context, toolCallId);
      const result = await definition.execute!(input, options);
      const retained = await recordOutputStep(context, toolCallId, result);
      return retained ? retained.output : budgetFailure(name, context, toolCallId);
    },
  }])) as unknown as T;
}

export function createAdminTools(context: AdminToolContext, workspace?: AdminWorkspaceContext) {
  const tools = {
    getSupportTickets: tool({
      description: "Read support tickets by date, status, priority, category or staff username. Default limit 25, maximum 500. A full result may be truncated. No pagination. For calculations set analysis=true to prepare sanitized ticket rows for bash script mode.",
      inputSchema: supportTicketsInputSchema, outputSchema: supportTicketsOutputSchema.or(adminAnalysisPreviewSchema),
      execute: async (input, options) => {
        const result = await supportTicketsStep(context, input);
        return input.analysis && result.meta ? prepareSupportAnalysis(requireWorkspace(workspace), options.toolCallId, input, result) : result;
      },
    }),
    getReturnsHistory: tool({
      description: "Read returns by date, status or decision. Default limit 25, maximum 500; no pagination. For calculations set analysis=true to prepare a source-backed file and a small preview. Use completed/approved for the return-rate proxy.",
      inputSchema: returnsHistoryInputSchema, outputSchema: returnsHistoryOutputSchema.or(adminAnalysisPreviewSchema),
      execute: async (input, options) => {
        const result = await returnsHistoryStep(context, input);
        return input.analysis && result.meta ? prepareReturnsAnalysis(requireWorkspace(workspace), options.toolCallId, input, result) : result;
      },
    }),
    getInventoryStock: tool({
      description: "Read current stock; low stock means 1–5 units, zero is out of stock. Boolean false is a real filter. Ordinary reads return one page. Set analysis=true to assemble bounded pages into a file. For low-stock top sellers prepare unfiltered inventory so missing rows are not mistaken for high stock.",
      inputSchema: inventoryStockInputSchema, outputSchema: inventoryStockOutputSchema.or(adminAnalysisPreviewSchema),
      execute: async (input, options) => {
        const result = await inventoryStockStep(context, input);
        return input.analysis && result.meta ? prepareInventoryAnalysis(requireWorkspace(workspace), options.toolCallId, input, result, page => inventoryStockStep(context, page)) : result;
      },
    }),
    getSalesAnalytics: tool({
      description: "Read product sales and aggregate totals for a date range or one product ID. Use the returned dates, currency and totals. Monetary amounts are integer cents.",
      inputSchema: salesAnalyticsInputSchema, outputSchema: salesAnalyticsOutputSchema.or(adminAnalysisPreviewSchema),
      execute: async (input, options) => {
        const result = await salesAnalyticsStep(context, input);
        return input.analysis && result.meta ? prepareSalesAnalysis(requireWorkspace(workspace), options.toolCallId, input, result) : result;
      },
    }),
    searchProducts: tool({
      description: "Identify products by search text or a category slug from getAllCategories. Continue with the next page only when hasNextPage is true.",
      inputSchema: searchProductsInputSchema, outputSchema: searchProductsOutputSchema,
      execute: input => searchProducts(context, input),
    }),
    getAllCategories: tool({
      description: "List current category slugs, names and product counts.",
      inputSchema: categoriesInputSchema, outputSchema: categoriesOutputSchema,
      execute: input => categoriesStep(context, input),
    }),
    getProductDetails: tool({
      description: "Read description, price and current stock for an exact product ID from the catalog.",
      inputSchema: productDetailsInputSchema, outputSchema: productDetailsOutputSchema,
      execute: input => getProductDetails(context, input),
    }),
    bash: tool({
      description: "Calculate over prepared current-turn store artifacts in isolated Vercel Sandbox. Prefer report mode for return-rate and low-stock-top-sellers; supply the two artifact IDs. Script mode is exploratory bash, with selected JSON artifacts in /inputs; it cannot access memory or application credentials. Never supply invented store numbers.",
      inputSchema: bashInputSchema, outputSchema: bashOutputSchema,
      execute: (input, options) => bashStep(requireWorkspace(workspace), options.toolCallId, input),
    }),
    saveMemory: tool({
      description: "Save an explicitly requested employee preference, correction or business context in the shared store workspace. Upsert the same key for corrections. Never store secrets, customer details, transcripts or operational totals. A saved result requires a durable file checkpoint.",
      inputSchema: saveMemoryInputSchema, outputSchema: saveMemoryOutputSchema,
      execute: async (input, { toolCallId }) => {
        const context = requireWorkspace(workspace);
        const result = await saveMemoryStep(context, toolCallId, input);
        const retained = result && await recordOutputStep(context, toolCallId, result);
        if (retained) return saveMemoryOutputSchema.parse(retained.output);
        return await budgetFailure("saveMemory", context, toolCallId) as SaveMemoryOutput;
      },
    }),
    getAnalysisResult: tool({
      description: "Read up to three omitted rows of a historical calculation in this conversation by its exact assistantId/toolCallId and page or productId. This does not refresh store facts or rerun calculations. For current questions fetch fresh artifacts and calculate again.",
      inputSchema: getAnalysisResultInputSchema, outputSchema: getAnalysisResultOutputSchema,
      execute: input => analysisResultStep(requireWorkspace(workspace), input),
    }),
  } satisfies Record<AdminToolName, unknown>;
  return withBudget(tools, workspace);
}
