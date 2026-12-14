import Link from "next/link"
import Image from "next/image"
import { formatPrice } from "@/lib/format"
import type { Product } from "@/lib/types"

interface ProductCardProps {
  product: Pick<Product, "id" | "name" | "price" | "currency" | "images">
  priority?: boolean
  imageSizes?: string
  onNavigate?: () => void
}

export function ProductCard({ product, priority = false, imageSizes = "(min-width: 1024px) 25vw, (min-width: 640px) 33vw, 50vw", onNavigate }: ProductCardProps) {
  const image = product.images[0]
  return (
    <Link
      href={`/products/${product.id}`}
      onNavigate={onNavigate}
      className="group block overflow-hidden rounded-lg border border-border bg-card transition-colors hover:border-foreground/20"
    >
      <div className="relative aspect-square overflow-hidden bg-secondary">
        {image && (
          <Image
            src={image}
            alt={product.name}
            fill
            priority={priority}
            sizes={imageSizes}
            className="object-cover transition-transform duration-300 group-hover:scale-105"
          />
        )}
        {!image && <span className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">Image unavailable</span>}
      </div>
      <div className="p-4">
        <h3 className="text-sm font-medium text-foreground">{product.name}</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          {formatPrice(product.price, product.currency)}
        </p>
      </div>
    </Link>
  )
}
