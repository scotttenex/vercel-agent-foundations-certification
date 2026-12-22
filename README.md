# Ship It Shop — Vercel Agent Foundations Certification

## Our local starting point

We are adding **two separate assistants to this existing shop**: a shopping assistant for customers and an operations assistant for employees.

- Start with [the assignment explained simply](docs/ASSIGNMENT.md): what we are building, the requirements to demonstrate, and a suggested build order.
- Follow [local setup](docs/SETUP.md) for prerequisites, environment variables, and the first checks.
- The storefront and chat shells come from Vercel's starter. Shopping chat streams real catalog answers with product cards, category filters, pagination and rich product details through a durable workflow. Redis saves conversation history so refresh and reconnect can recover the same run. Full-order returns run in a separate background workflow with visible progress. The protected admin chat investigates support, returns, inventory and sales with read-only tools. The admin can calculate over fetched records in an isolated persistent Vercel Sandbox and save explicitly requested business context for later conversations.
- `origin` points to [our certification repository](https://github.com/scotttenex/vercel-agent-foundations-certification), connected to the existing `tenex/vercel-agent-foundations-certification` Vercel project. The source template is [Vercel's certification shop starter](https://github.com/vercel-partner-solutions/vercel-certification-shop).

The checklist is derived from the assignment supplied in this conversation. It is not an official weighted scoring rubric. The starter notes below describe the upstream template.

A Next.js e-commerce app used as the hands-on project for the [Vercel Agent Foundations Certification](https://ship-sf-agent-foundations-docs.vercel.app/docs). The storefront brand is **Ship It Shop**; the backend it talks to is the Vercel Swag Store API.

The repo has two layers:

1. **A working storefront** — products, search, product pages, cart, promotions, and categories, backed by the live Vercel Swag Store API. There is no local product or cart database; reads happen in Server Components and mutations go through Server Actions, so the deployment-protection secret never reaches the client.
2. **Agent features** — the shopping chat at `/api/chat` uses AI SDK `useChat`, `WorkflowAgent`, AI Gateway, and durable catalog tools. Catalog results render as product cards and rich detail content. Cookie-owned Redis history and an authorized stream endpoint support recovery. The return tool admits an independent workflow and displays its current status without blocking the next chat turn. Employee chat uses a separate durable workflow and opaque, revocable sessions. Server-prepared artifacts supply Sandbox calculations; a protected workspace file supplies shared employee memory. See [the architecture](docs/ARCH-store-agents.md).

## Tech stack

- **Next.js 16** (App Router) with **React 19**
- **TypeScript** (`strict`), `@/*` path alias → project root
- **Tailwind CSS v4** + **shadcn/ui** (new-york style); `lucide-react` icons
- **AI SDK 7** (`ai`, `@ai-sdk/react`, `@ai-sdk/workflow`), **Vercel Workflows** (`workflow`), and **Vercel Sandbox** (`@vercel/sandbox`) used by the two agents
- **pnpm >= 11** (see `package.json` and `pnpm-lock.yaml`)

## Getting started

Prerequisites: Node.js 24 LTS and pnpm 12.18.0, recorded in `.nvmrc` and `package.json`. If the machine has an older pnpm, use `npx --yes pnpm@12.18.0` in place of `pnpm`.

```bash
vercel link --yes --scope tenex --project vercel-agent-foundations-certification
vercel env pull .env.local --environment development
pnpm install --frozen-lockfile
pnpm dev
```

Open [http://localhost:3000](http://localhost:3000).

Keep the project's existing `API_BASE_URL` and `BYPASS_SECRET` values. Linking and pulling the environment also provides a local OIDC token for AI Gateway and Sandbox. Refresh that token with `vercel env pull .env.local` after 12 hours. The Workflow compiler is enabled in `next.config.mjs`; both chats run durable agents. See [the architecture](docs/ARCH-store-agents.md) and [setup](docs/SETUP.md).

## Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `BYPASS_SECRET` | Yes | Vercel deployment-protection bypass secret. Sent as the `x-vercel-protection-bypass` header (and query param) on every Swag Store API call. Server-only — never give it a `NEXT_PUBLIC_` prefix. |
| `API_BASE_URL` | No | Override the backend API base URL. Defaults to `https://vercel-agentic-swag-store-api.vercel.app/api`. |
| `AI_GATEWAY_API_KEY` | Optional (local) | Vercel AI Gateway API key. Not needed when linked to a Vercel project via `vercel link` / OIDC. |
| `KV_REST_API_URL` | Yes | Managed Redis REST URL, injected by the connected Vercel Marketplace integration. |
| `KV_REST_API_TOKEN` | Yes | Server-only Redis write token. The read-only token cannot update chat history. |
| `VERCEL_OIDC_TOKEN` | Local Sandbox and Gateway | Refreshed by `vercel env pull`; deployed requests use runtime OIDC. A Gateway API key alone does not authenticate Sandbox. |
| `ADMIN_PASSWORD` | Yes for employee login | Current server-only employee password. Obtain privately; the starter credential was rotated. No source default. |
| `SHOPPING_REDIS_NAMESPACE` | No | Isolate integration fixtures. Defaults to the Vercel environment and, for previews, a hash of the Git branch. |
| `NEXT_PUBLIC_SITE_URL` | No | Public site URL used for metadata. Defaults to `http://localhost:3000`. |

`.env.local` is gitignored; `.env.example` is the redacted template.
Standalone Upstash configuration can use `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` instead. The linked project has the `ship-shop-chat` managed Redis resource connected to Development, Preview and Production. Pull the environment after linking; never copy credentials into source.

## Scripts

| Command | Description |
| --- | --- |
| `pnpm dev` | Start the dev server on http://localhost:3000 |
| `pnpm build` | Production build |
| `pnpm start` | Serve the production build |
| `pnpm test` | Run the local contract, failure and component tests |
| `pnpm typecheck` | Check TypeScript without emitting files |
| `SMOKE_BASE_URL=http://localhost:3000 pnpm smoke:admin` | Verify live admin reads, context and denied anonymous access |
| `SMOKE_BASE_URL=http://localhost:3000 pnpm smoke:admin-analysis` | Paid live app probe: verified report, owned history and explicit shared-memory save/recall |
| `pnpm smoke:sandbox` | Paid Development probe: isolated calculation, checkpointed memory, replay and fresh-process recall |
| `pnpm smoke:shopping` | Verify a live shopping conversation and follow-up |
| `pnpm smoke:catalog` | Verify live categories, pagination and product details |
| `pnpm smoke:catalog-errors` | Run an isolated Workflow failure fixture; stop the normal dev server first |
| `pnpm smoke:redis` | Exercise real Redis atomic reservations, ownership and idempotent completion in an isolated namespace |
| `pnpm smoke:recovery` | Interrupt and resume live text/tool responses, then check saved history and foreign-session denial |
| `RETURN_SMOKE_ORDER_ID=<demo-order> pnpm smoke:returns` | Create a real demo return and verify background processing, recovery and owner-only status |
| `pnpm smoke:return-errors` | Run isolated durable return fixtures with effect counts; stop the normal dev server first |
| `pnpm smoke:return-redis` | Verify real Redis return reservations, concurrent updates, fixed retention and ownership |

Tests use Node's built-in test runner and the installed SDK/Next tooling.

## Project structure

```
app/
  (store)/                 # storefront route group
    page.tsx               # / — home (force-static, revalidate 60)
    search/                # /search — dynamic, reads ?q & ?category
    products/[param]/      # /products/:idOrSlug — SSG product detail
  admin/                   # /admin dashboard + /admin/login (demo auth)
  api/
    chat/route.ts          # validated customer chat and durable streaming
    chat/session/         # initialize, restore or explicitly reset cookie-owned history
    chat/[id]/stream/      # authorized durable-agent replay, with UI chunk cursor
    admin/chat/route.ts    # authenticated durable employee chat
  layout.tsx               # synchronous root layout (keeps routes statically renderable)
lib/
  api.ts                   # typed fetch wrapper for the Swag Store API (server-only)
  types.ts                 # shared API/domain types
  format.ts                # formatPrice() — API prices are integer cents
  cart-token.ts            # httpOnly cart_token cookie helpers
  cart-actions.ts          # 'use server' cart mutations (updateTag('cart'))
  admin-auth.ts            # opaque, revocable Redis-backed employee sessions
  admin-actions.ts         # 'use server' admin login/logout
  agent.ts, tools.ts       # shopping WorkflowAgent and catalog tools
  shopping-*.ts            # session storage, admission, replay and client recovery
  admin-*.ts               # admin tools, history, budgets, Sandbox ownership and memory
  workflows/               # durable shopping chat, background returns, and admin chat
components/
  cart-*.tsx               # cart provider, button, and sheet (client)
  agent-chat.tsx, shopping-tool-result.tsx, ai-elements/ # shopping conversation
  admin-agent-chat.tsx     # admin conversation and calculation/memory cards
  header, footer, product-*, promo-banner, category-showcase, ...
```

## How it works

### Shopping recovery

An HttpOnly cookie owns one anonymous shopping conversation, with a fixed 24-hour lifetime. Redis holds canonical UI messages, revisions and turn/run associations. Each submission carries one stable message ID and an expected revision. Atomic reservation rejects conflicting turns; Workflow's atomic admission hook maps retries of that message to the original run. Completed replies are saved by a durable step, including when no browser is connected.

On refresh, the client loads saved history and replays only an active assistant response with its original message ID. Reconnect reads the existing workflow; it never posts the last user message as a new task. An ambiguous submission retains its original ID in browser session storage. An explicit Retry reconciles server history before resubmitting that ID if still necessary. Rejected invalid/full submissions stay terminal across refreshes. Interrupted replies retain a visible per-message marker, and unfinished text is omitted from later model context. Missing attached Workflow runs require New chat. New chat creates a new conversation; the previous workflow can finish independently. See [Slice 3 design and verification](docs/plans/slice-3-shopping-recovery.md) for limits and failure behavior.

### Background returns

`returnOrder` accepts an order ID and reason, then acknowledges confirmed admission to a separate Workflow run. Independent steps look up the order, invoke the supplied notification simulation, pre-authorize the refund and file a full-order return. Current progress is fetched from the cookie-owner-protected `/api/chat/returns/[id]` endpoint; saved chat tool results remain historical.

An action reference is saved before admission, so a failed chat response can still restore status. If the parent chat run is missing, the owner-authenticated `GET /api/chat/returns` endpoint discovers saved references directly from the session without consulting Workflow. Return cards remain visible while chat requires a new conversation; an expired ownership session cannot recover them. Until a status read confirms admission, the recovered card shows an unconfirmed check. Unknown outcomes can be checked again without resubmitting the return. Repeated admissions can wake an old pending run through its original hook; status reads remain read-only.

The action ledger uses the existing managed Redis and a fixed two-day retention. Repeated calls for one order in the same conversation reuse the action. Confirmed effects are reused across retries. Only the documented `RETURN_TEMPORARILY_UNAVAILABLE` filing rejection permits another write attempt. Without a verified upstream idempotency contract, lost responses and uncertain writes stop as `outcome_unknown` rather than risking duplicates. Filing confirmation must match the full order’s products, quantities and reason. Cancellation does not stop executing steps, so an externally stopped run stays uncertain until its ledger confirms the outcome. Unverified mutation errors, including access failures, show sanitized service guidance rather than a business refusal; the business-rejection allowlist starts empty. Pre-authorization is not an issued refund; notification is a log simulation, not email delivery. See [Slice 4 design and verification](docs/plans/slice-4-background-returns.md).

The return smokes make Gateway calls and demo-store mutations. Supply an assigned demo order explicitly for `smoke:returns`; an order ending in `01` exercises the slow retry path. `smoke:return-errors` supplies its own store fixture and isolated Redis namespace. No extra service credentials or dependencies are required.

### Storefront & data layer

`lib/api.ts` is a typed `fetch` wrapper that talks to the live Swag Store API and injects the `BYPASS_SECRET`. It's server-only by convention. Storefront catalog reads use ISR (`next: { revalidate: 300, tags: [...] }`); shopping agent reads, stock checks and all cart endpoints use `cache: 'no-store'`. Cart mutations run as Server Actions and call `updateTag('cart')`.

The cart UUID issued by the API is stored in an `httpOnly` `cart_token` cookie (`lib/cart-token.ts`). `components/cart-provider.tsx` hydrates the cart on the client at mount and uses `useOptimistic` for snappy updates, so the root layout can stay synchronous and routes can render statically.

Render modes: `/` is **static** (`force-static`, `revalidate = 60`), `/products/[param]` is **SSG** (`generateStaticParams` + `generateMetadata`), and `/search` is **dynamic** (it reads `searchParams`).

### Admin

`/admin` and every admin chat endpoint validate an opaque, revocable employee session. The chat streams a separate WorkflowAgent through AI Gateway. Its store tools are read-only. Shopping has no Sandbox, back-office, or memory tools.

For arithmetic and joins, the admin requests source-backed analysis files rather than supplying invented numeric inputs. The `bash` tool runs only in Vercel Sandbox. Verified report mode supports returned-units/sold-units and low-stock top sellers; script mode is exploratory. Cards show progress, failures, compact results, and historical calculation details. Restoring a conversation reads receipts without rerunning commands.

Memory is a bounded JSON file in the same named persistent Sandbox. Application code preloads it before the first model call; `saveMemory` upserts explicit employee preferences or business context and acknowledges only verified checkpointed writes. Memory is shared within one project/environment/Preview-branch namespace, while chat history and operation receipts remain conversation-owned. Fresh business facts still come from store tools. See [the architecture](docs/ARCH-store-agents.md) and [runtime evidence](docs/sandbox-runtime-evidence.md).

## Deployment

Deploys to [Vercel](https://vercel.com). In the project's environment variables set `BYPASS_SECRET` (and `AI_GATEWAY_API_KEY` if you are using a provided key instead of Vercel OIDC). `images.remotePatterns` in `next.config.mjs` is whitelisted for the Vercel Blob hosts the API serves product images from — add hostnames there if the API starts returning images from a new domain.

Shopping agent implementation and verification: [Slice 2 catalog notes](docs/plans/slice-2-catalog-and-product-details.md). Run `pnpm smoke:catalog` against a local dev server for the category → paginated browsing → product details demo.

## Certification handoff

Start with [current certification readiness](docs/certification-readiness.md) for the latest release evidence and outstanding human checks.

[Requirement coverage](docs/ASSIGNMENT.md), [setup and validation](docs/SETUP.md), and [architecture](docs/ARCH-store-agents.md) describe the implementation. The repository must be public and the deployed app usable by reviewers before submission. Verify the reviewed Production SHA, assigned demo-return scope, reviewer access, all three Academy course completions, and the portal submission separately. Passing a build or opening a PR does not establish certification.

The [2026-12-18 release evidence](docs/certification-release.md) records the public deployment, completed checks, observed provider failure and remaining coursework/submission prerequisites.
