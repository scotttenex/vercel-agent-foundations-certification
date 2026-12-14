# Local setup

The working repository is [scotttenex/vercel-agent-foundations-certification](https://github.com/scotttenex/vercel-agent-foundations-certification). Its `origin` points to that repository. The existing Vercel project is `tenex/vercel-agent-foundations-certification`, connected to `main`.

The initial repository commit is `a0419b24586a30c7b28ef800ca71a73f281e0fcd`. Its source tree matches [Vercel's certification shop starter](https://github.com/vercel-partner-solutions/vercel-certification-shop) at `014abbbfea38dc1d62f021b91554a249028ba1ba`. Learning notes were preserved from the earlier `vercel_cert` workspace. Continue development in this repository.

## Prerequisites

- Node.js 24 LTS, recorded in `.nvmrc`.
- pnpm 12.18.0, pinned in `package.json`. The starter requires pnpm 11 or newer.
- Vercel CLI authenticated with access to the `tenex` team and existing project.
- GitHub access to this repository. It is private during development and must be public before certification submission.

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
| `VERCEL_OIDC_TOKEN` | Local authentication for AI Gateway and Sandbox, pulled by the CLI. Local tokens expire after approximately 12 hours. |
| `AI_GATEWAY_API_KEY` | Optional alternative for Gateway. Not needed for the verified OIDC setup. If chosen, configure the intended Vercel environments too. |
| `WORKFLOW_TEST_FAIL_ONCE` | Optional local retry demonstration; active only in development. Do not set it on Vercel. |
| `NEXT_PUBLIC_SITE_URL` | Optional public metadata URL; not a secret. |

Refresh authentication with `vercel env pull .env.local --environment development`, then restart the development server. Vercel deployments receive runtime OIDC authentication automatically.

## Install and run

```bash
npx --yes pnpm@12.18.0 install --frozen-lockfile
npx --yes pnpm@12.18.0 dev
```

Open `http://localhost:3000`. Verify products load from the real API. Visit `/admin` and use the password supplied in the assignment. Open the header robot icon to use the shopping chat. The admin chat remains a starter placeholder.

## Workflow development

`next.config.mjs` wraps the existing configuration with `withWorkflow` from `workflow/next`, enabling the compiler and internal routes. The installed Next.js integration uses the local world and stores state in `.next/workflow-data/`. No separate database service is needed for local development. The standalone local-world default is `.workflow-data/`; keep either directory out of Git.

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

See [the slice plan](plans/store-agents-slices.md) and [the assignment checklist](ASSIGNMENT.md). The first durable shopping conversation and catalog search are implemented; see [slice 1](plans/slice-1-durable-shopping-chat.md) for its checks and limits. Rich product UI, returns, reconnect recovery, admin tools/computation/memory, and their behavioral checks remain to be built. Review starter authentication and secret handling during that implementation. Make the repository public before submitting it.
