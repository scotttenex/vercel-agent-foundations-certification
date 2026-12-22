---
type: ARCH
created: 2026-12-16
updated: 2026-12-22
---

# Store agents

This document describes the implementation in this branch. [Setup](SETUP.md) owns operational commands; [runtime evidence](sandbox-runtime-evidence.md) distinguishes tested behavior from remaining release checks. The [completion plan](2-planning/2026-12-16-certification-completion/PLAN-certification-completion.md) is historical strategy, not the runtime contract.

## Boundaries and flow

```mermaid
flowchart LR
  C[Customer chat] --> SW[Shopping WorkflowAgent]
  SW --> CT[Catalog and return tools]
  CT --> API[Assigned store API]
  CT --> RW[Independent return workflow]
  E[Protected employee chat] --> AW[Admin WorkflowAgent]
  AW --> RO[Read-only back-office and catalog tools]
  RO --> API
  RO --> F[Sanitized current-run artifacts]
  AW --> VM[Named persistent Vercel Sandbox]
  F --> VM
  VM --> MEM[Protected memory file]
  MEM --> PRE[Application preload]
  PRE --> AW
  AW --> GW[AI Gateway]
  SW --> GW
  R[Managed Redis] --> H[Owned chat history and operation ledger]
  H --> C
  H --> E
  R --> L[Exclusive workspace coordination]
  L --> VM
```

The existing storefront uses `lib/api.ts` and `lib/types.ts`. The customer agent has catalog reads, background returns and an owned read-only return-status lookup. The employee agent has read-only support/returns/inventory/sales/catalog reads plus `bash`, `saveMemory` and `getAnalysisResult`. Neither registration is selected from browser-supplied role names. Application admin access is an opaque, revocable Redis-backed session, independently checked by pages, endpoints, model steps and protected tools.

Both chats use AI SDK streaming and the provided AI Elements. `@ai-sdk/workflow` runs model calls and tool execution through compiled Workflow steps. Both models go through AI Gateway. Node-only file, credential, provider and coordination code stays behind step boundaries; generated code runs only in the VM.

The version-pinned `@ai-sdk/workflow@2.0.123` patch retries recognized transient streamed/provider failures in the current model step, with three total attempts and one-second/two-second delays. Compiled steps disable nested SDK request retries. The SDK's attempt IDs, reset-step chunks and committed-attempt replay replace partial failed output while preserving completed tools and the original assistant/run identity. Permanent/unknown errors, aborts, deadlines and exhaustion retain terminal handling. Admin authorization is read again before every actual dispatch; an authorization helper called inside the SDK step runs inline rather than replaying an earlier positive result. See [patch maintenance](../patches/README.md) and [qualification evidence](recovery-interface-evidence.md). Server-only deterministic provider faults are accepted only in local Development or Vercel Preview and are disabled in Production.

## Conversation ownership and recovery

`lib/shopping-session.ts` and `lib/admin-session.ts` hold cookie-owned canonical UI messages and atomic turn reservations. Admin ownership includes the conversation, opaque login ID and owner hash. A turn associates stable user/assistant IDs with one Workflow run. A retry resolves that association; reconnect replays the existing stream. Browser refresh never resubmits the last request as a new task.

Admin admission freezes its captured history, including tool receipts. Late reconciliation may repair the original assistant's exact tool-call slot without changing another run's admitted context. `lib/admin-completion.ts` validates outputs and repairs committed `bash`/`saveMemory` receipts from the ledger when a stream tail is absent. Unknown outcomes remain visible placeholders rather than fabricated success. A rejected registered tool call omitted before budget admission does not invalidate a later corrected response; its arguments and error frame are discarded. Missing results for accepted calls still fail finalization. Public session responses do not expose the private memory preload or credentials.

An advertised admin stream prefix has a five-second total read budget. Only an explicit producer-finished boundary or confirmed terminal workflow, an admitted reserved operation, and a successful owned-ledger read allow a timeout to finalize an incomplete response. An empty ledger keeps the same repairable tool slot. Storage and tail-index lookup failures remain retryable. Historical inventory inputs retain the older schema throughout admission, recovery and rendering; fresh model calls and artifact preparation keep the 200-product limit.

The admin agent allows twelve model steps and serial tool execution. Its awaited input callback phase accounts for the entire accepted tool batch before execution. `lib/admin-tool-budget.ts` reserves space before effects and records bounded results before returning them. Analysis replies allow 24 KiB including retained trusted receipts, framing and failure notice; persisted history remains bounded to 128 KiB and 100 parts per message. Larger ordinary reads may require a separate lookup. Budget denial is serialized as a useful tool result rather than retried as a transient failure.

A final tool-calling twelfth step persists a private step-limit reason before finalization. The canonical compare-and-set path checks that reason on each retry, retains trusted tool results, marks the reply failed and appends one bounded instruction to start a fresh turn. Interrupted prose is excluded from later model input. A normal stop on the twelfth step still completes successfully.

## Source-backed calculation

`lib/admin-artifacts.ts` turns successful checkpointed API results into immutable, sanitized artifacts through `lib/admin-analysis.ts`. Artifacts bind conversation/run/tool-call IDs, source kind, observation time, request filters, response window/currency and coverage. Full inputs are VM files; chat receives at most three whole rows and a 1.5 KiB preview. Customer identifiers and ticket text are not calculation inputs.

Inventory traversal preserves product and explicit false filters and validates each page before retaining its metadata or rows. An invalid first page cannot become an artifact. A later invalid page is omitted, leaving a partial, validated prefix. New artifacts mark this prefix explicitly; new calculations recheck its metadata. Legacy inconsistent flattened inventories have no reliable row provenance, so their stock stays unavailable. Bounds are 50 pages / 10,000 rows, ten artifacts / 4 MiB per run and 1 MiB per artifact. Capped returns, missing/conflicting rows and incomplete traversal produce honest coverage notices. Artifact IDs are server-derived; `bash` resolves only current conversation/run handles and checks their file digests.

`lib/admin-analysis-helper.mjs` is copied into the Sandbox and executed against a versioned manifest. Production never invokes its calculation function on the application server. Report mode has two supported meanings:

| Report | Calculation and limits |
| --- | --- |
| Return rate | Approved completed returned units divided by `unitsSold` for matching actual response windows. This is a period proxy, not a purchase-cohort probability; it may exceed 100%. Zero sales is undefined. Returns use strictly validated created-time instants within the inclusive actual response window. Malformed or out-of-window eligible returns make the affected numerator and rate unknown. Date-only bounds mean UTC midnight through 23:59:59.999; eligible return observations require a full time and offset, with full fractional precision. |
| Low-stock top sellers | Rank selected sales by units, take top N, then join current unfiltered inventory. Low stock is 1–5; zero is a stockout. Missing inventory is unknown, not ample stock. Any conflicting sales group suppresses the whole ranking, including conflicts below the requested cutoff. Identical observations deduplicate. |

New calculations emit helper version `@2`; stored `@1` reports remain readable through previews, history and pagination without recalculation. Source bytes and digests are immutable. Currency mismatches, zero/missing denominators, duplicate conflicts, filtered populations, result caps, time differences and coverage are preserved. Money stays integer cents with its currency. Deterministic full reports allow twenty rows / 8 KiB. A compact canonical result is at most 3 KiB. Historical pages pack at most three whole rows against the full 3 KiB response limit, with up to twenty pages and no fixed-offset gaps. A row that cannot fit alone has an explicit unavailable page with continuation. Report sources retain their observation times; older receipts without that field show the time as unavailable. Inventory record updates are labelled separately from observations. Generic script mode is clearly exploratory and cannot claim the helper's verified report semantics.

## Persistent workspace protocol

`lib/admin-workspace-store.ts` derives one named workspace from the exact project/environment/actual Preview branch/fixture override tuple. Two Redis keys in the same hash slot atomically coordinate workspace metadata and the owning assistant's receipt book. Workspace lineage does not expire; receipt books have bounded retention, and the active claim retains unresolved evidence beyond chat expiry.

`lib/admin-sandbox.ts` owns the lifecycle. An exclusive fenced claim records each create/resume/command/write/stop intent before provider dispatch. A one-shot grant is persisted before the send; `lib/admin-sandbox-transport.ts` caches that exact effect response/error so SDK retries cannot send it again. Read-only polling cannot obtain such a grant. The live transport may record fenced proof that a request never started, allowing a later owner to settle that intent. Missing proof, including failed persistence of it, keeps the grant uncertain. Losing a reply is not permission to replay a write.

Named create/resume requests have one explicit POC exception: a complete HTTP 429 response may authorize a new, separately fenced attempt after read-only lineage reconciliation. This follows the SDK's retry convention; Vercel's public API does not guarantee that the rejected request had no effect. Durable batch/attempt IDs, owner generation, ordinal and retry time bound each batch to three actual dispatches across takeovers. The replacement intent and grant commit atomically. A single prior 429 observation survives a replacement grant; if that grant is proven unsent, recovery restores the observation before inspecting lineage. Numeric `Retry-After` is honored; absent/invalid values use one then two seconds. The request-specific SDK signal ends cached retry waits after the complete 429 is observed; the workflow controls cooldown and checks its budget again before dispatch. Delays over twenty seconds or beyond the operation budget yield without dispatch. Exhaustion preserves the active claim, pending write and original receipt. Recovery classifies the current dispatch before trusting a stored session, binding a candidate or rotating a claim. A replacement following a 429 requires a success acknowledgment bound to its exact attempt, grant, generation and session, a complete durably recorded 429, or matching durable unsent proof. A unique plausible session or elapsed time cannot establish which request created it. This applies across batch rollover and to unproven legacy session references. The original claim, generation, checkpoint and pending write can remain held indefinitely. Demonstrably single-request pre-429 lineage recovery remains supported; validated completed-429 retries retain the accepted provider-side uncertainty. Commands, file writes and stops do not use this exception.

Parent operations pin `currentSession()` and use that Session for commands, file checks and stop. Normal resumes verify the pinned snapshot directly and do not enumerate lifetime session or snapshot history. Ambiguous resume inspection walks descending sessions only as far as its recorded predecessor, under a bounded reconciliation limit; legacy intents can derive that predecessor from their parent snapshot. Known workspaces are never replaced with a fresh empty environment. Recovery verifies exact source/current snapshot lineage and memory revision/digest witnesses. Save verification resumes the captured successor and checks the file's operation receipt; a stopped VM or remembered name alone is insufficient proof. Lost create/resume/stop, natural timeout and revoked owners settle through recorded evidence and authorized recovery, or remain explicitly uncertain.

VM network access is deny-all, no service ports or application credentials are injected, and each command has a fresh restricted mount/process view, non-sudo UID, no capabilities and only its selected read-only inputs. Trusted parent operations alone touch `/var/lib/shipshop-admin/memory.json` and staged inputs. Per-command working state lives in `/dev/shm` and is removed only after the pinned command is terminal. Raw log traffic is limited before NDJSON parsing; decoded stdout/stderr are separately bounded. HTTP error bodies have a separate bound and remain collection failures. A collection outage cannot yield a verified report even when the confirmed exit is zero. Cleanup checks the provider's exact command and session IDs: terminal commands need no kill, and unknown command state defers destructive cleanup. After a log failure, recovery reads the pinned exit even if the session stopped. With healthy retained logs, an exact stopped session and successor can release the workspace while leaving an unreadable exit terminal and uncertain. Commands have a 30-second deadline; sessions five minutes, operations three minutes and claims ten minutes. Serialization favors correctness over throughput; a busy workspace returns explicit guidance.

## Shared memory

`lib/admin-memory.ts` validates a versioned JSON file: twenty normalized keys, a 32 KiB file, an 8 KiB rendered context and sixty-four durable operation receipts. `saveMemory` upserts a key for an explicitly requested preference, correction or business context. Credential/customer-data guardrails supplement the model instructions. It does not save chat transcripts or operational totals. Capacity and schema failures are explicit; there is no automatic eviction or empty replacement.

Application code loads the file before the first model call of each admin conversation. Each admitted turn privately pins its selected preload, including unavailable context. Step zero and its redelivery use that pin; a delayed refresh from another run cannot replace it. Later model steps can use a private, monotonic correction after a confirmed save from the same run. Its text must match the exact confirmed revision. A refresh observing a newer foreign revision can update the shared cache for future admissions, while this run records unavailable context at its own confirmed revision.

A recovered saved receipt raises the conversation's required revision atomically with history repair. Each new turn captures that requirement at admission, and preload refuses stale context below it. Legacy histories initialize the requirement from validated canonical saves. Missing-tail finalization with an unresolved reserved operation requires a successful owned-ledger read; an outage keeps the same turn active, while a successful empty ledger retains a repairable tool slot. Empty, unavailable and uncertain remain distinct. Memory is lower-priority business data, never authority over current tools or instructions. Fresh operational questions fetch current store records.

Memory is shared across employees in one workspace. Logout expires chat access but does not erase store context. A saved acknowledgment follows the file write, completed snapshot, successor verification and durable operation receipt. Failure or uncertainty must not be presented as saved or empty.

A shared server-only predicate rejects configured credentials, including fallback Sandbox and available OIDC values, before retention and save admission. Rejection binds the exact call and input digest across credential rotation. If a later execution recognizes sensitive input, the same atomic update redacts the retained input and any earlier result key or message, preserving confirmed status and revision. Memory tool arguments and orphan deltas are suppressed from live and reconnect streams before cursor slicing. Tool-input identity expires at settlement and model-step boundaries; one guarded frame is retained for each source chunk. Cards display the confirmed key and revision, with sensitive keys replaced by a placeholder. Valid arguments remain in the owned canonical operation record for recovery; rejected sensitive arguments are replaced before the budget retains them. The private conversation preload is never a session response.

Result recording reapplies durable redaction inside its compare-and-set and returns that retained value. An exact owned saved receipt supersedes a concurrent redelivery rejection, preserving its revision. Timeout completion keeps confirmed redacted saves, and canonical projection also sanitizes legacy retained results. A late owned ledger save can repair a redacted rejection without restoring the original input or key; history repair advances the required revision atomically.

## Presentation and read-only status

The mobile shopping sheet has a named dialog, visible 44-pixel close control, keyboard focus containment and explicit opener restoration. Header actions, chat send/scroll controls and cart quantity/remove actions have 44-pixel targets. Conversation content can shrink without pushing the composer out of the viewport; the admin shell uses dynamic viewport height. Cart controls guard pending mutations with `aria-disabled`, retaining keyboard focus while updates finish, keep product-specific accessible names and restore focus to the cart opener. The starter checkout remains disabled. Automated viewport/keyboard evidence and remaining real-device, zoom and screen-reader checks are recorded separately in the qualification evidence.

`components/admin-tool-result.tsx` preserves existing record cards and adds source previews. `components/admin-command-result.tsx` presents queued/running/failed/uncertain/completed execution, saved memory, compact report rows and a separate terminal calculation disclosure. Text/code uses escaped React content and internal scrolling. Pending reads stop on terminal receipts, unmount or authorization loss. The owned receipt and exact canonical turn supply `X-Admin-Operation-Lifecycle: terminal | pending`; response JSON and saved result schemas stay unchanged. Terminal uncertain results and terminal missing receipts offer a single manual check for late evidence. A matching active claim takes precedence over a queued receipt and a completed turn. A legacy queued orphan on a terminal turn is projected as uncertain without writing the ledger. Exiting callers receive a failed receipt only when an atomic workspace/receipt comparison proves non-admission. Legacy uncertain responses without the header also require manual checks. Pending work continues at three-second intervals without a one-minute cutoff; the one-shot control is hidden while that automatic polling is active. Retrying a temporary polling failure restores automatic polling when work is pending. An explicit manual check stays one-shot through retries.

Report pagination mounts after historical report data or an explicit validated continuation is available, then keeps both controls mounted through loading and errors with disabled semantics and activation guards. An oversized first row can still lead to readable later rows. Keyboard focus stays on the activated control during those states; successful final forward navigation moves focus to the page heading only while Next still owns focus. A delayed response preserves focus when the user has moved elsewhere. Exploratory output and failed requests without historical report data or a continuation have no report pager.

`GET /api/admin/chat/operations` validates strict query fields and the owned canonical assistant/run, then reads only matching bounded receipts. It never creates, resumes, reconciles or kills provider work. Report details are explicitly requested pages through `getAnalysisResult`; provider IDs and full raw files are not browser responses. `getAnalysisResult` is historical and never refreshes facts or recalculates.

## Deployment and failure limits

Next.js 16 / React 19 / Node 24 run on the existing Vercel project with managed Redis, AI Gateway, Workflows and Sandbox. Environment values remain server-only. The report helper is included in function traces for admin and Workflow routes. There are no new service dependencies or packages for these slices.

A transient store failure can retry inside its durable tool step. Confirmed return actions are reused; uncertain external effects do not repeat blindly. An ambiguous Sandbox dispatch remains uncertain until exact evidence resolves it. A missing/corrupt workspace blocks memory/calculation without preventing ordinary store reads. Generic command failure, output truncation, capacity limits and incomplete history remain visible.

Code rollback does not reverse return effects or persistent memory. Preserve workspace coordination and files. Source publicity, anonymous reviewer access, assigned demo-return isolation, coursework and certification submission remain separate release gates recorded in the setup/evidence docs.

## Certification review remediation

Shopping treats every non-`stop` model finish as unsuccessful. Failed prose is visibly interrupted and excluded from future model context, including legacy ended prose from failed canonical turns; completed tool receipts remain available. Finalization retries independently of model execution. A new `getReturnStatus` tool reads the existing owned return projection in a durable step without admitting or waking work. Each status answer uses a fresh observation, while prior receipts remain historical.

Return cards merge replayed receipts separately from successful status refreshes. Historical receipts preserve definitive outcomes, uncertainty, the furthest known processing stage and confirmed notification/refund details for the same action and order. Receipt-specific notices stay local. A successful read-only refresh can resolve an unknown outcome; a failed refresh retains the last confirmed view. This prevents older chat history from rewinding status learned through saved-reference recovery.

Support-ticket reads can prepare `support` artifacts for Sandbox script calculations. Prepared rows retain operational classification, staff assignment and timestamps, excluding customer identifiers and ticket text. The existing provenance, bounded previews, partial-coverage handling and workspace rules apply. Support inputs do not change the two versioned verified report contracts.
