# Slice 1: durable shopping conversation

The header shopping chat now streams responses, searches the real catalog, and answers follow-ups while the panel stays mounted. This extends the starter; the storefront and employee chat remain separate.

## Implementation

- `useChat` and `DefaultChatTransport` send UI message history to `POST /api/chat`. Existing AI Elements render messages and catalog progress/results. A synchronous submission guard and disabled busy controls prevent duplicate UI submissions. Errors offer a new conversation without automatically reposting a task.
- The route bounds the body to 128 KiB and history to 40 messages, validates SDK message/tool shapes, rejects system roles, unknown tools, non-text user parts and cross-origin browser requests, then calls `start(chatFlow, ...)`. It returns an SSE UI stream and a server-generated `x-workflow-run-id`. Development origin checks normalize loopback hostnames while requiring the same protocol and port; production origin checks remain exact.
- `WorkflowAgent` uses `openai/gpt-5.4-mini` through AI Gateway, with a five-step limit. Model calls are durable SDK steps; the SDK retries retryable model errors twice by default. Model step retries are not stacked on top of those retries. The response transform hides reasoning and sanitizes errors.
- `searchProducts` calls the existing store API helper from a `use step` function. Search text is optional; the default limit is ten, maximum twenty. Output contains product IDs, names, integer-cent prices, currencies and local product URLs. The response is described as a limited first-page selection because the starter helper discards pagination metadata.
- Network failures, including interrupted successful response bodies, HTTP 408/429 and 5xx responses retry within the Workflow step budget. Empty results, malformed JSON and permanent failures do not retry. Exhausted transient failures return an honest unavailable result. Raw upstream errors are never returned to the model; shared API logging omits upstream exception bodies/messages. Agent catalog reads opt out of the Next.js fetch cache so retries fetch again and failed cache writes cannot log credentialed URLs. Storefront callers keep their existing cache policy.
- Incremental text and tool chunks stream immediately, but the final SSE completion waits for the durable run outcome. Rejected runs and returned SDK model errors produce one sanitized client error. A failed run also unblocks an open reader. Disconnecting cancels that connection's reader while leaving the workflow running and observing its eventual rejection.
- Incomplete tool calls are ignored when converting history for a later turn. Failed dynamic calls for the known catalog tool are omitted from history; unknown tools remain blocked. Neither case requires a shopper to abandon an otherwise usable conversation. Incomplete lookups show progress only in the active turn; abandoned calls display an interrupted message, including after a successful follow-up.

## Run and verify

Use the [setup instructions](../SETUP.md), including the existing linked Vercel project and pulled environment. No new dependency or API key is required. Local OIDC authentication must be current.

```bash
pnpm test
pnpm typecheck
pnpm build
```

With the normal dev server running:

```bash
pnpm smoke:shopping
```

This script uses real Gateway model calls and store reads. It verifies invalid HTTP requests are rejected, one POST starts each turn, actual tool results appear in SDK message history, and a follow-up identifies the second product and its exact price. Set `SHOPPING_SMOKE_URL` to test an accessible Preview deployment.

Stop the normal dev server before testing isolated empty/permanent upstream failures:

```bash
pnpm smoke:catalog-errors
```

That script starts its own Next.js dev server on port 3100 and a loopback store fixture. Its process-level environment overrides do not modify `.env.local` or the assigned Vercel values. It checks empty results, one-attempt HTTP 403 failure, recovery after a response drops following HTTP 200 headers, omission of a private fixture marker from chat/logs, and an unrelated request redirected to shopping. Stop this fixture before restarting normal development or building.

To demonstrate actual durable retries, start development with a server-only flag:

```bash
WORKFLOW_TEST_FAIL_ONCE=1 pnpm dev --hostname 127.0.0.1 --port 3000
# In another terminal:
pnpm smoke:shopping
WORKFLOW_LOCAL_DATA_DIR=.next/workflow-data pnpm exec workflow inspect steps --runId <returned-run-id> --json
```

The catalog step intentionally fails its first attempt and succeeds on attempt 2. Both model steps should show attempt 1. The flag has an explicit development-only gate, is never read from a request/prompt, and has no effect in a production build. Restart without it after the demonstration. No public debug or run lookup endpoint is added.

## Recorded evidence — 2026-12-13

- Node contract tests cover schema bounds, restricted capabilities, retry classification, product money/URLs, malformed dynamic calls, and follow-ups after incomplete tools.
- Live catalog + follow-up passed normally and with an injected failure. The second product was Matte Black Insulated Tumbler at $32.00, matching its returned 3200-cent price.
- Retry run `wrun_01M9RTAQ6HT3EMQB3XJKFFX1T4`: catalog completed at attempt 2; both `doStreamStep` records completed at attempt 1. Completed model work was reused.
- Empty, permanent-error and unrelated-request fixture checks passed. The permanent failure made one upstream read and leaked no fixture credentials/details to chat or logs.
- Production build and TypeScript checks passed. Local production-server HTTP checks passed for storefront/product pages, cart add/update/remove, admin login/logout and the access gate. Final PR evidence records deployment and any later verification.
- Interactive browser access was unavailable in the agent session. Visual mobile layout and keyboard interaction still need a human/browser smoke check; they are not reported as verified by HTTP tests.

### Review fixes — 2026-12-13

- All 24 Node tests pass, including offline checks against the installed SDK and actual chat route for rejected model calls, exhausted model retries, explicit streamed errors, failure after a catalog lookup, terminal outcome gating, disconnects, and a failed run whose stream never closes. Error text is sanitized and emitted once.
- Loopback origin checks pass through the installed Next.js request normalization. Production checks still reject foreign origins, mismatched protocols/ports, malformed origins and development-only hostname equivalence.
- Real local Workflow fixture checks pass for empty results, one-read HTTP 403, and a dropped HTTP 200 body that recovers on exactly its second upstream read. No fixture credentials or private upstream details appear in chat or server logs. Offline checks also cover retry exhaustion, aborts/timeouts, malformed JSON and the storefront's unchanged cache defaults.
- Interrupted lookup presentation remains correct after a successful SDK follow-up. The final live catalog smoke passed with run IDs `wrun_01M9RXMZEQXRGNVF6MZZZ2QT14` and `wrun_01M9RXN1H1B3P0N12FQRW64XNB`; the second item's name and $32.00 price matched the returned catalog data.
- Fresh TypeScript, production build, script syntax and whitespace checks pass. The visual/keyboard browser validation gap above remains.

## Limits and next slices

This slice has text replies and inline lookup summaries, not the assignment's final product cards. Category discovery, full browsing/pagination, product details, returns, persistent conversations, refresh/reconnect recovery, and employee capabilities follow in later slices. The admin chat and recovery endpoint remain starter stubs. This is not the complete certification submission.

Conversation IDs originate in the client SDK; run IDs originate on the server. Each accepted POST starts a new run. There is no server-side deduplication of repeated HTTP requests or ownership-checked resume endpoint yet. Slice 3 must add persistence and ownership validation before exposing recovery. Browser-only history is not durable conversation recovery.

Implementation PR is stacked on the existing planning PR; merging into production remains a separate review action.
