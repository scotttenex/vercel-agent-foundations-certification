# Codebase map and implementation seams

## Overview

**Source-verified baseline:** repository `scotttenex/vercel-agent-foundations-certification`, commit `67104c23c4e818aafac81d6aced66cbbf9f4c0f6` from PR #6. The application has implemented shopping/catalog UI, recoverable durable shopping chat, background returns and a separate protected durable read-only admin chat. Sandbox calculations and persistent file memory are absent. This map describes that source; planned changes are labelled separately.

Use this map to locate owners before modifying code. Supporting contracts live in [computation](sandbox-computation.md), [lifecycle/memory](sandbox-lifecycle-memory.md) and [infrastructure](infrastructure-and-blockers.md). No new runtime behavior has been implemented by this planning package.

## Visual model

```mermaid
flowchart TD
    SP[Store pages and shopping panel] --> SC[Shopping client and API routes]
    SC --> SS[Shopping Redis session and run admission]
    SS --> SW[chatFlow and shopping agent]
    SW --> ST[Catalog tools and return admission]
    ST --> RF[Background return workflow and ledger]
    AP[Protected admin page] --> AC[Admin client and API routes]
    AC --> AS[Admin auth, session and admission]
    AS --> AW[adminChatFlow and AdminModel]
    AW --> AT[Seven read-only tools]
    AT --> API[Shared typed store API]
    ST --> API
    RF --> API
    AW -. proposed .-> SB[Shared Sandbox owner and artifacts]
    SB -. proposed .-> MF[Persistent memory file and preload]
```

## Repository shape

```text
app/
  (store)/                 home, search, product pages and shared storefront layout
  admin/                   protected employee page, login and layout
  api/chat/                public shopping submission, session, replay and return status
  api/admin/chat/          protected admin submission, session and replay
components/
  agent-chat.tsx           customer conversation
  admin-agent-chat.tsx     employee conversation
  *tool-result.tsx         role-specific tool presentation
  shopping-return-result.tsx background return presentation
  ai-elements/            conversation, message, prompt input, suggestions
  ui/                     existing reusable UI primitives
  cart-*, product-*, header, footer, agent-sidebar and panel controls
lib/
  api.ts, types.ts         typed store integration and domain shapes
  format.ts, utils.ts      shared presentation helpers
  agent.ts, tools.ts       shopping WorkflowAgent and registry
  shopping-*.ts            request/session/admission/recovery/history/presentation
  return-*.ts              return contracts, effect steps and client
  admin-*.ts               separate admin auth/model/tools/session/recovery
  workflows/              shopping chat, background return and admin chat flows
scripts/                   live smoke clients and isolated failure/Redis probes
tests/                     Node contract, flow, recovery, effect and rendering tests
docs/ASSIGNMENT.md          requirement translation; implementation table partly stale
docs/SETUP.md               local/platform setup and verification notes
docs/plans/                original slices and implementation/review notes
docs/2-planning/            this comprehensive continuation package
public/, styles/           storefront assets/styling where present
next.config.mjs            Next/Workflow integration
vercel.json                project route cancellation configuration
proxy.ts                   admin page access gate
.nvmrc, package.json, pnpm-lock.yaml  runtime/toolchain/dependency declarations
```

## Current module ownership

| Group | Source and symbols | Relationship and extension rule |
| --- | --- | --- |
| Storefront routing | [`app/(store)/layout.tsx`](../../../app/(store)/layout.tsx), home/search/product routes | Mounts the shopping panel and cart; preserve existing routes and product links. Product browsing uses the existing typed API. |
| Cart/navigation | [`lib/cart-actions.ts`](../../../lib/cart-actions.ts), `cart-token.ts`, `components/cart-*`, header/sidebar/panel components | Server cart mutations and cookie state remain outside agent work; regression-smoke them. |
| Public API transport | [`app/api/chat/route.ts`](../../../app/api/chat/route.ts), session/replay/returns routes; `lib/shopping-request.ts`, `shopping-http.ts`, `shopping-client.ts` | Canonical validated user submissions and recovery. No new admin capability belongs here. |
| Shopping persistence/run lifecycle | [`lib/shopping-session.ts`](../../../lib/shopping-session.ts), `shopping-runs.ts`, `shopping-run-stream.ts`, `shopping-completion.ts`, `shopping-history.ts` | Environment-scoped Redis, canonical message IDs/revisions and replay; useful patterns, not a reason to refactor both agents. |
| Shopping tools/UI | [`lib/agent.ts`](../../../lib/agent.ts), [`lib/tools.ts`](../../../lib/tools.ts), shopping contracts/presentation, `components/agent-chat.tsx`, `shopping-tool-result.tsx` | Catalog discovery, real product facts, cards/details and return admission; keep registry separate. |
| Background returns | [`lib/workflows/return-flow.ts`](../../../lib/workflows/return-flow.ts), `return-steps.ts`, `return-contract.ts`, `shopping-returns.ts`, `return-client.ts` and return card | Independent durable side effects and uncertain-outcome ledger. Existing confirmed effects are reused; pre-authorization is not an issued refund. |
| Admin auth | [`lib/admin-auth.ts`](../../../lib/admin-auth.ts), `admin-actions.ts`, `admin-request.ts`, [`proxy.ts`](../../../proxy.ts) | Opaque Redis-backed login with fixed 24-hour lifetime; API checks independent of page gate. Reauthorize every protected dispatch/retry. |
| Admin session/admission | [`lib/admin-session.ts`](../../../lib/admin-session.ts), `admin-runs.ts`, `admin-wake.ts` and admin routes | Per-conversation CAS/revision, admission hooks, exact run attachment and bounded wake. This is not a cross-conversation workspace lock. |
| Admin workflow/model | [`lib/workflows/admin-chat-flow.ts`](../../../lib/workflows/admin-chat-flow.ts), [`lib/admin-agent.ts`](../../../lib/admin-agent.ts), [`lib/admin-model.ts`](../../../lib/admin-model.ts) | Durable agent stream, Gateway model with live authorization checks, finish-reason handling and finalization. Memory preload belongs before the first model dispatch. |
| Admin store tools/contracts | [`lib/admin-tools.ts`](../../../lib/admin-tools.ts), [`lib/admin-contract.ts`](../../../lib/admin-contract.ts) | Seven validated read-only tools. Durable fetch steps authorize each attempt and preserve metadata/failure distinctions. Add calculation artifacts and new tools through this registry, never a second API implementation. |
| Admin history/completion | [`lib/admin-history.ts`](../../../lib/admin-history.ts), [`lib/admin-completion.ts`](../../../lib/admin-completion.ts) | Filters interrupted/incomplete output, validates allowed tools and saves/salvages coherent assistant messages. New schemas/allowlists must change together. |
| Admin browser/replay | [`lib/admin-client.ts`](../../../lib/admin-client.ts), `admin-http.ts`, `admin-run-stream.ts`, [`components/admin-agent-chat.tsx`](../../../components/admin-agent-chat.tsx), [`components/admin-tool-result.tsx`](../../../components/admin-tool-result.tsx) | Browser session storage contains a conversation UUID; canonical history is server-owned. Reconnects existing run with UI cursor. Authenticated pending operation polling can extend tool cards without replacing transport. |
| Shared store data | [`lib/api.ts`](../../../lib/api.ts), [`lib/types.ts`](../../../lib/types.ts), [`lib/format.ts`](../../../lib/format.ts) | Server requests attach store configuration privately. Money is integer cents. Admin data reads are no-store; keep source metadata. |
| Chat/UI primitives | `components/ai-elements/{conversation,message,prompt-input,suggestion}.tsx`, `components/ui/`, theme provider, app styles | Reuse existing AI Elements and visual style. No new component library or storefront redesign. |
| Runtime integration | [`next.config.mjs`](../../../next.config.mjs), [`vercel.json`](../../../vercel.json), `app/layout.tsx` | Workflow compiler and server integration already present. Preserve cancel/replay semantics; do not infer remote command cancellation from an HTTP disconnect. |

## Critical source traces

### An admin turn now

`AdminAgentChat` → `createAdminClient` → authenticated `/api/admin/chat` → revision reservation → `ensureAdminRun` → `prepareAdminHistory` → `adminChatFlow` → `createAdminAgent`/`AdminModel` → authorized durable read tools → stream → `finalizeAdminTurn` → canonical Redis history.

The agent is constructed immediately inside the workflow with no memory load. Its instructions expressly prohibit commands/preferences/derived metrics. The first model call cannot receive saved file context until that seam changes.

### Current history and replay limits

`adminHistorySchema` allows only the seven registered tool-part names. `prepareAdminHistory` drops unfinished/preliminary parts and interrupted prose/reasoning, then uses `safeValidateUIMessages`. Completion uses the registry to salvage valid finished tools after malformed framing.

Admission limits include 40 messages, 100 parts per message and 128 KiB history; saved assistant output is bounded before fallback, and Redis records have a 1 MiB limit. These bounds make whole-dataset copies in new tool outputs inappropriate. The browser accepts user text rather than arbitrary tool-result submission.

### Current namespace and access model

`sessionKey` in `lib/shopping-session.ts` normally derives separation from `VERCEL_ENV` and a Preview branch hash, but `SHOPPING_REDIS_NAMESPACE` replaces that entire namespace when set. Admin identity/session keys build on this existing namespace. The proposed workspace identity deliberately includes project, environment, Preview branch and override as **separate fields**, so a shared override cannot merge environments. Login sessions expire independently of future store memory; do not reuse their TTL for workspace metadata.

### Current progress capability

The installed `@ai-sdk/workflow/dist/index.js` tool execution wrapper consumes an async iterable tool result and uses its last yield. Existing input states can show a pending card, but do not establish provider-confirmed running. The proposed operation-status route therefore extends the card through authenticated read-only polling; the canonical stream cursor can stay unchanged.

## Installed SDK evidence

These are installed dependency references, not files to commit or edit. Inspect exact declarations/source again when C1 begins.

| Path/symbol | Source-verified consequence |
| --- | --- |
| `node_modules/@vercel/sandbox/package.json`, version 5.2.0 | Required SDK is already installed; no dependency addition needed |
| `dist/sandbox.d.ts`: create/get/getOrCreate, snapshotExpiration, keepLastSnapshots, writeFiles/readFile, currentSession, stop | Supports named persistent filesystem and session-aware operations; name and snapshot lineage are different identities |
| `dist/sandbox.js`: `getOrCreate`, `withResume`, `stop` | Missing snapshot can trigger empty replacement on getOrCreate; known-memory reopen must avoid that behavior. Stop requires an attached session on that handle |
| `dist/session.d.ts` / `dist/session.js`: runCommand, timeoutMs, stop | Remote command deadline exists; convenience blocking path buffers stdout/stderr |
| `dist/command.js` / declarations: command ID, wait, logs, kill | Detached launch/incremental collection can bound output and reconcile known commands; waiting abort is not remote cancellation |
| `dist/api-client/with-retry.js`, `base-client.js` and SDK public `fetch` options | Detached POST and other effects have default transport retries; single-send effect transport must be proved, not inferred from one SDK call |
| `dist/sandbox.d.ts` and `dist/sandbox-user.d.ts`: createUser, asUser | Supports separate calculation identity inside the same environment; actual permissions/sudo behavior still require a live probe |
| `node_modules/@ai-sdk/workflow/dist/index.js`: tool wrapper/replay transforms | Do not assume async-yield progress streams directly to UI |

Official provider context and links are in the [infrastructure note](infrastructure-and-blockers.md#official-references-consulted). Installed types prove available APIs, not account entitlement or runtime durability.

## Proposed files and smallest seams

| Proposed change | First missing boundary it repairs |
| --- | --- |
| `lib/admin-sandbox.ts` | Shared environment identity, claim/operation lifecycle and SDK calls |
| `lib/admin-artifacts.ts` | Source-validated records to deterministic run-owned JSON |
| `lib/admin-sandbox-contract.ts` | Bounded bash/artifact/operation data and public status shapes |
| `lib/admin-memory.ts` | File schema, deterministic upsert, initialization and committed memory context |
| Admin operation-status route under `app/api/admin/chat/` | Actual running/unknown states available to authenticated tool cards |
| `components/admin-command-result.tsx` | Escaped command/log output and meaningful process states |
| Focused Sandbox/memory tests and smoke scripts | Live provider boundary and workflow/replay behavior not covered today |

Exact module splitting can be simplified if a file would only forward calls; avoid a generic provider abstraction. Preserve the separation between browser-safe schemas and server SDK/credential modules. Add `server-only` guards at actual server boundaries and use type-only imports on client surfaces.

## Test and development map

| Existing tests/scripts | Scope and reuse |
| --- | --- |
| `tests/admin-{auth,session,client,recovery}.test.mjs` | Ownership, canonical history, admission/replay, expiration, logout and client recovery |
| `tests/admin-{tools,model,flow,results,return-shape}.test.mjs` | Input/output schemas, actual store adapter behavior, per-dispatch authorization, workflow terminal states and component rendering |
| `tests/shopping-*.test.mjs` | Public registry, UI, recovery, schema and failure regressions |
| `tests/{returns,return-*}.test.mjs` | Background return admission/effects, response uncertainty and rendering |
| `scripts/smoke-{shopping,catalog,catalog-errors,recovery}.mjs` | Live shopping flow and isolated error fixtures |
| `scripts/smoke-{redis,return-redis,returns,return-errors}.mjs` | Real Redis contracts, demo return workflow and effect retry fixtures |
| `scripts/smoke-admin.mjs` | Live authenticated admin reads/follow-up/access checks; currently no Sandbox/memory demo |

The tests use Node's built-in test runner and module hooks around the real adapters; preserve that pattern. Current package scripts: `pnpm test`, `pnpm typecheck`, `pnpm build`, `pnpm dev` and the documented smoke commands. There is no lint script/configuration or separate test framework. Stop the dev server or use an isolated checkout for production build so `.next` writers do not collide.

Declared versions: Next 16.5.0, React 19.3.1, AI 7.1.1, `@ai-sdk/react` 4.0.196, `@ai-sdk/workflow` 2.0.123, Workflow 5.9.0, Sandbox 5.2.0, TypeScript 7.0.2, pnpm 12.18.0; package ranges and lockfile remain authoritative. `.nvmrc` selects Node 24; Vercel reports 26.x, as recorded in the infrastructure note.

Slice 5's existing notes record **443 passing tests**, successful typecheck/build and review outcomes for the baseline. Those are historical evidence, not checks rerun during this documentation task. Run fresh targeted/full checks as specified by the implementation checkpoint; no feature completion is inferred from the number.

## Documentation authority and closeout

[`docs/SETUP.md`](../../SETUP.md) documents the owned repo, linked project, environment names and actual local setup. [`docs/plans/slice-5-admin-chat.md`](../../plans/slice-5-admin-chat.md) records the current admin implementation and reviews. [`docs/ASSIGNMENT.md`](../../ASSIGNMENT.md) owns the requirement translation, while its starter implementation map and parts of the root README are stale.

No current `ARCH-*` file was found. `CLAUDE.md` also retains starter-era test/architecture descriptions and must be reconciled where they contradict shipped code. C6 creates `docs/ARCH-store-agents.md` from shipped code and updates stale setup/implementation descriptions. Historical plans remain design/execution records with a link to current architecture; they do not become permanent authority for runtime behavior.
