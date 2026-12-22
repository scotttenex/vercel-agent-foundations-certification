import { tool } from "ai";
import { getStepMetadata, RetryableError } from "workflow";
import { start } from "workflow/api";
import { HookConflictError } from "workflow/errors";
import { ApiRequestError, getCategories, getProductById, getProductsPage, getProductStock } from "./api";
import { getReturnStatusInputSchema, returnOrderInputSchema, returnTaskSchema, type ReturnTask } from "./return-contract";
import { readSession, ShoppingSessionError } from "./shopping-session";
import { attachReturnStep, readReturnTask, reserveReturnStep, type ReturnOwner } from "./shopping-returns";
import { returnFlow } from "./workflows/return-flow";
import {
  categoriesInputSchema, categoriesOutputSchema, isTransientCatalogStatus,
  paginationSchema, productDetailsInputSchema, productDetailsOutputSchema,
  productSummarySchema, searchProductsInputSchema, searchProductsOutputSchema,
} from "./shopping-contract";
import type { Product } from "./types";
import type { z } from "zod";

function retryCatalogFailure(error: unknown) {
  const { attempt, maxAttempts } = getStepMetadata();
  if (error instanceof ApiRequestError && isTransientCatalogStatus(error.status) && attempt < maxAttempts) {
    throw new RetryableError("Catalog temporarily unavailable.", { retryAfter: `${attempt}s` });
  }
}

function productSummary(product: Product) {
  return productSummarySchema.parse({
    id: product.id, name: product.name, price: product.price, currency: product.currency,
    images: product.images, url: `/products/${encodeURIComponent(product.id)}`,
  });
}

async function searchProductsStep(input: z.infer<typeof searchProductsInputSchema>) {
  "use step";
  const { stepId, attempt } = getStepMetadata();
  console.info("[shopping.catalog]", { stepId, attempt });
  if (process.env.NODE_ENV === "development" &&
      process.env.WORKFLOW_TEST_FAIL_ONCE === "1" && attempt === 1) {
    throw new RetryableError("Temporary catalog test failure.", { retryAfter: "1s" });
  }
  try {
    if (input.category) {
      const categories = categoriesOutputSchema.parse({ categories: await getCategories({ cache: "no-store" }) });
      if (!categories.categories.some(category => category.slug === input.category)) {
        return { products: [], limit: input.limit, notice: "This category is unavailable.", error: "Choose a category from the store's current category list." };
      }
    }
    const result = await getProductsPage({ ...input, page: input.page ?? 1 }, { cache: "no-store" });
    return searchProductsOutputSchema.parse({
      products: result.products.map(productSummary),
      pagination: paginationSchema.parse(result.pagination),
      limit: input.limit,
      notice: "One catalog page; use pagination to continue browsing. Prices are integer cents.",
    });
  } catch (error) {
    retryCatalogFailure(error);
    return { products: [], limit: input.limit, notice: "The catalog lookup did not succeed.", error: "I couldn't load products right now. Please try again later." };
  }
}

async function getAllCategoriesStep() {
  "use step";
  try {
    return categoriesOutputSchema.parse({ categories: await getCategories({ cache: "no-store" }) });
  } catch (error) {
    retryCatalogFailure(error);
    return { categories: [], error: "I couldn't load categories right now. Please try again later." };
  }
}

async function getProductStep(input: z.infer<typeof productDetailsInputSchema>) {
  "use step";
  try {
    const record = await getProductById(input.productId, { cache: "no-store" });
    if (record.id !== input.productId) throw new Error("Product record does not match requested ID.");
    const product = productDetailsOutputSchema.shape.product.unwrap().parse({
      ...productSummary(record), description: record.description, category: record.category,
    });
    return { product };
  } catch (error) {
    retryCatalogFailure(error);
    const missing = error instanceof ApiRequestError && error.status === 404;
    return { product: null, error: missing
      ? "That product could not be found. Try searching the catalog again."
      : "I couldn't load that product right now. Please try again later." };
  }
}

async function getStockStep(productId: string) {
  "use step";
  try {
    const stock = productDetailsOutputSchema.shape.stock.unwrap().parse(await getProductStock(productId));
    if (stock.productId !== productId) throw new Error("Stock record does not match product.");
    return { stock };
  } catch (error) {
    retryCatalogFailure(error);
    return { stock: null, stockError: "Current availability couldn't be checked. Stock is unknown." };
  }
}

async function getProductDetails(input: z.infer<typeof productDetailsInputSchema>) {
  const result = await getProductStep(input);
  if (!result.product) return { ...result, stock: null, notice: "Product details unavailable." };
  const availability = await getStockStep(result.product.id);
  return { ...result, ...availability, notice: "The store API does not provide product option or variant data." };
}

const catalogTools = {
  searchProducts: tool({
    description: "Browse or search one page of store products by optional text and a category slug discovered with getAllCategories. For more results, preserve filters and increase page only when hasNextPage is true. Prices are integer cents.",
    inputSchema: searchProductsInputSchema, outputSchema: searchProductsOutputSchema, execute: searchProductsStep,
  }),
  getAllCategories: tool({
    description: "Discover current store categories, their filter slugs and product counts. Do not invent category filters.",
    inputSchema: categoriesInputSchema, outputSchema: categoriesOutputSchema, execute: getAllCategoriesStep,
  }),
  getProductDetails: tool({
    description: "Get the description, price, images and current stock for a real product ID from earlier catalog results. Stock may be unknown; no option or variant data is available.",
    inputSchema: productDetailsInputSchema, outputSchema: productDetailsOutputSchema, execute: getProductDetails,
  }),
};

async function returnOrder(context: ReturnOwner | undefined, input: z.infer<typeof returnOrderInputSchema>): Promise<ReturnTask> {
  if (!context?.id || !context.ownerHash || !context.messageId) throw new Error("A shopping conversation is required to start a return.");
  const parsed = returnOrderInputSchema.safeParse(input);
  if (!parsed.success) throw new Error("Please provide a valid order ID and a return reason of 3 to 500 characters.");
  const { orderId, reason } = parsed.data;
  const owner = { id: context.id, ownerHash: context.ownerHash, messageId: context.messageId };
  const reservation = await reserveReturnStep(owner, orderId, reason).catch(() => {
    throw new Error("We couldn't check existing return requests. Please try again in this conversation.");
  });
  const { task, token } = reservation;
  if (reservation.conflict) {
    const message = "A request already exists for this order with a different reason. Its original reason was kept.";
    return { ...task, message, notice: "original_reason_retained",
      ...(!reservation.attached ? { admission: "unconfirmed" as const } : {}) };
  }
  if (reservation.attached) return task;

  // Workflow 5 start() is itself a step. Never await the child's returnValue.
  const request = { ...owner, actionId: task.actionId, reason };
  let admittedId: string | undefined;
  try {
    const child = await start(returnFlow, [request], { hook: { token, minRetention: "2 days" } });
    admittedId = child.runId;
  } catch (error) {
    if (HookConflictError.is(error)) admittedId = error.conflictingRunId;
    // An ambiguous response must resolve through this same hook in the step.
  }
  try { return await attachReturnStep(request, token, admittedId); }
  catch { throw new Error("We couldn't confirm the return request. Check again with the same order and reason."); }
}

async function getReturnStatusStep(owner: Pick<ReturnOwner, "id" | "ownerHash">, actionId: string) {
  "use step";
  try {
    const session = await readSession(owner.id, owner.ownerHash);
    const referenced = Object.values(session.turns ?? {}).some(turn =>
      turn.returnReferences?.some(reference => reference.actionId === actionId));
    return await readReturnTask(session, actionId, referenced);
  } catch (error) {
    if (error instanceof ShoppingSessionError && error.status === 404) {
      return "Return request not found in this conversation or expired. Do not submit another request.";
    }
    const { attempt, maxAttempts } = getStepMetadata();
    if (attempt < maxAttempts) {
      throw new RetryableError("Return tracking temporarily unavailable.", { retryAfter: `${attempt}s` });
    }
    return "Return tracking is temporarily unavailable. Processing and outcome are unconfirmed. Check again later without resubmitting.";
  }
}

async function getReturnStatus(context: ReturnOwner | undefined, input: z.infer<typeof getReturnStatusInputSchema>) {
  if (!context?.id || !context.ownerHash) throw new Error("A shopping conversation is required to check return status.");
  const parsed = getReturnStatusInputSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid return reference. Use the saved action ID.");
  const result = await getReturnStatusStep({ id: context.id, ownerHash: context.ownerHash }, parsed.data.actionId);
  // Raise a tool error outside the step so permanent misses don't trigger Workflow retries.
  if (typeof result === "string") throw new Error(result);
  return result;
}

export function createShoppingTools(context?: ReturnOwner) {
  return {
    ...catalogTools,
    getReturnStatus: tool({
      description: "Read the current status of a saved return using its actionId from this conversation. Always use this for status follow-ups. Never starts or repeats a return.",
      inputSchema: getReturnStatusInputSchema,
      outputSchema: returnTaskSchema,
      execute: input => getReturnStatus(context, input),
    }),
    returnOrder: tool({
      description: "Start a background return for an entire order only when requested by the shopper. Use their exact order ID and reason. Repeats keep the original request. Starting is not filing or refund issuance.",
      inputSchema: returnOrderInputSchema,
      outputSchema: returnTaskSchema,
      execute: input => returnOrder(context, input),
    }),
  };
}

export const shoppingTools = createShoppingTools();
