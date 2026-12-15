# Slice 5 — protected durable admin conversation

## Goal and starting point

Employees investigate support, returns, inventory and sales in a separate read-only conversation. PR #5 was squash-merged as `ae32ea81a2c63c376a11dbd74e9d067487bd8f9f`; this branch starts there. The original development server and unrelated learning notes remain untouched.

## Implementation contract

- Replace the starter password-bearing cookie with a random opaque session, hashed in managed Redis with a fixed 24-hour expiry. Keep the assignment password in server-only `ADMIN_PASSWORD`; missing configuration fails closed. Protect pages and every chat/history/stream endpoint independently. Logout revokes access. Durable steps recheck it before new model steps and reads; a Workflow-serializable Gateway model also rechecks every provider dispatch attempt inside the SDK retry loop. Slow terminal replays keep checking authorization until their reader closes.
- Keep employee history, ownership, tool schemas and Workflow admission separate from shopping. Use canonical server history, atomic revisions and stable message/assistant/run IDs. Retry an ambiguous submission with the same message ID; refresh reconnects to accepted work. The browser stores only the conversation UUID, never employee messages.
- Use AI SDK `WorkflowAgent` with AI Gateway, bounded to eight model steps. Durable read steps retry transient failures without repeating completed tool calls. Reuse neutral bounded stream/cursor primitives where possible while preserving shopping behavior.
- Implement `getSupportTickets`, `getReturnsHistory`, `getInventoryStock`, `getSalesAnalytics` and the three read-only catalog tools. Validate every existing filter, real dates and date ordering. Preserve `false`, date/count/currency/totals metadata, inventory pagination, return items and associated order/refund fields when supplied. Empty, missing and failed results remain distinct.
- Connect the existing employee shell with AI Elements, suggestions, streaming text, readable tool results, accessible progress/failure/reconnect controls and follow-up context. Disable Markdown images in assistant prose; validated catalog images render through tool cards. Format known currencies from integer cents; do not invent a currency for fields that lack one. Explain limited coverage.

## Interfaces and configuration

- `POST /api/admin/chat/session` creates a conversation; `GET /api/admin/chat/session?id=...` restores canonical state.
- `POST /api/admin/chat` accepts `{id, expectedRevision, message}` with a single user text part. Histories and assistant tool results are server-owned.
- `GET /api/admin/chat/[runId]/stream?id=...&startIndex=...` replays only a run bound to that owned conversation. Authentication and origin checks precede run access.
- Responses are uncached. Missing/invalid authentication requires login; foreign/expired conversations are unavailable; conflicts require reconciliation; transient failures offer reconnect.
- Reuse the existing Redis connection and environment isolation. `ADMIN_PASSWORD` is the only new required variable. Vercel Secret values may be omitted by environment pulls; configure the local value privately. No dependencies or shopping record migration are required.

## Verification and delivery

Test authentication, forged cookies, revocation, expiry and unavailable Redis; each tool filter, schema and failure mode; duplicate and ambiguous submissions; model/tool retries; replay and refresh; session/capability isolation; UI rendering, money, metadata and mobile access. Run the full suite, TypeScript, isolated production build, configured-secret scans and authenticated read-only store smoke. Independent code and architecture reviews precede a new PR. Keep that PR open for review.

Verified locally on 2026-12-15:

- All 361 repository tests passed (88 admin tests), including real SDK retry authorization, revocation during a delayed terminal replay, configuration removal with an existing login, rejected response windows, and client recovery after disconnect at UI chunk 6.
- TypeScript and the production build passed; Workflow compiled 52 steps and three workflows. The build used an isolated copy with a temporary Turbopack resolution root for the shared local dependency symlink; application configuration is unchanged.
- Authenticated smoke passed against managed Redis, AI Gateway and the real store API across three runs: inventory, product follow-up, support tickets, returns history and sales analytics. Anonymous and forged-cookie access were denied.
- Real Next.js login/logout and token rotation passed against an isolated Redis fixture. Chrome at 320 × 568 showed no horizontal overflow, including long identifiers, with measured chat controls at least 44 pixels tall.
- Configured-secret scans passed across 311 current source/configuration/test files and 348 production browser bundles. The public store API origin also stayed out of browser bundles.
- Independent code review returned `APPROVE` and architecture review returned `CLEAR` after fixes for retry authorization, slow replay revocation, Markdown images, missing configuration and reversed response windows.

The real store returned a historical return with `order: null`; this is accepted without losing the return/refund metadata and has a regression test. No store mutations were exercised by admin verification. There is no installed lint script; TypeScript, parser checks, tests and build provide static validation.

## Limits

This remains assignment-grade shared-password employee access, not individual staff accounts. Already dispatched work cannot be undone by logout, but subsequent reads/model steps and HTTP access require current authorization. Sandbox arithmetic, cross-tool joins/rates/rankings, bash execution and persistent memory remain Slices 6–7. Store read-only access does not imply changing inventory, tickets or refunds. New code does not rewrite existing repository history.
