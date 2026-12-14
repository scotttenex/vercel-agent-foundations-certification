import Image from "next/image";
import Link from "next/link";
import type { ShoppingUIMessage } from "@/lib/agent";
import { formatPrice } from "@/lib/format";
import { catalogLookupText } from "@/lib/shopping-presentation";
import { ProductCard } from "@/components/product-card";
import { ShoppingReturnResult } from "@/components/shopping-return-result";

type ShoppingToolPart = Extract<ShoppingUIMessage["parts"][number], { type: `tool-${string}` | "dynamic-tool" }>;

export function ShoppingToolResult({ part, active, onProductNavigate }: { part: ShoppingToolPart; active: boolean; onProductNavigate?: () => void }) {
  if (part.type === "tool-returnOrder" || (part.type === "dynamic-tool" && part.toolName === "returnOrder")) {
    return <ShoppingReturnResult part={part} active={active} />;
  }
  if (part.type === "dynamic-tool") {
    if (part.state !== "output-error" && part.state !== "output-denied") return null;
    const label = part.toolName === "searchProducts" ? "Products" : part.toolName === "getAllCategories" ? "Categories" : part.toolName === "getProductDetails" ? "Product details" : null;
    return label ? <p role="status" className="text-sm text-muted-foreground">{label} couldn’t be loaded. Please try again.</p> : null;
  }
  if (part.type === "tool-searchProducts") {
    const output = part.state === "output-available" ? part.output : undefined;
    return (
      <section aria-label="Product search results" className="min-w-0 space-y-3">
        <p role="status" className="text-sm text-muted-foreground">{catalogLookupText(part, active)}</p>
        {output && !output.error && <>
          {output.pagination && <p className="text-sm text-muted-foreground">
            Page {output.pagination.page} · {output.pagination.total} matching products.
            {output.pagination.hasNextPage ? " Ask for more to see the next page." : " No further pages."}
          </p>}
          <div className="grid min-w-0 grid-cols-1 gap-3">
            {output.products.map(product => <ProductCard key={product.id} product={{ ...product, images: product.images ?? [] }} imageSizes="(max-width: 767px) 85vw, 240px" onNavigate={onProductNavigate} />)}
          </div>
        </>}
      </section>
    );
  }

  const label = part.type === "tool-getAllCategories" ? "Categories" : "Product details";
  if (part.state !== "output-available") {
    const failed = part.state === "output-error" || part.state === "output-denied";
    return <p role="status" className="text-sm text-muted-foreground">{
      failed ? `${label} couldn’t be loaded. Please try again later.`
        : active ? `Looking up ${label.toLowerCase()}…` : "Lookup interrupted. Please try again."
    }</p>;
  }
  if (part.output.error) return <p role="status" className="text-sm text-muted-foreground">{part.output.error}</p>;

  if (part.type === "tool-getAllCategories") {
    return <section aria-label="Store categories" className="space-y-2">
      <h3 className="text-sm font-medium">Store categories</h3>
      {part.output.categories.length === 0 ? <p role="status">No categories are available.</p> :
        <ul className="space-y-1 text-sm">{part.output.categories.map(category =>
          <li key={category.slug}>{category.name} <span className="text-muted-foreground">({category.productCount})</span></li>
        )}</ul>}
    </section>;
  }

  const { product, stock, stockError, notice } = part.output;
  if (!product) return <p role="status">This product is unavailable. Try searching again.</p>;
  return <article aria-label={`Details for ${product.name}`} className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-3">
    <div role="region" tabIndex={0} className="flex snap-x gap-2 overflow-x-auto" aria-label="Product images">
      {(product.images ?? []).map((src, index) => <div key={`${src}-${index}`} className="relative aspect-square w-full shrink-0 snap-start overflow-hidden rounded-md bg-secondary">
        <Image src={src} alt={`${product.name}, image ${index + 1}`} fill sizes="(max-width: 767px) 85vw, 240px" className="object-cover" />
      </div>)}
      {!product.images?.length && <p className="text-sm text-muted-foreground">Image unavailable</p>}
    </div>
    <h3 className="break-words text-base font-semibold">{product.name}</h3>
    <p className="text-sm font-medium">{formatPrice(product.price, product.currency)}</p>
    <p className="break-words text-sm">{product.description}</p>
    <p role="status" className="text-sm">{stockError ?? (!stock ? "Current availability is unknown." : !stock.inStock
      ? "Out of stock" : stock.lowStock ? `Only ${stock.stock} left in stock` : `In stock (${stock.stock} available)`)}</p>
    <p className="text-sm text-muted-foreground">{notice}</p>
    <Link href={product.url} onNavigate={onProductNavigate} className="inline-flex min-h-11 items-center text-sm underline underline-offset-4">View product</Link>
  </article>;
}
