import { tool } from "ai";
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
} from "./admin-contract";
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
  return readRecords(context, () => getBackOfficeSupportTickets(supportTicketsInputSchema.parse(input)), supportTicketsOutputSchema);
}

async function returnsHistoryStep(context: AdminToolContext, input: ReturnsHistoryInput) {
  "use step";
  return readRecords(context, () => getBackOfficeReturns(returnsHistoryInputSchema.parse(input)), returnsHistoryOutputSchema);
}

async function inventoryStockStep(context: AdminToolContext, input: InventoryStockInput) {
  "use step";
  return readRecords(context, () => getBackOfficeStock(inventoryStockInputSchema.parse(input)), inventoryStockOutputSchema);
}

async function salesAnalyticsStep(context: AdminToolContext, input: SalesAnalyticsInput) {
  "use step";
  return readRecords(context, () => getBackOfficeSales(salesAnalyticsInputSchema.parse(input)), salesAnalyticsOutputSchema);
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

export function createAdminTools(context: AdminToolContext) {
  return {
    getSupportTickets: tool({
      description: "Read support tickets by date, status, priority, category or staff username. Default limit 25, maximum 500. A full result may be truncated. No pagination.",
      inputSchema: supportTicketsInputSchema, outputSchema: supportTicketsOutputSchema,
      execute: input => supportTicketsStep(context, input),
    }),
    getReturnsHistory: tool({
      description: "Read returns by date, status or decision with associated order and refund information where available. Default limit 25, maximum 500. A full result may be truncated. No pagination.",
      inputSchema: returnsHistoryInputSchema, outputSchema: returnsHistoryOutputSchema,
      execute: input => returnsHistoryStep(context, input),
    }),
    getInventoryStock: tool({
      description: "Read one page of current stock. Low stock means 1–5 units. Both boolean filters support false. Keep filters and advance page while pagination.hasNextPage is true for complete results.",
      inputSchema: inventoryStockInputSchema, outputSchema: inventoryStockOutputSchema,
      execute: input => inventoryStockStep(context, input),
    }),
    getSalesAnalytics: tool({
      description: "Read product sales and aggregate totals for a date range or one product ID. Use the returned dates, currency and totals. Monetary amounts are integer cents.",
      inputSchema: salesAnalyticsInputSchema, outputSchema: salesAnalyticsOutputSchema,
      execute: input => salesAnalyticsStep(context, input),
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
  } satisfies Record<AdminToolName, unknown>;
}
