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
- `getProductDetails` coordinates separate durable product and stock steps. A completed product read stays checkpointed while stock retries. Missing products trigger no stock call; exhausted or permanent stock errors retain product details with explicitly unknown availability. Stock records must match the product ID.
- The API supplies no option/variant fields. The tool/UI state this limitation without inferring sizes or colors. Images and pagination remain optional in older search history; older product summaries render with an image fallback.
- The request allowlist permits only the three shopping tools. Failed known dynamic calls can be omitted for a follow-up, but original message IDs and the final user role are validated before cleanup.
- `AgentSidebar` owns the SDK chat above the mobile sheet, so closing it or switching breakpoints preserves messages and active responses. Product links close the mobile sheet on client navigation; desktop links keep the panel open. URL synchronization uses the live destination and preserves its query and hash.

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

The live scripts use Gateway model calls and store reads. The catalog demo discovers a category from API results, browses two distinct pages with the same filter/limit, and asks for details/stock for the second product on the latest page. The failure fixture checks empty results, permanent errors, a dropped HTTP 200 body recovering on the next durable attempt, and independent stock retries, without leaking its private marker. In the stock scenarios, any second product read fails: recovery and exhaustion must both reuse the completed product step.

## Recorded evidence — 2026-12-13

- The final live catalog demo passed with category `stationery`: page 1 returned `notebook_001`/`notebook_002`; page 2 returned `journal_001`/`pen_001`. Details resolved to `pen_001`, with an actual stock response of 12 available.
- Demo run IDs: `wrun_01M9SBFP4RX0HXT7Q8FTQ5R6WD`, `wrun_01M9SBFQVW0023MZYTWB21H0ZF`, `wrun_01M9SBFSA67R1HGTBD1GMVPR0G`, `wrun_01M9SBFTRND9JJ12S5262GCMCC`.
- The original two-product shopping/follow-up smoke passed. The second product remained the Matte Black Insulated Tumbler at $32.00 from 3200 cents.
- All 48 local tests and TypeScript checks pass. These include the retained Slice 1 regressions, real component rendering, category discovery and filter validation, actual pagination, metadata failure handling, product/stock identity checks, missing products, partial stock results and lowercase-currency legacy history. Failed SDK dynamic calls render a sanitized status even without assistant text, and invalid tool arguments allow a subsequent chat turn.
- The isolated live Workflow fixture passes for empty results, one-read permanent HTTP 403, dropped-response recovery on exactly two upstream reads and unrelated-request redirection. Its private marker is absent from chat and logs.
- Independent review found three issues: mismatched product IDs, lowercase currency compatibility and hidden category guidance. All three were corrected and regression tests pass. Original message-role/ID validation was also moved before history cleanup and covered by a regression test.
- Follow-up regressions reproduced blank dynamic failures and lost product details before the fixes. The extended live Workflow fixture now passes stock recovery with one product read and two stock reads, and retry exhaustion with one product read and four stock reads, retaining details with unknown availability.
- An independent verifier found no remaining defects in the three follow-up fixes. A fresh production build passes.
- The browser host was unavailable, so interactive checks used native Chrome in a disposable Guest window. At 400px, closing during a response allowed it to finish; reopening retained history, both product links closed the sheet and reached the correct page, product images loaded, and a follow-up about “the second one” returned the correct details. Switching to 1024px retained both turns and desktop product navigation kept the chat visible. Escape closed the mobile sheet and Enter submitted messages; a complete keyboard/screen-reader audit was not performed.
