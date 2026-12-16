# Store Agents: ordered vertical slices

Implementation plan for the Vercel Agent Foundations certification. The [assignment checklist](../ASSIGNMENT.md) records the requirements. Estimates below are rough hands-on engineering estimates for one developer, exclude credentials/provisioning delays, and are not commitments. Re-inspect shared files before implementation because other work is concurrent.

For the remaining Slices 6–8, start with the [comprehensive continuation plan](../2-planning/2026-12-16-certification-completion/PLAN-certification-completion.md). It records the PR #6 baseline, discovery gates, Sandbox calculation and memory contracts, and final submission proof. The original setup and first-slice sections below are historical planning context.

## Desired result and boundaries

Complete the two existing assistants against `docs/ASSIGNMENT.md:31–77`: real store facts, AI SDK/AI Elements conversations through AI Gateway, durable model and tool execution for both agents, recoverable shopping streams, asynchronous retry-safe returns, protected read-only administration, isolated computation and persistent file memory. Preserve storefront/cart/product pages. Add no dependencies without an explicit request. Do not expose credentials or password values in source, model context, tool output, logs, or documentation.

Completion means each slice's checks pass, deployed demos reproduce the assignment, and public source/setup instructions support review. A plausible model answer alone is not evidence of a tool call, durable execution, remote side effect, calculation, or memory persistence.

## Start here: first implementation PR

**Target:** A shopper sends a message, receives a streamed response backed by a real catalog lookup, and asks a follow-up. Model calls and tools use durable execution from the first working interaction.

The local baseline is already verified: the owned repository is linked to its Vercel project; store data, Gateway authentication, Sandbox execution, the build, and the local Workflow queue work. The Workflow compiler and package-manager configuration are still local setup changes, separate from this documentation PR. Include those changes in the first implementation PR.

Build Slice 1 in these small pieces:

| Piece | Concrete work | Proof it works |
| --- | --- | --- |
| Connect the streaming path | Connect the existing shopping chat, `/api/chat`, and `chat-flow.ts` using the installed AI SDK/Workflow APIs and Gateway. Validate the request and establish stable conversation, run, and message identities. | A greeting streams into the existing chat. A follow-up includes earlier messages. One submission starts one run. |
| Add a durable catalog lookup | Expose validated catalog search through the existing store helpers and a durable step. Discover categories from the API when filtering needs them. Keep the shopping tool registry scoped to customer capabilities. | “Show me products” retrieves actual catalog records. A follow-up refers to a real product from the earlier result. |
| Verify progress and recovery from failure | Show pending work and useful errors. Inject one transient model/read failure using the supported workflow boundaries. | Workflow evidence shows a retry and eventual response; completed steps are not repeated. Missing data and permanent failures produce honest responses. |

**Completion gate:** Run the build/typecheck and demonstrate the three checks above. Product cards/details follow in Slice 2; refresh/reconnect recovery follows in Slice 3, before return side effects in Slice 4.

## Inspected baseline

- Assignment: `docs/ASSIGNMENT.md:12–25`, `31–77`, `105–120` defines existing storefront boundaries and all assessed behavior.
- Chat shells have empty submit handlers and message areas: `components/agent-chat.tsx:29–52`, `components/admin-agent-chat.tsx:30–65`; existing AI Elements imports should be reused.
- Routes are 501 stubs: `app/api/chat/route.ts:12–16`, `app/api/chat/[id]/stream/route.ts:9–13`, `app/api/admin/chat/route.ts:12–16`. `lib/agent.ts:1–12`, `lib/tools.ts:1–11`, and each `lib/workflows/*-flow.ts:1` are placeholders.
- Reuse catalog helpers at `lib/api.ts:231–270`, stock at `290–294`, return services at `371–399`, and metadata-preserving admin helpers at `410–534`. Notification helper at `385–390` is a logging simulation, not evidence of external delivery. Mutation helper signatures expose no idempotency key.
- API types provide pagination at `lib/types.ts:84–91`, operational records/metadata at `140–221`, return/refund records at `223–251`. Product type at `28–40` has no explicit option/variant field; do not invent sizes from names.
- Reuse product links/cards (`components/product-card.tsx:11–35`) and integer-cent formatting (`lib/format.ts:1–5`). Public catalog helper currently drops pagination metadata (`lib/api.ts:239–254`); do not label a page as the complete catalog.
- Admin proxy matcher covers `/admin/:path*` (`proxy.ts:23–24`), so explicit API authorization remains necessary. Audit `lib/admin-auth.ts` and `lib/admin-actions.ts` during execution without printing secret values; assignment specifically requires a starter-auth audit (`docs/ASSIGNMENT.md:120`).
- Existing scripts are dev/build/start only (`package.json:8–12`); no test/lint script was found. Installed package declarations expose WorkflowAgent (`node_modules/@ai-sdk/workflow/dist/index.d.ts:1280`) and WorkflowChatTransport (`dist/workflow-chat-transport-Bw-K44A5.d.ts:102`). Sandbox declarations expose snapshots that stop their source session (`node_modules/@vercel/sandbox/dist/session.d.ts:443–453`). These names establish investigation leads, not verified end-to-end API recipes.

## Slice 0 — working baseline

**Outcome:** Existing products, cart, product pages and admin login run locally with the assigned Vercel project/environment.
**Scope:** Existing setup/config/deployment. Local checkout, Vercel link, API/Gateway/Sandbox access, production build and Workflow queue health have been verified. Setup configuration changes remain local for the first implementation PR; complete cart and signed-in login/logout smoke checks before feature work lands.
**Prerequisites:** Authorized environment access.
**Acceptance/demo:** Record baseline build/typecheck results and storefront/cart/login smoke checks without recording secret values. Confirm installed dependency versions and required platform permissions. Distinguish pre-existing failures from feature regressions.
**Estimate:** 0.5–2 hours, environment-dependent.

## Slice 1 — smallest durable shopping stream

**Outcome:** Header chat streams a useful shopping response and understands a follow-up, with model execution durable from the first working slice.
**Scope:** `components/agent-chat.tsx`, `lib/agent.ts`, `lib/workflows/chat-flow.ts`, `app/api/chat/route.ts`; workflow configuration in `next.config.mjs` only as documented. Add only the smallest server tool needed to prove a durable catalog read using existing helpers.
**Prerequisites:** Slice 0. Time-box a documentation/type spike (estimate: 1–2 hours) against installed AI SDK, WorkflowAgent, WorkflowChatTransport, workflow integration and Gateway declarations/docs. Verify compatible streaming/model/tool boundaries, workflow serialization, retry rules and run identity. If insufficient, consult official version-matched docs before implementation; do not copy obsolete starter comment APIs blindly.
**Acceptance/demo:** One user submission produces one durable run, streamed AI Elements text and a real catalog read; a follow-up retains context. Verify both model call and tool execute inside supported durable boundaries. Inject one transient read/model failure and show recovery in workflow evidence. Invalid body and upstream failure produce useful sanitized errors. Establish server-owned conversation/run IDs and authorization/ownership checks for subsequent recovery. Tool allowlist contains no admin capabilities; unrelated requests receive a brief redirect.
**Estimate:** 4–7 hours including spike. This is the first recommended implementation slice.

## Slice 2 — browse products and inspect details in chat

Implementation and verification: [Slice 2 notes](slice-2-catalog-and-product-details.md).

**Outcome:** Customers discover categories, browse/narrow the catalog and inspect a referenced product through cards and rich detail content.
**Scope:** `lib/tools.ts`, `lib/agent.ts`, `lib/workflows/chat-flow.ts`, `components/agent-chat.tsx`; reuse `components/product-card.tsx`, `lib/format.ts`, API/types. Add focused conversation result components only where needed.
**Prerequisites:** Slice 1's durable tool path.
**Acceptance/demo:** `getAllCategories` uses API categories; `searchProducts` accepts optional text/category and no-filter browsing, validates bounds and can continue browsing beyond one page. Preserve/expose catalog metadata if needed without changing existing storefront helper behavior. `getProductDetails` returns description, currency-formatted price, images and current stock; inspect actual API contract for available options and explicitly report absent option data. “Tell me more about the second one” resolves an actual earlier product ID. Cards link to existing pages. Loading, empty, missing-product and failure states render in the conversation. Tool results cannot leak API configuration or raw errors.
**Estimate:** 4–6 hours.

## Slice 3 — refresh/reconnect the same shopping run

Implementation and verification: [Slice 3 notes](slice-3-shopping-recovery.md).

**Outcome:** A customer refreshes during a response and resumes the same conversation without duplicate work or repeated content.
**Scope:** `app/api/chat/[id]/stream/route.ts`, shopping POST route/workflow/client; minimal run/message/cursor persistence adapter if supported infrastructure requires one. Determine transport HTTP semantics from installed types rather than preserving the stub's POST by assumption.
**Prerequisites:** Slice 1; run identity and message identifiers agreed before adding return actions.
**Acceptance/demo:** Persist conversation messages, active run association, stable message/tool IDs and stream position using supported durable storage/transport. Disconnect mid-text and mid-tool, refresh, then reconnect: same run ID, one original submission, no repeated tool execution or duplicated message fragments/cards. Replay after completion yields one consistent final history. Repeat reconnect and two-tab tests; stale/unknown/foreign IDs cannot expose another conversation. Recovery does not send the last user message as a new task. Browser-only run state is insufficient if server reconstruction cannot validate it.
**Estimate:** 4–7 hours.

## Slice 4 — background returns with truthful progress and safe retries

Implementation and verification: [Slice 4 notes](slice-4-background-returns.md).

**Outcome:** A return request starts promptly, continues after disconnection and reports actual processing state.
**Scope:** `lib/workflows/return-flow.ts`, shopping tool/workflow/UI, return API adapters in `lib/api.ts` only where required; focused retry/recovery tests.
**Prerequisites:** Slices 1 and 3. Bounded design spike (estimate: 1–2 hours) resolves two contracts: (a) “acknowledge filing ... as soon as workflow starts” (`docs/ASSIGNMENT.md:51`) versus actual `createReturn` completion; (b) notification/refund/file service idempotency and reconciliation after remote success but before workflow checkpoint. Inspect assigned service docs/contracts; do not assert exactly-once effects based on durable steps alone.
**Acceptance/demo:** Validate order ID/reason; return durable task identity immediately after confirmed workflow start. Wording distinguishes “started for processing” from “return record filed” and “refund pre-authorized”; never claims a refund was issued. Separate durable steps look up order, notify, pre-authorize refund and file return. Save outputs/identities; use verified remote idempotency or reconciliation for every side effect, including lost-response ambiguity. Completed steps are skipped on retry. If upstream cannot provide a safe retry contract, document the blocker and surface an honest unknown/reconciliation state rather than blindly repeating effects. Demonstrate failure after each completed step and after simulated remote acceptance; assert notification, authorization and return-record counts remain one. Invalid/missing order performs no effects; permanent failure remains visible. Confirm whether supplied notification simulation satisfies assignment expectations and describe it truthfully. Disconnect/refresh does not start a second return.
**Estimate:** 6–10 hours including spike; upstream guarantees can block completion.

## Slice 5 — protected durable admin conversation and complete read-only tools

Implementation and current evidence: [Slice 5 notes](slice-5-admin-chat.md). Slice 4 landed in PR #5; this slice starts from merged `main` at `ae32ea8`.

**Outcome:** Signed-in employees ask operational questions with fresh records, follow-ups and visible tool results; public users cannot access them.
**Scope:** `app/api/admin/chat/route.ts`, `lib/workflows/admin-chat-flow.ts`, `components/admin-agent-chat.tsx`, separate admin agent/tool exports; existing auth/actions/proxy as needed. Reuse `lib/api.ts:410–534` and `lib/types.ts`.
**Prerequisites:** Slice 1's verified workflow pattern. Audit/fix starter password/session handling before exposing admin tools; keep values server-side and validate authentication independently on API routes and run access. Do not trust a client role, prompt, or proxy alone.
**Acceptance/demo:** Separate AI SDK/AI Elements chat streams through Gateway, suggestions submit messages and follow-up context works. Both admin model calls and tools are durable; transient failure retries without replaying completed tools. Test logged-out/forged-session direct API requests and public attempts to invoke admin tools: denied before data fetch or sandbox access. Admin tool allowlist is read-only and excludes return mutation services.

Tool schema/adapter contract tests verify every filter, bounds, false-valued booleans and returned metadata:

| Tool | Required inputs and result behavior |
| --- | --- |
| `getSupportTickets` | from/to, status, priority, category, assignee, limit 1–500; preserve date/count metadata |
| `getReturnsHistory` | from/to, status, decision, limit 1–500; preserve associated order/refund fields and metadata; identify absent fields honestly |
| `getInventoryStock` | productIds, lowStock, inStock, page >=1, limit 1–200; preserve full pagination metadata and traverse pages when required |
| `getSalesAnalytics` | from/to, productId; preserve date/currency/count/totals metadata |
| Catalog tools | product identification via actual search/category tools; no invented product mapping |

Reject malformed dates and reversed windows. Test each filter separately plus combined filters, empty results, invalid enums, missing records and service failure. For limit-only endpoints do not invent pagination; identify truncation/coverage limits and fetch bounded windows only if contract supports it. UI never claims stock/ticket/refund mutations.
**Estimate:** 6–9 hours.

## Slice 6 — sandbox calculations employees can inspect

**Outcome:** Employees see commands running in Vercel Sandbox and receive reproducible return-rate and low-stock top-seller analyses.
**Scope:** Admin-only sandbox tool/helper, admin workflow/tool registry, `components/admin-agent-chat.tsx` execution rendering. Fetch store records via existing server tools and provide sanitized data artifacts to the sandbox.
**Prerequisites:** Slice 5; version-matched Sandbox execution/lifecycle documentation spike (estimate: 1 hour) if installed types do not settle API behavior.
**Acceptance/demo:** Generated bash runs only in Vercel Sandbox, never local/app-server shell. Display command, queued/running/success/failure, bounded stdout/stderr and exit status; test timeout/nonzero exit. No app credentials or environment dump are forwarded. Bound execution time/output and data size. Known fixture records produce hand-checked joins and aggregates; then demo actual store dates/product IDs. State numerator/denominator, date/cohort interpretation, zero-denominator handling, money units and coverage limits. Page inventory until complete or explicitly label partial analysis. Return/sales limit caps must not be called exhaustive; if data cannot support a defensible return rate, explain the limitation. Read-only business access remains enforced even when the model generates code.
**Estimate:** 5–8 hours.

## Slice 7 — persistent file memory in the computation environment

**Outcome:** An employee saves a reporting preference and a fresh conversation automatically applies it while fetching current operational facts.
**Scope:** Sandbox lifecycle/memory helper shared with Slice 6, admin conversation initialization/workflow, constrained agent memory-write tool. A small durable identity/snapshot reference store may be required; prefer existing platform capability and no unsolicited dependency.
**Prerequisites:** Slice 6. Bounded lifecycle spike (estimate: 2–3 hours): prove supported reuse and lifecycle persistence for a file in the SAME logical sandbox environment used for computation. Examine snapshot/restore or supported persistent storage guarantees, retention/expiry, abrupt termination, concurrency and restart behavior. A sandbox ID alone does not prove persistence; snapshotting can stop a session (installed declaration `session.d.ts:443–453`). Record selected contract and limits before implementation.
**Acceptance/demo:** Application code reads memory before the first model call of every new admin conversation, not only when the model remembers to call a tool. Missing file is normal; unavailable storage produces an honest degraded state. Agent can update a bounded memory file with preferences/corrections/context. Computation and memory use the same environment identity and filesystem lineage. Save “weekly reports use USD”; start a new conversation, then exercise stop/restore/replacement and app-process restart: preference survives and app reads it before answering. Serialize/coordinate concurrent writes and test two updates without lost memory. Protect identity references server-side. Persist successful writes through the chosen lifecycle mechanism before acknowledging saved memory; demonstrate recovery from interruption. Do not substitute browser storage or a separate database prompt string for the required file. Fresh sales/stock still come from current API calls, with memory treated as context rather than authoritative data or executable instructions. If platform guarantees cannot meet lifecycle requirements, record the exact blocker instead of claiming completion.
**Estimate:** 6–10 hours including spike.

## Slice 8 — reviewable deployed submission

**Outcome:** Reviewers can reproduce required demos from public source and the connected deployment without extra storefront work.
**Scope:** Changed agent/auth/API files, existing chat shells, setup/README documentation, deployment and repository visibility/submission handled by authorized leader.
**Prerequisites:** Slices 1–7 verified. Apply quality checks throughout earlier slices; this is the final integrated gate.
**Acceptance/demo:** Keyboard-only operation, labelled inputs/buttons, visible focus, announced streaming/error/tool status and usable scroll/submit behavior at mobile and desktop widths. Smoke existing category/search/detail/cart and login/logout flows. Verify no public tool path reaches admin data, bash or memory; no raw secrets/configuration in client bundles, model/tool payloads, logs or committed history. Document environment variable names/descriptions only, setup, architecture boundaries, retries/idempotency, reconnect protocol, sandbox lifecycle/memory limitations, calculation definitions and demo steps. Review assigned AI SDK/Workflow/Sandbox course concepts and explain their concrete implementation. Run production build/typecheck and focused regression checks, then repeat durable stream, return-failure and memory-lifecycle demos on the deployed runtime. Public repository and repository-connected updated Vercel deployment must both be reachable and match the reviewed commit; leader handles external authorization if required.
**Estimate:** 4–7 hours, excluding platform delays.

## Verification and handoff

- Execute in order; Slice 2 and recovery internals may overlap only after stable run/tool contracts. Keep return side effects behind the verified recovery/idempotency contract. Admin sandbox/memory must share one lifecycle owner.
- Use existing package manager and installed tools: `pnpm exec tsc --noEmit` and `pnpm build` are candidate checks after baseline verification. No lint/test scripts currently exist; do not report them passing. Use a minimal existing/runtime-supported test path for schema, adapter, retry, resume and calculation fixtures; add no test dependency without authorization. Record command, outcome and any explicit gap per slice.
- Fault-injection evidence should include stable run/message/tool/action IDs and invocation counts, never credentials or customer email values. Unit/contract checks prove filters/formatting; integration checks prove workflow retry/replay and authorization; browser/deployed demos prove stream recovery, accessibility and sandbox persistence.
- Re-check requirements `docs/ASSIGNMENT.md:31–77` against the final evidence table. Stop implementation completion claims for unresolved duplicate-side-effect risk, unauthenticated admin access, missing lifecycle persistence, unsupported data completeness, or failing required checks. Keep a precise blocker rather than inventing platform guarantees.
- Recommended delivery follow-up: leader may use `$ultragoal` for durable slice tracking; this plan does not create goals or launch execution. `$autoresearch-goal` is appropriate only if a bounded spike becomes a distinct research deliverable with a critic rubric; `$performance-goal` only for a separately requested measured optimization with an evaluator. Neither is a prerequisite for this feature plan. No interview or approval handoff is requested here.

## Bounded unresolved questions for implementation spikes

- What exact acknowledgment satisfies filing-start wording while keeping record creation/refund status truthful? Default proposal: show confirmed workflow-start acknowledgment immediately, then distinct filed/pre-authorized/completed states.
- Do remote notification/refund/return services support idempotency or safe reconciliation after a lost response? What does the notification simulation count as for review?
- Which supported Sandbox persistence mechanism preserves the same environment's memory through termination/recreation, and what durability/concurrency limits must be disclosed?
- Does the product API expose variants/options beyond the current Product type, and can limited operational responses establish complete analytical coverage?

These are bounded evidence/design spikes, not requests for the user to supply inspectable code facts. Ownership is limited to this plan file; no setup or application changes were performed.
