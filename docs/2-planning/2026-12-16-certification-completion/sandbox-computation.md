# Sandbox computation and the employee experience

## Overview

**Proposed Slice 6 contract:** an employee asks an operational question, the existing read-only tools fetch actual records, and an admin-only `bash` tool computes over validated files in Vercel Sandbox. The conversation shows the command's real state and result, then a concise explanation with product names, reporting windows and coverage. The model may generate the program; it must not invent its input records or do the arithmetic in prose.

This note owns data preparation, calculation definitions, execution input/output and UI behavior. [Lifecycle and memory](sandbox-lifecycle-memory.md) owns workspace identity, serialization, command reconciliation, persistence and file permissions. [Verification](verification-and-submission.md) owns proof. Everything below is proposed unless explicitly labeled Source-verified.

## Visual model

```mermaid
sequenceDiagram
    participant E as Employee
    participant A as Existing durable admin agent
    participant D as Authenticated store tools
    participant W as Shared Sandbox workspace owner
    participant P as Read-only operation status route
    E->>A: Which top sellers are low on stock?
    A->>D: Fetch sales and stock with actual filters
    D->>W: Stage validated, minimized JSON artifacts
    D-->>A: Bounded preview, metadata and artifact handles
    A->>W: bash(command, artifactIds)
    W-->>P: Queued, then provider-confirmed running
    E->>P: Existing tool card polls status
    W-->>A: Bounded stdout/stderr, exit and coverage
    A-->>E: Named results, actual window and limits
```

## Current seam and missing boundary

**Source-verified:** [`lib/admin-tools.ts`](../../../lib/admin-tools.ts) wraps all seven admin tools with input/output schemas, reauthorizes each fetch attempt and retries transient reads through durable steps. [`lib/admin-agent.ts`](../../../lib/admin-agent.ts) currently caps model steps at eight and explicitly says commands, memory and derived metrics are unavailable. [`components/admin-tool-result.tsx`](../../../components/admin-tool-result.tsx) renders the seven read-tool results. There is no artifact producer, Sandbox execution helper, operation status route or command result component.

The first missing boundary is **a validated server fetch → a server-owned Sandbox artifact**. Merely adding a model-visible shell tool would leave the model free to substitute made-up data and would not satisfy reliable analysis.

## Store data contracts to preserve

Source authority: [`lib/api.ts`](../../../lib/api.ts) back-office helpers, [`lib/types.ts`](../../../lib/types.ts), and [`lib/admin-contract.ts`](../../../lib/admin-contract.ts). Use `cache: "no-store"` and keep the distinction between successful empty data with metadata and a failed read with `meta: null`.

| Source | Filters and metadata | Calculation consequence |
| --- | --- | --- |
| Returns | `from`, `to`, status, decision, `limit` 1–500; default 25; no cursor/page/product filter. Meta: count, from, to. Rows: return/order IDs, item product IDs and quantities, status/decision, timestamps, nullable refund and optional order summary. | A capped result cannot establish all store returns. Order summary does not supply a complete purchase cohort. Exclude free-text reason, callback, notes and unrelated customer details from calculation files. |
| Sales | `from`, `to`, optional one product ID; no exposed page/limit. Rows: product IDs/names, units sold, orders count, revenue and currency. Meta: actual range, count, days, currency, totals. | Preserve backend totals separately from row-derived totals. No sale-line identifiers or purchase dates are available for a cohort join. Confirm completeness from reference/response semantics; do not invent a pagination parameter. |
| Inventory | Product IDs, `lowStock`, `inStock`, page ≥1 and limit 1–200. Boolean `false` is a real filter. Meta: page, limit, total, totalPages, next/previous flags. | Preserve all filters across pages. Local helper documents low stock as **1–5 units**, in stock as ≥1; zero stock is a separate condition. Stock is current, with per-row updatedAt, not historical stock for the sales window. |
| Catalog | Existing search, current categories and product details. | Resolve ambiguous products and use real IDs and names. Never hard-code categories or join on display names. |

Date filters accept real `YYYY-MM-DD` or offset ISO timestamps; the helpers forward them unchanged. Resolve relative requests to explicit UTC bounds, use the same requested range for sales and returns and display the actual response ranges. **Unknown:** upstream boundary inclusivity, which return timestamp is filtered, and whether `count` is a total or returned-row count. C1/C2 must inspect the assigned API reference/runtime evidence; until settled, say “records selected by the store API for this range” and preserve the uncertainty. Do not split capped ranges into adjacent windows without proving their overlap/boundary semantics.

Prices, revenue, refunds and order totals are integer cents. Divide by 100 only for presentation. Never sum different currencies, silently assume USD for missing source currency, treat null refund as zero or infer a refund from a return status. Employee display preferences cannot override the currency of the source money.

## Artifacts: ownership and shape

Extend the current fetching steps, rather than adding a second store API client or a model-supplied JSON tool. Only the successful returns, sales and inventory read paths need artifacts initially; catalog names/IDs already present in source rows may be projected into them. Failed reads produce no artifact.

Artifact identity is generated in server code from the canonical conversation, run, tool-call ID and source kind. Carry these identifiers in server-created tool context; the current `{id, ownerHash}` authorization context alone does not identify the analysis. A caller-supplied path, arbitrary handle from another conversation or stale artifact from an earlier run is rejected before execution. Artifact handles contain no credentials.

Proposed envelope, validated before writing:

```text
schemaVersion, artifactId, sourceKind, conversationId, runId, toolCallId,
fetchedAt, requestedFilters, responseWindow, sourceMetadata,
coverage { fetchedCount, shownCount, complete | partial | unknown, reasons },
moneyUnit: "cents" where applicable, sourceCurrency where supplied,
rows: source-validated, calculation-only fields
```

- Files live in trusted-only run-owned staging chosen by the application. For execution the lifecycle owner exposes read-only copies of only the selected artifact IDs to a command-specific identity/directory. Generated code cannot read other staged runs, memory or prior scratch; it does not choose a transfer destination. See the lifecycle permission contract.
- Keep input values and row identities intact. Reject invalid source schemas instead of coercing strings into guessed numbers. Include only fields needed for the analysis; do not forward request URLs, bypass parameters, authorization objects, support messages or customer emails.
- Fetching and schema validation remain in server-side durable steps. File transfer uses the lifecycle owner. An API read can succeed while staging fails: return usable existing data/metadata with an explicit `artifactUnavailable` notice; the assistant must not claim calculation succeeded or invent a replacement artifact.
- Artifact transfer is deterministic/idempotent for that tool call. Record the content digest and source window; a retried staging action for a committed artifact must use the same bytes rather than refetching a different “now” under the same handle.
- Preserve ordinary read-only tools' existing detail, filters and failure shapes. An explicit optional analysis-preparation input selects artifact/preview mode and is never forwarded to the store API. Extend success schemas additively so pre-feature saved messages remain valid. In analysis mode, return at most three preview rows **within 1.5 KiB total serialized tool output**, including metadata, counts, coverage and handle; reduce the number of whole preview rows as needed. Full fetched calculation rows stay in the file. Show omitted-row counts, and distinguish fetched, displayed and source totals. Never duplicate a whole file in canonical history or silently reduce an ordinary read's detail.
- Do not change a user's store query limit just to satisfy a preview cap. For example, fetch the requested 500 returns, stage all validated rows within artifact limits and show a labelled preview. If the fetched artifact itself exceeds limits, return an honest “narrow the range/products” state.

Initial POC limits to test: ≤1 MiB per artifact, ≤4 MiB and 10 artifacts per run, ≤10,000 rows per prepared inventory set, ≤50 inventory pages. These are proposed application limits, not provider quotas. Reaching one yields an explicit partial or unavailable analysis and never a full-store claim. Files are for the current turn; do not reuse old files as current stock/sales.

## Inventory pagination and coverage

For an analysis, the server-side preparation path may traverse pages inside bounded, individually authorized/retryable fetching steps; do not spend one model iteration on every page. Keep the existing single-page `getInventoryStock` behavior available for ordinary requests. An optional analysis-preparation input can select traversal, but must not be forwarded as an undocumented store API parameter.

Continue only while the returned next-page flag is true. Detect repeated pages, contradictory pagination, duplicate IDs and resource limits. Deduplicate identical records by exact product ID; conflicting stock observations are not silently overwritten. Report a changed observation or mark the dataset inconsistent and require a fresh bounded fetch. Preserve row updatedAt values and explain that traversal is not an atomic store snapshot.

Returns reaching **any effective requested/default limit**, including the default 25, `meta.count > fetchedCount`, undocumented count semantics or inconsistent windows mean incomplete/unknown coverage unless authoritative source metadata proves completeness. A shorter result is not automatic proof of completeness when upstream count semantics are unknown. Sales exposes no next-page API: compare returned counts/totals with documented semantics, retain discrepancies and name the coverage limit. A source failure is unknown, not zero. Conflicting duplicated sales/return identities invalidate the affected aggregate rather than selecting a convenient version.

## Required calculations and definitions

### Highest product return rates

Default supported measure: **approved, completed returned item units selected by the returns endpoint for the reporting window ÷ units sold for the same product in the matching sales window**. Before ranking, require compatible actual response bounds and documented timestamp interpretation. If the returned windows differ, refetch a supported common window; if they still cannot match, show separate reported figures and decline the ratio. Compute the percentage in Sandbox. Label the answer “return units per unit sold in this reporting window,” with an explanation that returns can relate to earlier purchases. This is a period proxy, not a purchase-cohort return probability, and it can exceed 100%.

1. Use actual source filters `status=completed`, `decision=approved` unless the employee asks for a different definition. State the selection. Deduplicate return records by return ID before summing their item quantities; repeated lines within one return legitimately sum by product.
2. Join exact product IDs to sales rows. Preserve unknown product/name cases and currency metadata. Never substitute ordersCount for unitsSold in a unit-based ratio.
3. A zero denominator gives “not calculable”; a missing denominator gives “sales unavailable.” Keep both outside the numeric ranking. A product can have zero observed return units only with a known eligible product and adequate return coverage; otherwise call it “none observed in the fetched records.”
4. Rank by the unrounded ratio, break ties deterministically by product ID, and round only for display. Return numerator, denominator and percentage together.
5. If coverage is partial, qualify the ranking as “among the fetched records”; do not claim the store's global highest. A true purchase-cohort request must receive the data limitation and the supported proxy, rather than a fabricated cohort result.

### Low-stock top sellers

Default interpretation of “which of our top sellers are low on stock?”: **rank the returned sales products by unitsSold for the stated period, take top N, then intersect with current lowStock products**. Default N=5 when the request supplies none, and say so. “Top sellers among low-stock products” filters first and then ranks; ask if wording leaves a consequential ambiguity.

Join by product ID, preserve product names, unitsSold, stock, flags and updatedAt. Sort ties by product ID. Prepare inventory without a lowStock filter when evaluating the sales top N, so an absent match is not confused with a filtered-out high-stock item. If a caller supplied an inventory filter, retain that fact and report unmatched products as outside the fetched filter/unknown; do not infer their stock. Missing stock is unknown, not out of stock. Conflicting duplicate rows invalidate the affected result. Zero stock is separate from the API's lowStock flag. Revenue rankings must be explicitly requested and kept within currency. A saved reporting preference may influence display, not invent an exchange rate.

### Deterministic certification reports

For the two required reports, install small versioned application-owned calculation helpers in the Sandbox and test their formulas independently. The `bash` tool supports a report mode (report kind, approved artifact IDs and bounded options such as N) that constructs the actual bash invocation of those helpers against the trusted manifest. The UI shows the command that actually ran. The helper runs remotely; the model chooses the question, filters and options rather than supplying numerical rows or an alternate formula.

General generated bash remains available for exploratory computation, subject to the same isolation and limits. Its schema-valid stdout alone is **unverified exploratory output**. Only the application-selected helper result bound to the exact input digests, helper version and options earns the structured certification report state. Do not label an arbitrary generated JSON object as a verified store calculation merely because it includes valid-looking artifact IDs. Additional aggregates/joins can use generated code with stated assumptions; promote them to a verified report only with an independent checking contract.

### Independent fixture examples

Use simple fixture values with manually checked expected answers, separate from the generated program:

| Product | Sold units | Eligible return units | Stock | Expected result |
| --- | --- | --- | --- | --- |
| Mug A | 20 | 2 | 3 | 10%; top seller and low stock |
| Shirt B | 10 | 3 | 8 | 30%; higher return ratio, stock is not low |
| Hat C | 5 | 0 observed | 1 | 0% only if return coverage is complete; low stock |
| Pin D | 0 | 1 | 0 | Ratio not calculable; stock-out separate |

The fixture suite must also include a return for a product with no sales row, duplicate/conflicting records, a rejected return, a pending return, a ratio above 100%, a capped returns set and multiple inventory pages. Do not compare the generated output with another copy of the same implementation as the sole oracle.

## `bash` tool contract and result handling

Input has two explicit modes: a report selection with bounded options, or a bounded nonempty generated command/script; both specify approved artifact IDs and a short description. Cap scripts at 8 KiB in aggregate per turn, not 8 KiB times an unlimited number of calls. No arbitrary local file input, token, environment-map, sudo flag, host working directory or server shell option is accepted. Artifact IDs belong to this canonical run. The application sets the actual command, cwd, readable view, Linux identity, network policy and deadlines.

Use `@vercel/sandbox` only. Prefer detached command launch followed by incremental bounded log reads; the installed blocking convenience path accumulates full output internally. Invoke `bash` explicitly for shell syntax. `timeoutMs` is a VM-enforced command deadline; aborting a local wait is not proof of remote termination. See the lifecycle note for command reconciliation and pinned-session cleanup.

Proposed initial bounds: command 30 seconds; whole workspace operation 180 seconds; session 5 minutes; stdout/stderr at most 16 KiB each, 32 KiB combined. Bound collection **before the SDK NDJSON parser**: the public injected fetch wraps log response bodies with a streaming byte limit of 64 KiB raw provider bytes in aggregate per operation, across all reads/retries, plus the operation deadline. The installed parser can retain an unfinished record, so counting yielded stdout/stderr alone is insufficient. On the raw cap, abort collection, mark output-limit/truncation explicitly, and use pinned command cleanup/terminal reconciliation; never drain the unlimited body for diagnostics. Still enforce the decoded stdout/stderr caps. C1 must exercise a single oversized or unterminated provider record before choosing this adapter. If the supported response hook cannot enforce the bound, prove remote bounded file capture with bounded reads before continuing; no unbounded log-reader fallback. Use the remote deadline and stop/kill handling to prevent runaway output, not truncation after unlimited buffering. Structured result JSON is separately capped at 8 KiB/20 displayed rows. Use server-owned result paths. A command returning malformed output can show its escaped logs, but must not become a successful structured report.

The authenticated status/operation record includes state (`completed`, `failed`, `timed_out`, `outcome_unknown`), command ID when confirmed, exit code or null, duration, bounded stdout/stderr, truncation, source references and coverage. The canonical bash receipt is **≤3 KiB** and memory receipt ≤1 KiB. They include the exact bound operation reference and terminal outcome; bash additionally includes the model-visible report facts below. Larger logs/report rows remain behind authenticated reads. Separate process exit failure from launch/transport failure. Exit 0/schema match alone does not establish a verified report. The selected launch must also pass the lifecycle note's **single-send transport** proof; default SDK detached retries are insufficient.

For a verified report, the model receives the actual response windows, metric/selection definition, currency or its absence, coverage reasons, helper version/input digests, total result row count and **up to three complete leading result rows within the byte cap**. Return-rate rows include exact product ID, source name, returned units, sold units and computed ratio; stock rows include product ID/name, sold units, stock, flags and observation time. Include fewer whole rows if needed; say exactly how many are included and how many are in the card only. Prose names and numbers may refer only to facts actually returned to the model, and must point to the card for additional rows.

Add a small admin-only read tool, `getAnalysisResult`, to fetch up to three verified historical result rows by product ID or bounded page from the authenticated operation record. Scope it to conversation/assistant/tool-call identity, validate its compact output against the same 3 KiB cap and mark it as a historical report with its source window. It performs no new arithmetic or Sandbox launch. A follow-up about row 17 retrieves that row instead of guessing from a truncated receipt; a request for current stock/sales starts fresh store fetching. Register/validate/replay this tool with the other admin tools.

Use the installed agent option **`toolCallConcurrency: 1`** for admin tool execution. Persist per-turn reservations for input plus worst-case bounded output before every new effect; include in-flight reservations, not only emitted bytes. Serial scheduling plus reservations prevents parallel model-requested calls from each spending the same remaining budget. Workspace serialization still protects different conversations.

For turns using the new analysis/memory capabilities, cap the whole serialized assistant message at **24 KiB**, including inputs, outputs, framing and prose. Charge **every accepted tool result, including ordinary lookups, before its execution callback returns**, regardless of when the SDK emits it. The SDK collects a batch before emitting results even with serial execution; emitted-byte counters are not sufficient. Use the public **`tool.onInputAvailable` lifecycle phase on every admin tool**, not `onToolExecutionStart.messages`. Source inspection shows the installed SDK awaits the complete input-lifecycle callback phase for the accepted model response before it yields any calls to the tool executor; tool-start messages deliberately omit that response. Each input-available callback awaits a durable, idempotent per-turn input-accounting step, keyed by tool-call ID plus validated input digest, charging its eventual canonical input/framing and minimum result/notice space. An overflow records a turn-budget denial rather than dispatching or throwing before other callbacks finish. Consequently, before any execution callback begins, all valid accepted inputs in that batch have been charged. Every effect checks that shared denial state and its own charged input receipt before reserving output/dispatch. Invalid/unrecognized calls never execute and are represented by a bounded failure notice rather than retaining oversized raw inputs. C1 must prove the all-callbacks-before-execution ordering with a multi-call response, both call orderings, replay and invalid inputs. Do not use delayed telemetry or the filtered tool-start callback as the accounting authority. Before the first new effect, count all accepted earlier results plus outstanding reservations and announced inputs; if they do not leave a safe reservation, refuse the effect and request a fresh analysis turn. After analysis mode starts, an ordinary read can fetch safely but must check and charge serialized size **before its callback returns**: if full detail exceeds remaining budget, return a concise explicit “too large for this analysis; request a separate lookup” result, rather than silently truncating it or emitting it after a committed save. Lookup-only turns retain existing detail/limits. Settle reservations against actual bytes, retain space for final prose/receipts, and stop before further effects when full. Finalization builds the retained analysis message from **trusted reserved operation inputs/receipts or in-place placeholders**, not by keeping every raw streamed tool part. Retain each committed/pending operation exactly once under its assigned assistant/tool-call ID, include earlier ordinary results only while they fit the reserved canonical envelope, and omit unexecuted/oversized inputs, invalid calls, excess parts and oversized prose. Add one bounded incomplete-response notice explaining omitted work. Never replace a committed operation with a notice-only fallback. Reserve both bytes and part count before effects (within the existing 100-part cap); the compact trusted projection must fit the 24 KiB reply envelope and canonical history validation even if a later model batch already streamed enormous inputs. Mark the agent turn failed/incomplete while retaining truthful saved/completed operation cards. Canonical reload replaces the transient overflowed presentation with this projection. Admission reserves request/reply capacity under the 128 KiB history limit. Test two model-requested calls competing for the last capacity, both orderings of a large ordinary lookup and a save within one model response (before any result emission), maximum-size analysis then follow-up, and near-full history denied before effects.

Model step budget starts at 12 rather than the current eight, subject to fixture/live proof; deterministic preparation handles pagination. Reaching the cap yields an honest incomplete analysis. It never enables a fallback to model arithmetic or unrestricted commands on the server.

## UI and progress without replacing stream recovery

Keep the current AI Elements messages and `WorkflowChatTransport`. **Source-verified:** the installed Workflow tool wrapper consumes an async iterable to its last result; yielding intermediate tool outputs is not proof that the browser sees live progress. Do not design this feature around that assumption.

Use the existing input-available tool card as “Preparing calculation,” then poll a **new read-only admin operation-status route**, scoped by conversation ID, **assistant/turn ID** and tool-call ID. The server resolves that exact canonical turn/run and operation, including older turns; equal tool-call IDs in separate turns cannot alias. Clients cannot nominate arbitrary provider commands/workspaces. Return minimal states and bounded preview output. Polling never admits, resumes, kills or repeats work, preserving existing stream cursor semantics.

| UI state | Evidence and employee text |
| --- | --- |
| Queued/preparing | Input is valid but command launch has not been confirmed. Show description and escaped command. |
| Running | A provider command ID and running status are recorded. Show “Running calculation,” not a fabricated spinner claiming execution before dispatch. |
| Complete | Compact validated receipt identifies the operation/outcome and leading facts; authenticated detail reads supply bounded logs and remaining report rows. |
| Failure/timeout | Explain the failed stage and allow a fresh narrowed request. Do not present a failed report as completed. |
| Uncertain | Launch/completion response is missing and reconciliation cannot establish the outcome. Offer status check, not automatic command resubmission. |
| Reconnecting | Existing chat recovery restores the same message/tool call; polling resumes for that operation only. |

Poll while a visible pending card exists; stop polling on terminal state, logout, unmount and expired access. **Terminal cards have an explicit “View calculation” disclosure** that fetches bounded details from the same authenticated route, including on first render from canonical terminal history when no polling ever occurred. Paginate omitted rows and load capped command output; retain the compact receipt if a detail fetch fails and show a retryable disclosure error. This is a read, not execution or chat resubmission. Cancel detail requests on unmount/logout; never rely on having observed an earlier running state. Authenticate status reads using the same server identity checks as the admin routes. A not-yet-created operation can remain preparing; a record for a different owner is never returned. During a finalization failure, valid completed tool output remains eligible for the existing salvage/replay path.

### Canonical recovery when the final tool chunk is lost

Before executing an operation, persist the exact server-owned conversation/turn/run/tool-call association and validated bounded input. Store terminal compact receipts in the existing Redis-backed operation ledger independently of stream delivery; memory additionally has its protected file receipt. Access and lookup are scoped through the canonical turn, not a browser-supplied provider ID.

Before releasing a turn with any bound unresolved operation, persist an **in-place assistant placeholder** with its assigned assistant ID and validated tool-call/input parts. Never terminalize that turn by omitting the assistant slot. Extend `finalizeAdminTurn` and session reconciliation to replace the exact placeholder part by CAS using assistant ID plus tool-call ID, both before and after terminalization. Repeated repair is idempotent, never inserts a new message position, and preserves interrupted prose/turn failure status. The operation ledger is the recovery authority for bash/save receipts; a failed agent turn may retain a completed operation card without becoming a successful agent turn.

Freeze a turn's model-input history at its atomic reservation, retaining one bounded admission snapshot while no run is attached. Admission retries use that snapshot, not a fresh `messages.slice(historyCount)` after late repair. Once the run is attached, its Workflow input is the immutable captured history and the pending snapshot can be removed. This avoids storing a full copy for every historical turn. A late repair of the prior assistant therefore neither shifts positions nor changes an already admitted turn's model input; the next not-yet-reserved turn sees the repaired context normally. Add reconciliation for terminal historical placeholders even when there is no active turn.

Session reload performs this reconciliation before returning canonical history, including when the Workflow tail is missing but the bound operation has a verified result. If a write is still uncertain, preserve a compact pending/uncertain operation reference for status checks; do not synthesize a saved receipt. Thus a committed save/calculation survives reload even if no output-available chunk was emitted. Keep operation/input/receipt metadata at least as long as the owning conversation and any unresolved operation; do not evict it while an attached turn can recover it. The operation-status route stays strictly read-only. Session-load/terminal reconciliation may update canonical bookkeeping idempotently; it never dispatches a new provider command or replays a store action.

Use text/code blocks with escaping and horizontal containment, labelled controls, visible focus and polite status announcements. Limit log height on mobile. Do not leak internal request/config values in failure messages. The actual employee prompt and concise findings matter more than teaching the employee about SDK internals.

## File-level cutover

- Extend `lib/admin-contract.ts`, `lib/admin-tools.ts`, `lib/admin-agent.ts` and `lib/workflows/admin-chat-flow.ts`; keep existing schemas backward compatible for old read-tool messages where safe.
- Add focused `lib/admin-sandbox.ts`, `lib/admin-artifacts.ts` and `lib/admin-sandbox-contract.ts` modules if their responsibilities stay distinct; lifecycle coordination belongs in the first, data projections in the second. Do not create a generic tool/plugin framework.
- Add the operation-status route and `components/admin-command-result.tsx`; integrate through `components/admin-tool-result.tsx` and pass the canonical conversation context from `components/admin-agent-chat.tsx`.
- Extend `lib/admin-history.ts` and `lib/admin-completion.ts` for new validated tools; exercise the actual `safeValidateUIMessages` and salvage paths. Keep browser submissions limited to user text.
- Do not add `bash`, memory or back-office reads to `lib/tools.ts` or shopping contracts. Preserve the existing auth and store API clients.
- Remove the old “computation unavailable” instruction as part of the connected tool change. Update starting suggestions to include the two required analyses only after they work.

See [verification](verification-and-submission.md#slice-6-proof) for checkpoint-specific acceptance and replay tests.
