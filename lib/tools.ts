import { tool } from "ai";
import { getStepMetadata, RetryableError } from "workflow";
import { ApiRequestError, getCategories, getProductById, getProductsPage, getProductStock } from "./api";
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

async function getProductDetailsStep(input: z.infer<typeof productDetailsInputSchema>) {
  "use step";
  let product;
  try {
    const record = await getProductById(input.productId, { cache: "no-store" });
    if (record.id !== input.productId) throw new Error("Product record does not match requested ID.");
    product = productDetailsOutputSchema.shape.product.unwrap().parse({
      ...productSummary(record), description: record.description, category: record.category,
    });
  } catch (error) {
    retryCatalogFailure(error);
    const missing = error instanceof ApiRequestError && error.status === 404;
    return { product: null, stock: null, notice: "Product details unavailable.", error: missing
      ? "That product could not be found. Try searching the catalog again."
      : "I couldn't load that product right now. Please try again later." };
  }
  let stock = null;
  let stockError: string | undefined;
  try {
    stock = productDetailsOutputSchema.shape.stock.unwrap().parse(await getProductStock(product.id));
    if (stock.productId !== product.id) throw new Error("Stock record does not match product.");
  } catch (error) {
    retryCatalogFailure(error);
    stock = null;
    stockError = "Current availability couldn't be checked. Stock is unknown.";
  }
  return { product, stock, stockError, notice: "The store API does not provide product option or variant data." };
}

export const shoppingTools = {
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
    inputSchema: productDetailsInputSchema, outputSchema: productDetailsOutputSchema, execute: getProductDetailsStep,
  }),
};
