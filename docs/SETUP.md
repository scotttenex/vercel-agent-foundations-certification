# Local setup

The working repository is [scotttenex/vercel-agent-foundations-certification](https://github.com/scotttenex/vercel-agent-foundations-certification). Its `origin` points to that repository. The existing Vercel project is `tenex/vercel-agent-foundations-certification`, connected to `main`.

The initial repository commit is `a0419b24586a30c7b28ef800ca71a73f281e0fcd`. Its source tree matches [Vercel's certification shop starter](https://github.com/vercel-partner-solutions/vercel-certification-shop) at `014abbbfea38dc1d62f021b91554a249028ba1ba`. Learning notes were preserved from the earlier `vercel_cert` workspace. Continue development in this repository.

## Prerequisites

- Node.js 24 LTS, recorded in `.nvmrc`.
- pnpm 12.18.0, pinned in `package.json`. The starter requires pnpm 11 or newer.
- Vercel CLI authenticated with access to the `tenex` team and existing project.
- GitHub access to this public repository. See the [release evidence](certification-release.md) for deployment and submission status.

If global pnpm is older, use `npx --yes pnpm@12.18.0` in place of `pnpm`. No global package-manager change is necessary.

## Clone and connect

```bash
git clone https://github.com/scotttenex/vercel-agent-foundations-certification.git
cd vercel-agent-foundations-certification
vercel login
vercel link --yes --scope tenex --project vercel-agent-foundations-certification
vercel env pull .env.local --environment development
```

The project already exists. Keep its provided `API_BASE_URL` and `BYPASS_SECRET` values unchanged. Pulling the environment writes them and a fresh local OIDC token to `.env.local`. Do not overwrite a pulled environment with `.env.example`.

`.env.local`, `.vercel/`, `.next/`, and `.workflow-data/` are gitignored. Never put secret values in source, chat, logs, or documentation, and never prefix credentials with `NEXT_PUBLIC_`.

## Environment variables

| Name | Purpose |
| --- | --- |
| `API_BASE_URL` | Assigned store API base URL; preserve the existing project value. |
| `BYPASS_SECRET` | Assigned server-side store API access value; preserve the existing project value. |
| `ADMIN_PASSWORD` | Current server-only employee password, configured privately in the linked project. Required; no source default. |
| `VERCEL_OIDC_TOKEN` | Local authentication for AI Gateway and Sandbox, pulled by the CLI. Local tokens expire after approximately 12 hours. |
| `AI_GATEWAY_API_KEY` | Optional alternative for Gateway. Not needed for the verified OIDC setup. If chosen, configure the intended Vercel environments too. |
| `KV_REST_API_URL` | Managed Redis REST URL, injected by the connected `ship-shop-chat` Upstash Marketplace resource. |
| `KV_REST_API_TOKEN` | Server-only Redis write token. Do not use `KV_REST_API_READ_ONLY_TOKEN` for history writes. |
| `SHOPPING_REDIS_NAMESPACE` | Optional fixture isolation override. Normal keys separate Development, Production and Preview branches. |
| `WORKFLOW_TEST_FAIL_ONCE` | Optional local retry demonstration; active only in development. Do not set it on Vercel. |
| `NEXT_PUBLIC_SITE_URL` | Optional public metadata URL; not a secret. |

If `ADMIN_PASSWORD` is stored as a Vercel Secret, environment pulls omit it. Obtain the current configured credential privately from the project owner and set it in `.env.local` before running employee login. The original starter credential has been rotated. Never paste its value into source or shell arguments.

Refresh authentication with `vercel env pull .env.local --environment development`, then restart the development server. Vercel deployments receive runtime OIDC authentication automatically.

Shopping history uses managed Redis through Vercel Marketplace. The existing `ship-shop-chat` resource is connected to this project's Development, Preview and Production environments; pulling the environment retrieves its configuration. For a separate project, connect an Upstash Redis resource in Vercel Storage before running the chat. Standalone `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN` aliases are also accepted. No additional Redis client package is required.

## Install and run

```bash
npx --yes pnpm@12.18.0 install --frozen-lockfile
npx --yes pnpm@12.18.0 dev
```

Open `http://localhost:3000`. Verify products load from the real API. Visit `/admin` and use the current privately supplied password configured in server-only `ADMIN_PASSWORD`. Open the header robot icon to use the shopping chat. The admin chat supports read-only operational questions, follow-ups and refresh recovery.

## Workflow development

`next.config.mjs` wraps the existing configuration with `withWorkflow` from `workflow/next`, enabling the compiler and internal routes. The installed Next.js integration uses the local world and stores workflow state in `.next/workflow-data/`; conversation history separately uses the connected Redis resource. The standalone local-world default is `.workflow-data/`; keep either directory out of Git. Deleting local workflow state makes its old runs unavailable even if their Redis session has not yet expired.

With the dev server running, use the same directory as Next.js for the queue health check:

```bash
WORKFLOW_LOCAL_DATA_DIR=.next/workflow-data npx --yes pnpm@12.18.0 exec workflow health --port 3000 --json
```

After workflows exist, inspect them using `npx --yes pnpm@12.18.0 exec workflow inspect runs` or `npx --yes pnpm@12.18.0 exec workflow web`. A compiler or queue health check does not prove durable agent behavior; actual model/tool retries, recovery, and return processing require separate implementation and demonstrations.

## Validation

```bash
npx --yes pnpm@12.18.0 test
npx --yes pnpm@12.18.0 typecheck
npx --yes pnpm@12.18.0 build
git diff --check
```

Stop the dev server before a production build so both processes do not write to `.next/` simultaneously. Restart it afterward. Tests use Node’s built-in runner. No lint script or external test framework is installed.

With the server running, `SMOKE_BASE_URL=http://localhost:3000 pnpm smoke:admin` signs in privately and checks live inventory, product follow-ups, support tickets, returns history, sales and denied anonymous access. It uses the configured Gateway and Redis services and only reads store records.

## Verified setup on 2026-12-13

- Cloned the owned repository and verified owner/admin access. Authenticated Git access and a push dry run passed; the dry run created no remote branch or deployment.
- Verified Vercel's Git connection to this repository and `main`. The existing deployment is `READY` at the initial repository commit.
- Linked this checkout and pulled the existing Development environment. Local secret-file permissions are restricted to the owner.
- Frozen-lockfile installation and TypeScript checking passed with pnpm 12.18.0.
- Production build passed with Workflow enabled, generated internal workflow routes, and built 28 product detail pages.
- Workflow's authenticated local queue health check passed using the Next.js integration's `.next/workflow-data/` directory.
- Local storefront returned HTTP 200 with product links. Store API helpers retrieved products and 13 current categories. Unauthenticated `/admin` requests redirected to `/admin/login`.
- AI Gateway authenticated using OIDC and reported available credits. This was an authenticated account check, not a model-generation test.
- A temporary Vercel Sandbox ran an isolated calculation successfully and was stopped. Persistent admin memory was not created by the probe.

## Remaining work

See [the slice plan](plans/store-agents-slices.md) and [the assignment checklist](ASSIGNMENT.md). Durable shopping chat, rich catalog UI and [refresh/reconnect recovery](plans/slice-3-shopping-recovery.md) are implemented. Background returns, protected admin conversations, Sandbox calculations and shared persistent memory are implemented. See [the architecture](ARCH-store-agents.md) and [runtime evidence](sandbox-runtime-evidence.md). Make the repository public only after the source review, and establish reviewer access before submitting.

## Sandbox and memory

Use the same Node 24 runtime locally and in Vercel project settings. The pinned Sandbox SDK uses a named persistent workspace. Sandbox needs Vercel project-scoped credentials; `AI_GATEWAY_API_KEY` only authenticates model calls. Standard local setup uses the privately pulled `VERCEL_OIDC_TOKEN`; deployments use runtime OIDC. CI may instead use server-only `VERCEL_TOKEN`, `VERCEL_PROJECT_ID` and `VERCEL_ORG_ID` (or `VERCEL_TEAM_ID`). Never pass these to the model or Sandbox command environment.

Workspace identity includes project ID, Vercel environment, actual Preview Git branch, and any fixture override. Preview without `VERCEL_GIT_COMMIT_REF` fails closed. Use `SHOPPING_REDIS_NAMESPACE` only for isolated fixtures; changing it selects a different workspace rather than migrating saved context. All employees in the same workspace share memory. A new chat or logout does not erase it.

Run a dev server with a unique `SHOPPING_REDIS_NAMESPACE` before `SMOKE_BASE_URL=http://localhost:3000 pnpm smoke:admin-analysis`: this app probe intentionally saves one test preference, verifies both reports and recalls the preference in a new conversation.

`pnpm smoke:sandbox` creates an isolated Development workspace and calls the real paid Sandbox and Redis services. It checks calculations and memory checkpoint/recall; it does not mutate store records. The script prints only sanitized evidence and uses a fresh process for recall. Specialized failure modes are described in [runtime evidence](sandbox-runtime-evidence.md). Snapshot files persist after the VM stops; delete only the exact disposable fixture workspace when no longer needed. Never delete a known application workspace to resolve an unavailable-memory error.

Calculation limits: 30-second commands, five-minute sessions, up to ten current-run artifacts / 4 MiB, 1 MiB per artifact, 50 inventory pages / 10,000 rows, 8 KiB generated script input, 64 KiB raw log traffic and 16 KiB decoded stdout/stderr. Canonical analysis replies are bounded to 24 KiB. Long results stay in the owned workspace ledger with small chat previews.

Memory limits: 20 keys, 400 characters per value, 32 KiB file, 8 KiB rendered context and 64 committed save receipts. Correct a preference by updating its existing key. Capacity refusal, unknown write outcomes and unavailable/corrupt files are explicit; they are not reported as an empty store or successful save. Removing entries or rotating a full workspace is an operator migration, not a current chat capability.

If the checkout has a `node_modules` symlink into another checkout, replace that symlink with a local frozen-lockfile install before building. Turbopack requires dependencies within its filesystem root.

## Release checklist

- Commit and review source; deploy the exact reviewed Git SHA through the existing Vercel connection.
- Run tests, typecheck, build, focused live smokes and a clean-checkout install. There is no configured lint command.
- Preserve `.env.local` and runtime artifacts outside Git. Review source/history and browser output for secret leakage before making the GitHub repository public.
- The starter admin credential found in older history was rotated in all three environments and deployed before publication on 2026-12-18. Keep the replacement private; future credential changes require a deployment and a login check. See [release evidence](certification-release.md).
- Verify the supplied backend is an authorized demo target before widening return access. Preserve `/admin` authentication even when configuring reviewer access.
- The primary reviewer URL in the release evidence permits anonymous storefront/login access while retaining application admin checks. Verify that route after deployment/access changes; alternate deployment aliases can still require Vercel authentication.
- Complete the AI SDK, Workflow Foundations and Sandbox Academy courses, then submit from the certification project page. These account steps are separate from engineering verification.

Rolling back code does not roll back persistent memory or completed return effects. Preserve the named workspace and its lineage; do not combine a code rollback with deletion or replacement of its Redis coordination records.


## PR #7 regression checks

Run `node scripts/check-admin-results-browser.mjs` for the local Chromium fixture (Google Chrome required). It bundles the actual result component with the already installed Next compiler, uses synthetic HTTP responses, and checks report keyboard navigation and operation polling. It does not contact store or model services.

Run `node --env-file=.env.local scripts/smoke-admin-memory-recovery.mjs` for a separate, randomly named Development fixture. Stop any other Next development server in this checkout first. This uses the linked project's real Gateway, Workflow, Redis and Sandbox services, so service usage applies. It writes one synthetic preference in its isolated workspace, disconnects/reconnects the same run, and checks new-conversation recall. Store calls are routed to a local fixture and counted; successful execution requires zero store reads or writes. It never selects the application's normal memory workspace or resets existing state. Refresh local OIDC with `vercel env pull .env.local` before running if needed. The script prints sanitized evidence and leaves its disposable checkpoint for inspection.

## Stream recovery and interface demonstration

The SDK version and pnpm patch are tracked together. Use `pnpm install --frozen-lockfile`; do not remove the patch to resolve an install failure. See [patch maintenance](../patches/README.md) before changing that dependency.

Start the local server with a controlled partial model failure after a completed tool:

```bash
WORKFLOW_TEST_MODEL_FAILURE=after-text WORKFLOW_TEST_MODEL_AFTER_TOOL=1 pnpm dev --port 3112
```

In another terminal, run both compiled recovery demonstrations and the actual app walkthrough. Google Chrome is required for the browser check; `CHROME_BIN` can select another Chromium executable. Screenshots/results are written to an external directory you choose. The scripts read the current admin credential privately from `.env.local`.

```bash
MODEL_RETRY_INTERRUPT=1 node --env-file=.env.local scripts/smoke-model-retry.mjs
MODEL_RETRY_INTERRUPT=1 MODEL_RETRY_AGENT=admin node --env-file=.env.local scripts/smoke-model-retry.mjs
APP_BROWSER_RETRY=1 APP_BROWSER_ARTIFACTS=/tmp/shipshop-interface-evidence node --env-file=.env.local scripts/check-app-browser.mjs
```

Restart the server with `WORKFLOW_TEST_MODEL_FAILURE=before-output` to demonstrate a failure without partial prose, then run the two stream smokes without `MODEL_RETRY_INTERRUPT`. Restart with `WORKFLOW_TEST_MODEL_FAILURE=always` and run each with `MODEL_RETRY_EXPECT=failed` to demonstrate three-attempt exhaustion. Keep `WORKFLOW_TEST_MODEL_AFTER_TOOL=1` for all three cases. These variables are server-only diagnostic controls, never tool arguments or browser configuration. Production ignores them even if misconfigured. The fault switch permits an unset `VERCEL_ENV` with `NODE_ENV=development`, or `VERCEL_ENV=preview`.

For a normal server, omit all fault variables and run the browser check without `APP_BROWSER_RETRY`. It checks both chats at 320/375/768/1440 pixels, effective short-viewport reflow, keyboard close/focus, real product/cart persistence and admin sign-in/sign-out. It leaves checkout disabled and does not perform return effects, Sandbox commands or memory writes. Actual zoom, physical devices and screen readers still require the [manual checks](recovery-interface-evidence.md#remaining-manual-qualification).

`SHOPPING_SMOKE_URL` and `APP_BROWSER_URL` select an exact app deployment rather than the default `http://localhost:3112`. For a same-project protected Preview, refresh the local OIDC token, set `MODEL_RETRY_TRUSTED_OIDC=1` for the stream smoke or `APP_BROWSER_TRUSTED_OIDC=1` for the browser, and keep the application admin password configured. Those switches add the token only to the exact app origin; they never print it or attach it to third-party product images. Do not disable Deployment Protection or admin authentication for these checks. Use deployment-scoped fault variables for a disposable Preview, then retain a normal fault-free Preview for review. Never configure a fixture on Production.

## Certification review follow-up

[Current readiness](certification-readiness.md) is the submission checklist and release pointer. The dated release and recovery documents retain their historical observations. Reviewers should clone `main` after the remediation is merged and compare its SHA with the recorded Production deployment. Obtain employee access through a private channel; no credential belongs in the submission source.

Shopping status questions use a fresh, owned `getReturnStatus` lookup; historical return receipts are not current status. Support calculations use `getSupportTickets` with `analysis: true` to prepare sanitized inputs for Sandbox script mode. Both existing verified report formats remain unchanged.

Stop any Development server in this checkout before running the isolated live review probe:

```bash
SHOPPING_REDIS_NAMESPACE="cert-review-$(node -p 'crypto.randomUUID()')" \
SMOKE_BASE_URL=http://127.0.0.1:3112 \
pnpm smoke:admin-analysis --review
```

Review mode launches and stops its own Development server with the disposable namespace and a one-time employee credential. It refuses occupied ports, non-local targets or missing isolation, and only accepts completed responses from the expected run. It reads actual store data and uses paid Gateway/Sandbox services; memory writes are confined to that disposable workspace. It verifies both reports, support arithmetic, correction of a saved preference, and new-conversation recall with fresh data. Never run this mode against Production or concurrently with a build.
