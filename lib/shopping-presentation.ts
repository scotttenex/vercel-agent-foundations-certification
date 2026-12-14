import type { ShoppingUIMessage } from "./agent";

type CatalogPart = Extract<ShoppingUIMessage["parts"][number], { type: "tool-searchProducts" }>;

export function catalogLookupText(part: CatalogPart, active: boolean) {
  if (part.state === "output-error" || part.state === "output-denied") {
    return "Products couldn’t be loaded. Please try again later.";
  }
  if (part.state === "output-available") {
    return part.output.error
      ? "Products couldn’t be loaded. Please try again later."
      : part.output.products.length === 0
        ? "No products matched that search."
        : `Found ${part.output.products.length} products in this selection.`;
  }
  return active ? "Looking up products…" : "Lookup interrupted. Please try again.";
}
