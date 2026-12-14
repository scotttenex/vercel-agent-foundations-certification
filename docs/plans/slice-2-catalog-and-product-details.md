# Slice 2: catalog browsing and product details

## Outcome and boundaries

Shoppers discover current categories, browse filtered catalog pages, and inspect a referenced product through cards and rich details in the existing chat. Model calls still use AI Gateway and WorkflowAgent. All catalog tools use durable read steps and the Slice 1 stream completion/error handling.

Planning PR #1 and Slice 1 PR #2 were merged into `main` before this branch. Production deployment `vercel-agent-foundations-certification-o9lzj8dus-tenex.vercel.app` reached Ready; storefront/product HTTP checks returned 200, unauthenticated administration redirected to login, and malformed chat input returned 400.

Returns, page-refresh recovery, employee tools and persistent memory remain later slices. No dependencies or credentials were added. Unrelated local learning notes remain untouched.

## Existing patterns used

- Extend the existing API helpers and types. `getProductsPage` preserves `meta.pagination`; existing `getProducts` still returns an array and keeps its storefront caching defaults. Product/category helpers accept the same optional `no-store` mode already used for agent catalog reads.
- Extend the existing Zod schemas, inferred AI SDK message types, shopping-only tool registry, `use step` execution, bounded transient retry policy, and sanitized unavailable results. Metadata reads classify interrupted response bodies like ordinary reads.
- Reuse `ProductCard`, Next Image/Link, the integer-cent money formatter, existing product routes and AI Elements conversation. A focused `ShoppingToolResult` renders a single column suited to the chat sidebar and a detail panel with a keyboard-focusable image region.
- Search gains optional category/page filters, defaults to page 1 and limit 10, and caps the limit at 20. Category slugs are discovered and validated from current API categories, rather than the static category list. Only actual pagination metadata supports further browsing.
- `getProductDetails` returns whitelisted product fields plus current stock. Missing products trigger no stock call. Transient stock errors retry; exhausted or permanent stock errors retain product details with explicitly unknown availability. Stock records must match the product ID.
- The API supplies no option/variant fields. The tool/UI state this limitation without inferring sizes or colors. Images and pagination remain optional in older search history; older product summaries render with an image fallback.
- The request allowlist permits only the three shopping tools. Failed known dynamic calls can be omitted for a follow-up, but original message IDs and the final user role are validated before cleanup.

## Verification

```bash
pnpm test
pnpm typecheck
pnpm build
# With the normal local dev server running:
pnpm smoke:shopping
pnpm smoke:catalog
# Stop the normal dev server before the isolated fixture:
pnpm smoke:catalog-errors
```

Unit/integration tests use Node's test runner, installed SDK mocks and the installed Next compiler for component rendering. They need no network or credentials. The real route, tools, API helpers, product cards and formatter are exercised; provider/runtime and Next browser wrappers are replaced only at their boundaries.

The live scripts use Gateway model calls and store reads. The catalog demo discovers a category from API results, browses two distinct pages with the same filter/limit, and asks for details/stock for the second product on the latest page. The failure fixture checks empty results, permanent errors, and a dropped HTTP 200 body recovering on the next durable attempt, without leaking its private marker.

## Recorded evidence — 2026-12-13

- Live catalog demo passed with category `stationery`: page 1 returned `notebook_001`/`notebook_002`; page 2 returned `journal_001`/`pen_001`. Details resolved to `pen_001`, with an actual stock response of 25 available.
- Demo run IDs: `wrun_01M9RY644CAZ57ZSN28295R64M`, `wrun_01M9RY666S4YA6XNFQ4TQWKXRM`, `wrun_01M9RY67RPDMCMVAC4Q3JS19KA`, `wrun_01M9RY698CZC1PS7QD1G7V1G80`.
- The original two-product shopping/follow-up smoke passed. The second product remained the Matte Black Insulated Tumbler at $32.00 from 3200 cents.
- All 45 local tests and TypeScript checks pass. These include the retained Slice 1 regressions, real component rendering, category discovery and filter validation, actual pagination, metadata failure handling, product/stock identity checks, missing products, partial stock results and lowercase-currency legacy history.
- The isolated live Workflow fixture passes for empty results, one-read permanent HTTP 403, dropped-response recovery on exactly two upstream reads and unrelated-request redirection. Its private marker is absent from chat and logs.
- Independent review found three issues: mismatched product IDs, lowercase currency compatibility and hidden category guidance. All three were corrected and regression tests pass. Original message-role/ID validation was also moved before history cleanup and covered by a regression test.
- A fresh production build passes; the final build result is checked before committing this slice.
- Browser inventory reported that its access host was unavailable. Component rendering checks pass, but interactive mobile layout, actual image loading and keyboard navigation are not claimed as verified.
