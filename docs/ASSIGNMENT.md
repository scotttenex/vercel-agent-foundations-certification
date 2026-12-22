# What we are building

One existing online store, with two separate AI assistants.

| Assistant | Who uses it | Example request | What it does |
| --- | --- | --- | --- |
| Shopping | Customers, through the header chat button | "Show me hats. Does that one come in other sizes?" | Searches real products and displays product cards and details. |
| Shopping | Customers | "Return order … because the size is wrong." | Starts a background return process that looks up the order, notifies the customer, pre-authorizes the refund, and files the return. |
| Store admin | Employees, at `/admin` | "Which products have the highest return rates this month?" | Fetches store records, calculates results in an isolated sandbox, and explains the findings. |
| Store admin | Employees | "Remember that we review stock every Monday." | Saves business context in a sandbox file and applies it in a later conversation. |

The template supplies the storefront, cart, product pages, admin login, API helpers, and chat components. We complete the agent features while preserving those existing experiences.

## The required technology, simply

| Technology | Its job in this assignment |
| --- | --- |
| AI SDK | Connects the chat to a model, streams responses, and lets the model request functions called tools. |
| AI Elements | Supplies the React chat components and visible progress/results. Product results become browsable cards. |
| AI Gateway | Routes both agents' model requests through Vercel using server-side authentication. |
| Store API | Supplies the actual product, order, returns, support, inventory, and sales facts. |
| Vercel Workflows | Saves progress so model calls and tools can retry and interrupted runs can continue. Completed return actions must not repeat. |
| Vercel Sandbox | Runs the admin's generated bash/code away from the app server and developer computer. Also holds the admin's memory file. |

A chat history remembers the current conversation. Persistent memory carries useful employee context into a new conversation. Both are required, and they solve different problems.

## Implementation and evidence map

Use [current certification readiness](certification-readiness.md) for the latest release and outstanding human checks.

The checkboxes below are the supplied acceptance checklist, not a weighted rubric or a claim of reviewer approval. Current implementation is mapped here; runtime observations and remaining release checks are in [Sandbox evidence](sandbox-runtime-evidence.md) and [setup](SETUP.md).

| Requirement family | Implementation | Verification entry point |
| --- | --- | --- |
| Separate streamed agents, Gateway and AI Elements | `lib/agent.ts`, `lib/admin-agent.ts`, `lib/admin-model.ts`, both chat components | `pnpm test`, `pnpm smoke:shopping`, `pnpm smoke:admin` |
| Product search/categories/details and generated cards | `lib/tools.ts`, `components/shopping-tool-result.tsx` | `pnpm smoke:catalog`; catalog contract, component and failure tests |
| Durable shopping history and recovery | `lib/shopping-*`, shopping Workflow, session/stream routes | `pnpm smoke:redis`, `pnpm smoke:recovery` |
| Background return admission and reliable effects | `lib/shopping-returns*`, return Workflow, owned status routes | `pnpm smoke:return-errors`, `pnpm smoke:return-redis`; optional assigned-demo `smoke:returns` |
| Read-only admin data, filters, metadata and follow-ups | `lib/admin-tools.ts`, `lib/admin-contract.ts`, admin Workflow | `pnpm smoke:admin`; tool, request, auth and recovery tests |
| Sandbox bash, actual arithmetic and joins | `lib/admin-artifacts.ts`, `lib/admin-analysis*`, `lib/admin-sandbox*` | `pnpm smoke:sandbox`; analysis fixtures and lifecycle/transport tests |
| Visible running/failure/output/historical calculation details | `components/admin-command-result.tsx`, `GET /api/admin/chat/operations` | command-result and route tests; narrow-screen fixtures; live analysis smoke |
| File-based memory preloaded into later conversations | `lib/admin-memory.ts`, workspace lifecycle, admin Workflow preload | memory fixtures, lifecycle fault tests, fresh-process Sandbox recall and live new-conversation smoke |
| Bounded canonical history and interrupted operation receipts | `lib/admin-tool-budget.ts`, `lib/admin-completion.ts`, `lib/admin-session.ts` | batch-order, frozen-admission and lost-stream recovery regression tests |
| Reproducible setup and reviewer handoff | `.env.example`, README, setup and architecture docs | frozen install, typecheck, production build; public access and portal submission remain release gates |

**Release status:** public repository, reviewer deployment, assigned demo-return scope and deployed feature SHA are verified in the [release evidence](certification-release.md). Coursework completion and portal submission remain unverified; the evidence also records the upstream streamed-error and walkthrough limits. A passing helper test does not replace the live demos or the certification review.

## What the assignment assesses

These checks translate the supplied requirements into observable behavior. The assignment does not give point weights, a pass threshold, or a private reviewer test suite. All listed requirements remain in scope.

### Both assistants

- [ ] Each has its own working AI SDK conversation, streamed responses, and follow-up context.
- [ ] Both interfaces use AI Elements, retain the starter's visual style, work on mobile and desktop, and support accessible controls.
- [ ] Both route model requests through Vercel AI Gateway.
- [ ] Facts come from store tools. Inputs are validated; invalid inputs, missing records, empty results, and service failures receive useful responses.
- [ ] Model calls and tool execution run through durable workflows and retry transient failures.
- [ ] Conversations and capabilities stay separate. Public chat cannot access admin data, sandbox execution, or employee memory.
- [ ] Credentials, API access configuration, and the admin password stay server-side and out of chat/tool results and committed source.
- [ ] Existing storefront behavior and admin access controls still work. Admin API access is checked on the server as well as in the UI.

### Shopping assistant

- [ ] `searchProducts`: search by text and category; support full-catalog browsing and narrowing results.
- [ ] `getAllCategories`: discover valid categories from the API rather than a fixed list.
- [ ] `getProductDetails`: retrieve description, formatted price, images, and available options/stock.
- [ ] `returnOrder`: accept an order ID and reason; use the order, notification, refund pre-authorization, and return services.
- [ ] Render search results as browsable cards with images, names, prices, and links to existing product pages.
- [ ] Render product details as richer content, with lookup progress, missing-item, and failure states in the same conversation.
- [ ] Keep the conversation focused on products and returns; redirect unrelated requests.
- [ ] Run returns in the background. Acknowledge filing for processing as soon as the workflow starts; keep the actual completion status truthful.
- [ ] Retry a failed return step without repeating completed notifications or refund pre-authorizations.
- [ ] Refresh or reconnect to the same shopping run without duplicate output or a second task. Preserve the messages and stream position needed to continue.

### Store admin assistant

- [ ] Separate streaming chat at `/admin`, with conversation context and starting prompts for operational questions.
- [ ] `getSupportTickets`: date, status, priority, category, assignee, and result-limit filters, including response metadata.
- [ ] `getReturnsHistory`: date, status, decision, and result-limit filters; associated order/refund information and metadata.
- [ ] `getInventoryStock`: product, low-stock, availability, and pagination filters, including pagination metadata.
- [ ] `getSalesAnalytics`: date range and product filtering, including response metadata.
- [ ] Catalog search and category discovery identify the products used in operational analysis.
- [ ] Keep store data access read-only. Do not claim to update stock, resolve tickets, or issue refunds.
- [ ] Provide an admin-only bash tool that actually runs in Vercel Sandbox. Show running commands, output, and failures in the conversation.
- [ ] Calculate aggregates and joins in the sandbox using fetched records, including highest product return rates and low-stock top sellers.
- [ ] Explain the numbers with relevant product names, date ranges, formatted money, calculation definitions, and data limits. Do not treat a limited result page as the full dataset.
- [ ] Store memory as a file in the same persistent sandbox environment used for computation. Give the agent a way to update it.
- [ ] At the start of each new admin conversation, application code reads that file and supplies its contents to the agent. Handle absent memory normally.
- [ ] Retain preferences, corrections, and business context across conversations while fetching current store data for fresh answers.

### Submission and explanation

- [ ] Complete source code and configuration in a public GitHub repository.
- [ ] Setup instructions and required environment variable names/descriptions, without values for secrets.
- [ ] Updated Vercel deployment connected to that repository.
- [ ] Be ready to explain tool design, workflow boundaries, retries, recovery, isolation, computation, and memory persistence.
- [ ] Review the assigned AI SDK, Workflow Foundations, and Vercel Sandbox courses and apply those concepts.

## Suggested build order

Each step ends with something we can demonstrate before moving on.

1. **Establish the baseline.** Connect the assignment's Vercel project and environment. Confirm products load and admin login works.
2. **Start with durable shopping chat.** Connect AI SDK and Gateway through a workflow; add a real catalog lookup; demonstrate streaming, a follow-up, and a transient-failure retry.
3. **Complete shopping and recovery.** Add product cards/details, reconnect recovery, and return steps. Interrupt a run and force a return-step failure to check continuation without repeated side effects.
4. **Connect the admin's data.** Protect the admin chat endpoint and add all read-only tools, filters, and metadata. Verify public chat cannot invoke them.
5. **Add isolated calculation and memory.** Compute answers in Vercel Sandbox; save a preference and recall it in a fresh conversation using the same persistent environment.
6. **Verify and submit.** Check error paths, permissions, mobile/accessibility, known calculations, and existing storefront behavior. Finish setup docs, publish the repository, and update the deployment.

## Useful demonstration requests

| Request or action | What it demonstrates |
| --- | --- |
| "What categories do you have? Show me products in one of those categories." | Category discovery and product search using real data. |
| "Tell me more about the second one." | Follow-up context, product lookup, and richer product UI. |
| Submit a valid return, then interrupt the connection and retry a failed step. | Background acknowledgment, durable recovery, and no repeated completed actions. |
| Supply an invalid product/order ID or simulate an API failure. | Honest, useful failures without invented success. |
| "Which products had the highest return rates last month?" | Returns/sales joins and sandbox arithmetic using a stated definition of return rate. |
| "Which of our top sellers are low on stock?" | Sales/inventory joins, pagination, and sandbox computation. |
| "Remember that our weekly report should use USD." Then start a new chat and request a report. | Memory persistence and recall alongside fresh store data. |
| Request admin information or command execution from shopping chat; call the admin API while logged out. | Separation enforced by application code. |

Use valid IDs and actual dates from the store when testing. These are proposed checks, not a claim about Vercel's private tests.

## Original starter locations (historical)

| Existing file | Purpose |
| --- | --- |
| `components/agent-chat.tsx` | Customer chat shell. |
| `components/admin-agent-chat.tsx` | Employee chat shell. |
| `components/ai-elements/` | Existing chat UI components. |
| `app/api/chat/route.ts` | Originally a `501` stub; now a validated durable shopping endpoint. |
| `app/api/chat/[id]/stream/route.ts` | Originally a stub; now owned durable stream recovery. |
| `app/api/admin/chat/route.ts` | Originally a `501` stub; now a protected durable admin endpoint. |
| `lib/agent.ts`, `lib/tools.ts` | Completed shopping agent and validated tools. |
| `lib/workflows/` | Implemented shopping, return, and admin workflows. |
| `lib/api.ts`, `lib/types.ts` | Existing typed store API integration to reuse. |
| `lib/format.ts` | Existing money formatting helper; API money values use integer cents. |

Before submission, audit the starter's demo authentication against the assignment's password/secrets requirements. A starter is a baseline, not evidence that a requirement is complete.
