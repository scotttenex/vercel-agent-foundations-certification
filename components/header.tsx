import Link from "next/link";
import { Search } from "lucide-react";
import { AgentButton } from "@/components/agent-button";
import { CartButton } from "@/components/cart-button";

export function Header() {
  return (
    <header className="sticky top-0 z-50 w-full border-b border-border bg-background">
      <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4">
        <Link href="/" className="flex items-center gap-2">
          <svg
            className="h-5 w-5"
            viewBox="0 0 76 65"
            fill="currentColor"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path d="M37.5274 0L75.0548 65H0L37.5274 0Z" />
          </svg>
          <span className="font-semibold">Ship It Shop</span>
        </Link>

        <nav className="flex items-center gap-1 sm:gap-4">
          <Link
            href="/search"
            className="inline-flex size-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2"
            aria-label="Search products"
          >
            <Search className="h-5 w-5" />
          </Link>
          <CartButton />
          <AgentButton />
        </nav>
      </div>
    </header>
  );
}
