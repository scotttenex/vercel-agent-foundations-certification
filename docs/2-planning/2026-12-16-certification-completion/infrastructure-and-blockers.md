# Infrastructure, access and discovery blockers

## Overview

The existing Next.js/Vercel project, Workflow integration, AI Gateway and managed Redis are the intended platform. The remaining infrastructure work is to connect the installed Sandbox SDK to a persistent named workspace, make runtime declarations consistent and prove the final deployment is accessible to a reviewer. No new database, queue service or Terraform stack is justified by discovery.

This note owns configuration, account-level actions, retention/cost controls and blocker reporting. It records **read-only discovery on 2026-12-16**; no resource was created, deployment changed or credential value added while planning. [Lifecycle](sandbox-lifecycle-memory.md) owns the runtime persistence protocol, and [verification](verification-and-submission.md) owns release acceptance.

## Visual model

```mermaid
flowchart TD
    G[Owned GitHub repository] --> V[Existing repository-connected Vercel project]
    V --> D[Development]
    V --> P[Preview branch namespaces]
    V --> R[Production]
    D --> O[Server OIDC and Gateway]
    P --> O
    R --> O
    O --> W[Vercel Workflow and Sandbox APIs]
    V --> K[Existing managed Redis]
    K --> N[Environment-scoped coordination]
    W --> F[Environment-scoped named workspaces]
    R --> A[Reviewer access check]
    G --> B[Public visibility check]
```

## Inspected configuration and evidence

| Evidence | Observed result | What this does not establish |
| --- | --- | --- |
| Local ignored `.vercel/project.json` | Project `vercel-agent-foundations-certification`, ID `prj_re51IYaKqbKxiuwTD1JYGrLQ0fJM`, team `team_h8llWEUVVI53sdC80UinkMHw` | SDK calls may still resolve the wrong scope if local processes fail to load the intended credentials |
| Vercel `get_project`, matching explicit team/project | Next.js; project runtime Node `26.x`; latest PR deployment READY; SSO protection `all_except_custom_domains` | READY does not prove model/tools/memory demos or anonymous reviewer access |
| Vercel `get_team` | Team Tenex, slug `tenex` | Response did not establish subscription/budget or persistent Sandbox entitlement |
| Vercel `list_named_sandboxes`, explicit project/team | One stopped non-persistent probe; no additional page | This is not a persistent-memory lifecycle proof |
| GitHub `repo view` and `pr view 6` | Repository PRIVATE; PR #6 OPEN, base main, exact head `67104c2`; Vercel and Preview Comments checks successful | No new merge, publication or current full end-to-end acceptance was performed |
| Vercel environment listing, names/targets only retained in notes | `ADMIN_PASSWORD`, `API_BASE_URL`, `BYPASS_SECRET` and managed Redis configuration present for Development, Preview and Production | Presence does not prove values are valid, current or loaded in a local process |
| `.nvmrc`, `package.json`, `pnpm-lock.yaml`, `next.config.mjs`, `vercel.json` | Node 24 local pin; pnpm 12.18.0; installed SDK/workflow packages; `withWorkflow` integration | Local and deployed runtimes are not currently aligned |
| Repository file search | No Terraform or `ARCH-*` documents found | Architecture still needs documentation from shipped code at closeout |

The ordinary anonymous HTTP check in the planning environment failed at transport/certificate resolution before reaching a usable page response. It did **not** demonstrate that a domain is public or that it returns an access-denied page. Treat anonymous reviewer access as unproven until tested in a suitable browser/runtime.

## Discovery and unblock register

No item blocks writing or reviewing the plan. The table distinguishes known release blockers from feature proof gates so Scott is asked only for an actual account/access decision.

| ID | Finding and first boundary | Impact | Owner and smallest unblock | Timing |
| --- | --- | --- | --- | --- |
| B1 | PR #6 has not landed in main | Implementation base prerequisite; writing the plan can proceed | Engineering: recheck reviewed head/checks and merge through authorized normal process, then branch from main | C0, before feature branches |
| B2 | GitHub reports PRIVATE visibility | **Confirmed submission blocker:** brief requires public repository | Scott/repository owner: authorize/publish the reviewed repository after final source/history secret review | C6, before submission |
| B3 | Vercel SSO protection is enabled on deployment domains; anonymous path unproven | Reviewer-access gate; likely needs policy/access arrangement, but no observed page denial is claimed | Engineering first tests the intended public link without a Vercel login; Scott/team owner chooses a supported accessible domain/protection arrangement if blocked. Preserve app `/admin` login | C5/C6 |
| B4 | `.nvmrc`/setup Node 24 versus project Node 26.x | Reproducibility gap, not a demonstrated runtime failure | Engineering: choose one supported LTS version, prefer the already documented Node 24 if all pinned dependencies support it; align project, `.nvmrc`, package engines and docs, then rebuild | C0/C1 |
| B5 | Persistent snapshots, command limits and permissions not exercised in app | **Implementation proof gate**, not a known missing entitlement | Engineering runs isolated C1 probe. If provider returns permission/quota/billing denial, report sanitized code, exact project and required Scott/team action; do not request secret values | C1 |
| B6 | Backend date predicate/count completeness semantics not settled by local types | Limits full-store/cohort claims | Engineering reads assigned API reference and uses read-only fixtures/live checks. If the API fundamentally cannot provide a complete cohort, implement and label the supported period proxy; involve Scott only if an unavailable course/API reference is required | C1/C2 |
| B7 | Academy completion and account-specific submission timing/result are not visible in code/provider project APIs | Certification completion gate | Scott checks the certification portal/program communications and completes the three courses and final submission. No deadline or pass threshold is invented | Before C6 exit |
| B8 | Existing public return code verifies a cookie-owned conversation and an order's ID/fulfilled status; it does not establish the shopper's authority over that order. The assignment provides the backend, but its isolation/effect scope is not independently established by this source | Release-environment proof gate before widening reviewer access, not a demand to add customer accounts to this POC | Engineering records course/API documentation or backend-owner evidence that the assigned target is an isolated authorized demo with appropriate return effects. If that cannot be established, keep access constrained to a verified demo backend and flag the concrete target/authority decision to Scott; a real-order backend requires verified order authority before mutations | Before public/reviewer-access change in C6 |

When a new blocker is found, report: intended operation → first rejection → observed code/message without credentials → affected checkpoint → owner → exact unblock → independent work that can continue. “Not yet tested” by itself is not a credential request.

## Infrastructure classification

| Concern | Classification | Required action and evidence |
| --- | --- | --- |
| Existing Vercel Functions, Workflow and Gateway | Not needed: no new service | Reuse existing configuration and agent abstractions; confirm deployed durable execution for the final SHA |
| Managed Redis | Required use; no new resource | Add workspace coordination/operation keys to the existing REST/Lua integration. Existing chat keys are not a cross-conversation lock |
| Named persistent Sandbox | Required application integration | Create one environment-scoped workspace as feature work after C1 access proof; no keep-alive daemon or exposed port |
| Server credential loading | Required verification | Local OIDC loaded privately and refreshed if expired; deployed SDK uses runtime OIDC; explicit intended project/team scope |
| Runtime consistency | Required reconciliation | Resolve Node pin mismatch and record chosen supported runtime; avoid unrelated framework/package upgrades |
| Deployment/repository access | Required release work | Public source and an accessible deployed review route while retaining app admin controls |
| Terraform, new object store, new SQL/Redis service, external queue | Not needed | No such stack exists or is necessary for the selected native persistent Sandbox and existing Redis approach |
| Drives | Not needed for selected approach | Current provider supports Drives, but a new storage dependency is unnecessary unless the bounded named-persistence probe identifies a requirement it cannot satisfy |
| Additional dependencies/test frameworks | Not needed | Sandbox, AI SDK, Workflow, Zod, Node tests and existing UI are already installed |
| New monitoring/alerting platform | Not needed for POC | Sanitized Workflow/operation IDs, existing Vercel logs and reproducible smoke scripts suffice; larger operational systems can be considered after certification |

## Environments and credentials

Keep the store's provided `API_BASE_URL` and `BYPASS_SECRET` unchanged. Local setup uses `vercel link` to the existing team/project, then `vercel env pull .env.local --environment development`. Load `.env.local` in the app and probe process; do not assume a standalone SDK script reads it automatically.

| Variable name | Role | Scope/handling |
| --- | --- | --- |
| `API_BASE_URL` | Assigned store endpoint | Existing server-only value; preserve it |
| `BYPASS_SECRET` | Store API access | Server only; never include URLs/query strings containing it in artifacts/logs |
| `ADMIN_PASSWORD` | Existing app employee login | Required server secret; no source default or public documentation value |
| `VERCEL_OIDC_TOKEN` | Local Gateway/Sandbox project authentication | Pulled privately; expires after approximately 12 hours. Deployments receive runtime OIDC rather than a committed local token |
| `AI_GATEWAY_API_KEY` | Optional Gateway alternative | Does not by itself authenticate Sandbox. Do not mistake successful model calls for Sandbox access proof |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Existing managed Redis REST write access | Required existing pair; use supported Upstash aliases if this repo's adapter selects them |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Existing standalone aliases | No second Redis service needed |
| `SHOPPING_REDIS_NAMESPACE` | Existing fixture override | Workspace identity includes it **in addition to** project/environment/Preview branch; it must not replace those fields as the legacy chat helper does |
| `VERCEL_ENV`, `VERCEL_GIT_COMMIT_REF` | Platform environment/branch identity | Server-derived isolation inputs; no new public environment variable |
| `VERCEL_PROJECT_ID`, team/org identity | Explicit SDK scope if needed by supported auth path | Reuse linked project/runtime identity; validate SDK resolution at C1 rather than hard-coding a new target |

No new application secret or `NEXT_PUBLIC_` credential is required. If OIDC cannot support the chosen local probe path, use a supported private CLI/SDK authentication path scoped to the existing project and record the exact need. Do not print or commit access tokens. Optional non-Vercel hosting token configuration is outside this deployment's scope.

## Capacity, retention and cost

Use one small workspace per active environment namespace, proposed one vCPU, a 5-minute session timeout and no exposed ports. Workspace serialization bounds concurrency at one operation per namespace. The resulting short queue is acceptable for the POC; show preparing/busy states and bound the wait rather than promising simultaneous independent calculations in one workspace.

Compute is billed while sessions run, including provisioned memory during idle time; snapshots accrue storage after compute stops. Explicitly stop operations through the lifecycle owner, retain only the selected small number of snapshots, clean terminal scratch/artifacts and avoid creating a sandbox for each chat message. Automatic timeout is a leak backstop, not a substitute for cleanup. Preview branches create distinct persistent storage and require intentional cleanup when no longer needed.

The latest memory snapshot has no expiry in the proposed POC contract; this prevents silent loss after the default 30-day snapshot TTL but creates continuing storage cost. Record actual snapshot sizes and the team's applicable pricing during C1. No exact spend or budget approval is inferred from the team metadata response. See [Sandbox pricing](https://vercel.com/docs/sandbox/pricing), [persistence](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes) and [snapshot lifecycle](https://vercel.com/docs/sandbox/concepts/snapshots).

Do not delete Production memory or lower retention to repair a test. Cleanup of isolated fixture resources must be scoped to the exact fixture namespace and preserve any evidence needed for an uncertain operation. Resource deletion is an intentional operation, distinct from ordinary stop/resume.

## Deployment order and rollback

1. Land the verified PR #6 baseline, reconcile runtime, then deploy Slice 6 with additive schemas and its workspace owner.
2. Prove commands/artifacts/operation status locally and on Preview. New admin-only routes keep the same origin and live-session checks as existing routes.
3. Deploy memory with the same owner and namespace, never a separate per-feature Sandbox name. Confirm a new conversation loads the file before its first model call.
4. Before widening access, clear B8 using the assigned demo-backend evidence or an explicitly approved demo target. Review and deploy the complete source head. Record Production Git SHA and verify access plus final demos against that deployment.

An application rollback must remain compatible with existing v1 memory and old read-tool history. Reverting Slice 7 disables memory use but must not delete its files. The defined fallback is the reviewed PR #6 baseline commit `67104c2` (or its recorded equivalent main merge SHA): old code cannot continue a conversation containing new `bash`/`saveMemory` parts. For that rollback, keep the existing protected session read/New chat control available, preserve the saved old conversation untouched and show “This conversation uses a newer version. Start a new chat.” A small forward-compatible presentation/error patch is required in the rollback deployment if the unmodified baseline does not provide that message; do not silently clear history or fall through to generic repeated retries. Keep the saved Sandbox file/metadata intact for redeploying the newer code. Keep workspace identity stable across additive redeploys and never use a changed snapshot reference as a deployment rollback shortcut.

Logs should identify workflow/operation/stage, sanitized error category, duration, exit status, truncation and snapshot commit status. Avoid raw commands/data in general server error logs unless necessary and reviewed; the authenticated employee card already displays the bounded command/output. Existing Workflow/Vercel logs plus focused smoke evidence are enough for this POC.

## Official references consulted

- [Sandbox JavaScript SDK](https://vercel.com/docs/sandbox/sdk/javascript): version-sensitive API signatures and operation semantics.
- [Persistent sandboxes](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes): named environments, automatic resume and retention.
- [Sandbox snapshots](https://vercel.com/docs/sandbox/concepts/snapshots): commit status, filesystem lineage and failure limits.
- [Sandbox authentication](https://vercel.com/docs/sandbox/concepts/authentication): OIDC, local loading and project resolution.
- [Sandbox pricing and limits](https://vercel.com/docs/sandbox/pricing): session/resource limits and billing categories.

These rolling pages were consulted with Exa on 2026-12-16 and compared with installed SDK 5.2.0 declarations/source. Recheck exact signatures during C1; do not blindly paste a newer documentation example into the pinned project.
