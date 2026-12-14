# Slice 3: shopping refresh and reconnect recovery

## Outcome and scope

Shoppers can refresh during a reply, reconnect after a dropped stream, and reopen completed history without starting the same task again. The existing AI SDK conversation, AI Elements, catalog cards and durable tools remain in use. PR #3 was merged into `main` before this branch. Returns and employee capabilities remain later slices.

The selected storage is managed Upstash Redis through Vercel Marketplace. The `ship-shop-chat` resource is connected to Development, Preview and Production. It uses the usage-based plan with automatic upgrades disabled. No dependency was added; a small server-only REST adapter executes single-key Lua operations.

## Implementation plan and decisions

1. Store canonical UI history and turn/run associations in Redis. Create conversation IDs on the server and authorize every read, submission and replay with an HttpOnly ownership cookie. Keep credentials and ownership hashes out of public responses.
2. Atomically reserve each new message with its stable ID, content fingerprint and expected conversation revision. Reject changed content, competing turns and message-ID collisions before starting a workflow.
3. Admit one Workflow run per accepted turn using the supported atomic admission hook. A deterministic token includes the conversation namespace and message ID. Duplicate starts return the admitted run, including after an ambiguous response. Retain admission identity for two days, longer than the conversation's 24-hour lifetime.
4. Save the assistant response in a durable completion step, independently of browser connections. Reconcile reservations and terminal runs during session recovery. Persist the run ID during both attachment and completion so either can recover an interrupted attachment.
5. Hydrate the client from server history, then replay an active assistant with its original message ID. Keep an unacknowledged submission's original ID in session storage; explicit Retry reads server history before deciding whether that ID still needs submission. Add visible restore, reconnect, failure, expiry and New chat states.
6. Verify atomicity against real Redis, recovery against the real Workflow/Gateway runtime, request ownership and failure cases offline, then check the existing storefront, TypeScript and production build.

### Ownership and concurrency

The cookie contains the conversation UUID and a random 256-bit secret. Redis stores only the secret's SHA-256 hash. Cookies are HttpOnly, SameSite=Lax, Secure in production, and expire after 24 hours. All routes reject foreign browser origins and use `Cache-Control: no-store`. Run IDs alone grant no access: replay must belong to the cookie-owned conversation.

Redis reservation and completion operations are atomic. Completed duplicate submissions retain their original assistant and run IDs. A new message must match the current revision and cannot overlap an active turn. Reads also use EVAL to avoid relying on a potentially lagging read replica. Message payloads remain opaque JSON strings inside the record, preserving nested empty arrays across Lua implementations.

Cookie creation and explicit reset hold an origin Web Lock until the response body is consumed. A cancelled queued initialization cannot replace another tab's cookie. Browsers without Web Locks show actionable guidance and disable sending. Canonical completion clears stale transport error notices; failed and active turns retain their respective states.

Session recovery and automatic stream reconnect wake a pending owner older than one minute through its original admission hook. An open initial or resumed stream checks pending status every five seconds and retries a wake at most once per minute; pending-wake checks stop when the run starts or terminates. A separate one-second terminal-status monitor stops on completion, reader cancellation, request abort, or wire overflow; it avoids the SDK's uncancellable return-value polling. HEAD requests do not open streams. An already-aborted request completes protected admission without opening a response reader or watchdog. Redis atomically claims one wake per run per minute across duplicate requests and concurrent readers. Resuming the resolved hook targets the attached owner and cannot admit another run. Every attached run ID is immutable, including legacy records. A missing attached run requires New chat. Only the matching active starting reservation can admit an unattached candidate, which remains retryable until the SDK creates it or releases its hook. Failed unadmitted turns cannot restart.

Before reserving a new turn, validate the prospective canonical model history. Unfinished streaming text/reasoning and failed or incomplete static or dynamic tool calls are omitted from future model context; successful results still require an allowed tool and valid schema. Malformed history cannot reserve a new active slot. A legacy invalid reservation can be failed atomically only when it has no attached run and no admission hook owner.

`after()` keeps reservation, workflow admission and attachment alive when the POST connection is cancelled. This is request-lifetime protection, not a substitute for durable admission: a process crash before admission is repaired by the next authenticated recovery request using the same token. `vercel.json` enables cancellation of abandoned response readers; cancelling a reader does not cancel its Workflow run.

### Streaming and completion

The resume endpoint uses GET, matching the installed WorkflowChatTransport. Cursor positions count transformed UI chunks, including sanitized terminal errors; they are not raw Workflow stream offsets. Each replay starts its raw stream at zero, applies the same transform and stable assistant ID, then skips the requested number of UI chunks. A fresh browser reconstructs the active assistant from zero rather than appending a second copy of partial text or cards.

Terminal replay drains the persisted stream tail, even if a failed workflow left its writable open. Snapshot reads are bounded and reject missing persisted chunks. Successful finalization propagates reconstruction failures to the durable step for retry instead of saving partial history as completed. SDK stream errors use `terminateOnError`; error callbacks do not throw into an unobserved background consumer. Failed turns retain their available partial response and a per-assistant interruption marker, including after later successful turns and reloads. Public history exposes only the interrupted assistant IDs, keeping internal turn records private.

Durable reconstruction uses the same SDK framing normalization as the browser, after cursor positions have been counted. Duplicate end chunks therefore do not poison saved history. EOF before an advertised tail is an error. Live and terminal wire streams preserve the same first 100,000 raw chunks before emitting a sanitized overflow error and finish. The raw prefix closes normally so SDK retry commits drain their complete UI batch before the overflow error. Exactly 100,000 chunks are allowed; an extra chunk or larger persisted tail proves overflow. Durable snapshots reject oversized tails immediately. Deterministic overflow or irreparable UI framing saves a bounded failed response and releases the active slot; transient read/storage errors remain retryable. A failed save is not reclassified as a model failure and reconstructed a second time.

Definitive submission HTTP 400/413 responses retire the rejected message ID, reload canonical history, and persist an invalid/full notice in the existing session-storage entry. Refresh never resubmits that rejected message. Transport, replay, and history errors remain recoverable; a successful New chat clears the old marker.

The client lives above the mobile Sheet, preserving in-flight work across panel closure and breakpoint changes. Reset cancels the old client reader and prevents its later asynchronous result from replacing the new conversation. The old workflow can still finish its original history.

### Bounds and limitations

- One anonymous conversation per browser cookie, with a fixed 24-hour TTL. New chat replaces the cookie; old records expire naturally. This slice does not provide accounts, a conversation picker or cross-device history.
- At most 40 canonical messages, 4,000 characters per submitted message, a 128 KiB request/history budget, 100 parts per message, and a 1 MiB record ceiling. An assistant larger than 256 KiB becomes a bounded failed response that clears the active reservation rather than wedging the chat.
- Pending submission tracking requires browser session storage. If it is blocked, sending is disabled with a useful explanation. Restoring acknowledged server history remains possible.
- Session initialization/reset also requires Web Locks in a secure context, such as HTTPS or localhost, to coordinate the shared cookie across tabs.
- Redis outages return sanitized errors and never trigger an in-memory fallback. Workflow or history expiry requires a new chat. New messages use current catalog reads; old cards are historical results.
- Local workflows depend on `.next/workflow-data/`; removing that directory removes those local runs. Production Workflow storage is separate from Redis conversation history.
- Workflow durability and admission protect this read-only shopping slice. Return-service side-effect idempotency must be established separately in Slice 4.

## Run and verify

Follow [setup](../SETUP.md), pull the connected Redis environment, then run:

```bash
pnpm test
pnpm typecheck
pnpm smoke:redis
# With the normal development server running:
pnpm smoke:shopping
pnpm smoke:catalog
pnpm smoke:recovery
# Stop that server before this isolated fixture or a production build:
pnpm smoke:catalog-errors
pnpm build
git diff --check
```

Live smokes make real Gateway calls and store reads. `SHOPPING_SMOKE_URL` selects an accessible deployment. The Redis smoke uses random fixture namespaces with expiring keys and logs assertions only, never credentials or ownership cookies.

## Recorded evidence — 2026-12-14

- All 154 offline tests passed. They cover installed SDK client behavior, cookie/run ownership, malformed input, origin checks, revision conflicts, ambiguous admission/attachment, stale pending recovery on session reads and automatic stream reconnects, unattached candidate materialization and missing attached-run rejection, failed and interrupted static/dynamic tool history, terminal races, failed unclosed streams, deterministic UI cursors, normalized duplicate framing, premature EOF, bounded stream failure, explicit reset after expiry, Web Lock races/cancellation, terminal notices and mobile component ownership. New regressions cover open-stream pending wakes/cancellation, shared wake throttling, aborted admission and HEAD handling, metadata-loss races, terminal legacy admission, first-wake timing, terminal submission rejection across reloads, per-message interruption context, and every UI cursor through an overflowing SDK retry commit.
- TypeScript and diff checks passed. No lint command is configured in the starter.
- Managed Redis checks passed eight simultaneous identical reservations, four simultaneous completions, one winning competing tab, stale/conflicting requests, foreign ownership denial, assistant-ID collision rejection, nested empty arrays, fixed expiry, finalizer run-ID attachment, oversized-output cleanup and the 100-part history limit. Follow-up checks verified guarded unadmitted cleanup, immutable attachment rejection, terminal-run protection and eight concurrent pending-wake claims with one winner.
- Live shopping and catalog checks passed, including a follow-up, current categories, two distinct catalog pages and product details/stock.
- Live recovery passed both mid-tool and mid-text disconnects, repeated authenticated replay, duplicate/stale submission handling and reload from canonical history.
- Native Chrome verified a refresh during a live product response and two recovered mug cards. An iPhone SE viewport (375 × 667) verified a follow-up using the saved second product, its $28.00 price, and another refresh preserving both turns without duplicate cards or an error notice.
- The production build, isolated empty/permanent/transient/stock-failure fixtures and configured-credential scans of changed files and browser bundles passed after the review fixes.

Deployment evidence and independent review outcomes are recorded in PR #4. Runtime checks on its protected Preview still require authenticated access; local live checks use the connected Gateway, Workflow and managed Redis. This slice is not the complete certification submission.
