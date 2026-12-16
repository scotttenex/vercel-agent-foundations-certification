# Slice 5 — protected durable admin conversation

## Goal and starting point

Employees investigate support, returns, inventory and sales in a separate read-only conversation. PR #5 was squash-merged as `ae32ea81a2c63c376a11dbd74e9d067487bd8f9f`; this branch starts there. The original development server and unrelated learning notes remain untouched.

## Implementation contract

- Replace the starter password-bearing cookie with a random opaque session, hashed in managed Redis with a fixed 24-hour expiry. Keep the assignment password in server-only `ADMIN_PASSWORD`; missing configuration fails closed. Protect pages and every chat/history/stream endpoint independently. Logout revokes access. Durable steps recheck it before new model steps and reads; a Workflow-serializable Gateway model also rechecks every provider dispatch attempt inside the SDK retry loop. Slow terminal replays keep checking authorization until their reader closes. Authorization runs independently of Workflow status and wake operations; delivery waits for an initial check and pauses whenever the five-second verification window expires. Freshness is measured from lookup start, so a delayed positive reply must be refreshed while delivery remains gated. Early timers reschedule, and renewed checks replace their prior timers. Revocation, expiry or an authentication outage closes only the connection reader.
- Keep employee history, ownership, tool schemas and Workflow admission separate from shopping. Use canonical server history, atomic revisions and stable message/assistant/run IDs. Retry an ambiguous submission with the same message ID; refresh reconnects to accepted work. The browser stores only the conversation UUID, never employee messages.
- Use AI SDK `WorkflowAgent` with AI Gateway, bounded to eight model steps. Only `stop` and `tool-calls` are successful finish reasons; all other outcomes and model error parts fail the turn. Failed text/reasoning remains visible as interrupted content and is excluded from follow-up model input, even when the part ended before failure. Completed validated tool results remain available. Oversized-response fallbacks also mark prose interrupted and retain completed tools when they fit the existing storage bounds. Durable read steps retry transient failures without repeating completed tool calls. Reuse neutral bounded stream/cursor primitives where possible while preserving shopping behavior.
- Implement `getSupportTickets`, `getReturnsHistory`, `getInventoryStock`, `getSalesAnalytics` and the three read-only catalog tools. Validate every existing filter, real dates and date ordering. Preserve `false`, date/count/currency/totals metadata, inventory pagination, return items and associated order/refund fields when supplied. Empty, missing and failed results remain distinct.
- Connect the existing employee shell with AI Elements, suggestions, streaming text, readable tool results, accessible progress/failure/reconnect controls and follow-up context. Disable Markdown images in assistant prose; validated catalog images render through tool cards. Format known currencies from integer cents; do not invent a currency for fields that lack one. Explain limited coverage.

## Interfaces and configuration

- `POST /api/admin/chat/session` creates a conversation; `GET /api/admin/chat/session?id=...` restores canonical state.
- `POST /api/admin/chat` accepts `{id, expectedRevision, message}` with a single user text part. Histories and assistant tool results are server-owned.
- `GET /api/admin/chat/[runId]/stream?id=...&startIndex=...` replays only a run bound to that owned conversation. Authentication and origin checks precede run access.
- Request bodies and potentially slow admission/reconciliation operations are followed by revalidation of the original identity before conversation access or protected response delivery. Response checks measure freshness from lookup start, retry a stale success once, and return 503 if both replies are stale. Accepted work keeps its original run if logout denies its response. Status polling continues independently of a single in-flight wake, so a stalled wake cannot delay terminal detection. Polling readers guard delayed wake operations; an unused claim is released only by its unique claim ID, while dispatched or ambiguous wakes retain their throttle.
- Responses are uncached. Missing/invalid authentication requires login; foreign/expired conversations are unavailable; conflicts require reconciliation; transient failures offer reconnect.
- Reuse the existing Redis connection and environment isolation. `ADMIN_PASSWORD` is the only new required variable. Vercel Secret values may be omitted by environment pulls; configure the local value privately. No dependencies or shopping record migration are required.

## Verification and delivery

Test authentication, forged cookies, revocation, expiry and unavailable Redis; each tool filter, schema and failure mode; duplicate and ambiguous submissions; model/tool retries; replay and refresh; session/capability isolation; UI rendering, money, metadata and mobile access. Run the full suite, TypeScript, isolated production build, configured-secret scans and authenticated read-only store smoke. Independent code and architecture reviews precede a new PR. Keep that PR open for review.

Initial Slice 5 verification on 2026-12-15 (before follow-up review fixes):

- All 361 repository tests passed (88 admin tests), including real SDK retry authorization, revocation during a delayed terminal replay, configuration removal with an existing login, rejected response windows, and client recovery after disconnect at UI chunk 6.
- TypeScript and the production build passed; Workflow compiled 52 steps and three workflows. The build used an isolated copy with a temporary Turbopack resolution root for the shared local dependency symlink; application configuration is unchanged.
- Authenticated smoke passed against managed Redis, AI Gateway and the real store API across three runs: inventory, product follow-up, support tickets, returns history and sales analytics. Anonymous and forged-cookie access were denied.
- Real Next.js login/logout and token rotation passed against an isolated Redis fixture. Chrome at 320 × 568 showed no horizontal overflow, including long identifiers, with measured chat controls at least 44 pixels tall.
- Configured-secret scans passed across 311 current source/configuration/test files and 348 production browser bundles. The public store API origin also stayed out of browser bundles.
- Independent code review returned `APPROVE` and architecture review returned `CLEAR` after fixes for retry authorization, slow replay revocation, Markdown images, missing configuration and reversed response windows.

The real store returned a historical return with `order: null`; this is accepted without losing the return/refund metadata and has a regression test. No store mutations were exercised by admin verification. There is no installed lint script; TypeScript, parser checks, tests and build provide static validation.

## Follow-up review fixes

The follow-up fixes passed all 409 repository tests, including 78 targeted flow/recovery/session tests. TypeScript, JavaScript parser checks, `git diff --check`, and an isolated production build passed; Workflow compiled 52 steps and three workflows. The build used a local empty-catalog/promotion fixture without store, Gateway, or Redis access. Live service smoke was not repeated for these fixes. No lint configuration or script is installed.

Regression coverage includes delayed request bodies, admission, reconciliation and already-sampled identity replies; stalled status/wake operations; early or overdue heartbeat timers; disconnect/expiry cleanup; exact-ID wake release and immediate reconnect; permanent wake failures; unsuccessful model finish reasons; and bounded preservation of completed tools while interrupted prose is excluded from later model context. Independent follow-up code review returned `APPROVE` and architecture returned `CLEAR`, with no remaining actionable findings.

## Limits

This remains assignment-grade shared-password employee access, not individual staff accounts. Already dispatched work cannot be undone by logout, but subsequent reads/model steps and HTTP access require current authorization. Sandbox arithmetic, cross-tool joins/rates/rankings, bash execution and persistent memory remain Slices 6–7. Store read-only access does not imply changing inventory, tickets or refunds. New code does not rewrite existing repository history.


## Second follow-up review fixes

The shared identity lookup returns a server-only `verifiedAt` timestamp for the successful lookup start; streams use it directly so a fresh retry opens delivery without an extra lookup. It applies the same bounded freshness policy to page/HTTP authentication and each durable model/tool dispatch: a positive Redis reply must be less than five seconds old from lookup start, one stale reply is retried, and two stale replies fail closed with 503.

Attached-run verification no longer awaits a recovery wake. Restore, replay and duplicate submissions can inspect terminal status and return independently. Recovery wakes use a ten-second deadline; an undispatched claim has a separate ten-second cleanup budget tracked through request completion. The caller retains its exact claim ID across lost acknowledgements. Initial reader wakes share the same error handling and bounded lifetime as polling wakes, including permanent ownership failures. Dispatched or ambiguous SDK resumes keep their 60-second throttle; deadlines cannot cancel an already dispatched SDK operation. If cleanup itself fails, the throttle remains the bounded fallback.

Deterministic framing failures retain validated completed tools from an immutable last-good snapshot with an explicit failure notice. Interrupted prose and incomplete or preliminary tools stay out of subsequent model input. Existing storage bounds and finalization identity remain unchanged.

Regression tests cover delayed pre-logout identity replies at initial authentication, proxy, provider retry and store-read boundaries; stalled initial restore/replay/duplicate wake delivery; lost claim acknowledgements and exact-ID cleanup lifetime/deadlines; and completed tool preservation across malformed later framing. All 443 repository tests passed. TypeScript, JavaScript parser checks, `git diff --check`, and an isolated production build passed (52 steps, three workflows). The build used a local store fixture without live store, Gateway or Redis access; live smoke was not repeated. Independent follow-up code review returned `APPROVE` and architecture returned `CLEAR` after the deadline regressions were verified. No lint script or configuration is installed. No new dependency, environment variable, HTTP schema or Redis migration is required.
