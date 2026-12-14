import { tool } from "ai";
import { getStepMetadata, RetryableError } from "workflow";
import { ApiRequestError, getProducts } from "./api";
import {
  isTransientCatalogStatus,
  searchProductsInputSchema,
  searchProductsOutputSchema,
} from "./shopping-contract";
import type { z } from "zod";

async function searchProductsStep(input: z.infer<typeof searchProductsInputSchema>) {
  "use step";

  const { stepId, attempt, maxAttempts } = getStepMetadata();
  console.info("[shopping.catalog]", { stepId, attempt });

  // Local verification only. Never controlled by a prompt or request body.
  if (process.env.NODE_ENV === "development" &&
      process.env.WORKFLOW_TEST_FAIL_ONCE === "1" && attempt === 1) {
    throw new RetryableError("Temporary catalog test failure.", { retryAfter: "1s" });
  }

  try {
    // Agent retries must read the upstream response again. Next.js's cache
    // writer also logs credentialed URLs when a cached download is interrupted.
    const products = await getProducts({ search: input.search, limit: input.limit, page: 1 }, { cache: "no-store" });
    return searchProductsOutputSchema.parse({
      products: products.map(product => ({
        id: product.id,
        name: product.name,
        price: product.price,
        currency: product.currency,
        url: `/products/${encodeURIComponent(product.id)}`,
      })),
      limit: input.limit,
      notice: "Limited first-page selection; more products may exist. Prices are integer cents.",
    });
  } catch (error) {
    if (error instanceof ApiRequestError && isTransientCatalogStatus(error.status) && attempt < maxAttempts) {
      // Do not serialize the upstream error: it may contain a credentialed URL.
      throw new RetryableError("Catalog temporarily unavailable.", { retryAfter: `${attempt}s` });
    }
    return {
      products: [],
      limit: input.limit,
      notice: "The catalog lookup did not succeed.",
      error: "I couldn't load products right now. Please try again later.",
    };
  }
}

export const shoppingTools = {
  searchProducts: tool({
    description: "Search store products by optional text, or browse a limited selection without a search. Prices are integer cents. No stock or category filters in this tool yet.",
    inputSchema: searchProductsInputSchema,
    outputSchema: searchProductsOutputSchema,
    execute: searchProductsStep,
  }),
};
