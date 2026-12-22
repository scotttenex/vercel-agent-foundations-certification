"use client"

import Image from "next/image"
import Link from "next/link"
import { Minus, Plus, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { useCart } from "@/components/cart-provider"
import { formatPrice } from "@/lib/format"

export function CartSheet() {
  const {
    isOpen,
    isPending,
    closeCart,
    cart,
    itemCount,
    removeFromCart,
    updateQuantity,
  } = useCart()

  const items = cart.items
  const currency = cart.currency || "USD"

  return (
    <Sheet open={isOpen} onOpenChange={closeCart}>
      <SheetContent side="right" className="flex min-w-0 flex-col" onCloseAutoFocus={(event) => {
        const trigger = document.getElementById("shopping-cart-trigger")
        if (trigger) { event.preventDefault(); trigger.focus() }
      }}>
        <SheetHeader className="pr-16">
          <SheetTitle>Shopping Cart ({itemCount})</SheetTitle>
          <SheetDescription className="sr-only">
            Review the items in your cart, adjust quantities, or remove items.
          </SheetDescription>
        </SheetHeader>

        {items.length === 0 ? (
          <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-4">
            <p className="text-muted-foreground">Your cart is empty</p>
            <Button variant="outline" onClick={closeCart} asChild>
              <Link href="/search">Continue Shopping</Link>
            </Button>
          </div>
        ) : (
          <>
            <div className="flex-1 overflow-y-auto">
              <ul aria-busy={isPending} className="divide-y divide-border">
                {items.map((item) => (
                  <li key={item.productId} className="px-4 py-4">
                    <div className="flex gap-2">
                      <div className="relative h-12 w-12 sm:h-20 sm:w-20 shrink-0 overflow-hidden rounded-md border border-border bg-secondary">
                        {item.product.images[0] && (
                          <Image
                            src={item.product.images[0]}
                            alt={item.product.name}
                            fill
                            className="object-cover"
                          />
                        )}
                      </div>
                      <div className="flex min-w-0 flex-1 flex-col">
                        <div className="flex justify-between">
                          <Link
                            href={`/products/${item.productId}`}
                            onClick={closeCart}
                            className="min-w-0 break-words text-sm font-medium text-foreground hover:underline"
                          >
                            {item.product.name}
                          </Link>
                          <button
                            aria-disabled={isPending}
                            onClick={() => { if (!isPending) removeFromCart(item.productId) }}
                            className="inline-flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground aria-disabled:opacity-50 focus-visible:outline-2"
                            aria-label={`Remove ${item.product.name}`}
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                        <p className="mt-1 text-sm text-muted-foreground">
                          {formatPrice(item.product.price, currency)}
                        </p>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <button
                            aria-disabled={isPending}
                            onClick={() => {
                              if (!isPending) updateQuantity(item.productId, item.quantity - 1)
                            }}
                            className="flex size-11 shrink-0 items-center justify-center rounded border aria-disabled:opacity-50 focus-visible:outline-2 border-border text-muted-foreground hover:text-foreground"
                            aria-label={`Decrease quantity of ${item.product.name}`}
                          >
                            <Minus className="h-3 w-3" />
                          </button>
                          <span className="w-8 text-center text-sm tabular-nums">
                            {item.quantity}
                          </span>
                          <button
                            aria-disabled={isPending}
                            onClick={() => {
                              if (!isPending) updateQuantity(item.productId, item.quantity + 1)
                            }}
                            className="flex size-11 shrink-0 items-center justify-center rounded border aria-disabled:opacity-50 focus-visible:outline-2 border-border text-muted-foreground hover:text-foreground"
                            aria-label={`Increase quantity of ${item.product.name}`}
                          >
                            <Plus className="h-3 w-3" />
                          </button>
                          <span className="ml-auto text-sm font-medium tabular-nums">
                            {formatPrice(item.lineTotal, currency)}
                          </span>
                        </div>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </div>

            <SheetFooter className="border-t border-border">
              <div className="w-full space-y-4">
                <div className="flex items-center justify-between text-base font-medium">
                  <span>Subtotal</span>
                  <span>{formatPrice(cart.subtotal, currency)}</span>
                </div>
                <p className="text-sm text-muted-foreground">
                  Shipping and taxes calculated at checkout.
                </p>
                <Button disabled className="w-full">
                  Checkout
                </Button>
                <p className="text-center text-xs text-muted-foreground">
                  Checkout coming soon
                </p>
              </div>
            </SheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  )
}
