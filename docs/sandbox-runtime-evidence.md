# Sandbox runtime evidence

The admin workspace uses the linked project's immutable ID, deployment environment, actual Preview branch, and optional fixture override. It uses named persistent Vercel Sandbox 5.2.0 and a Redis REST compare-and-set claim. Workspace metadata has no chat-session expiry. Tool receipts use the conversation, login, message, assistant, run, and tool-call binding. Status and historical detail reads use Redis and the deployment's local identity information. Memory is shared across authorized logins in the same store environment. An admitted turn freezes its required memory revision. A confirmed or reconciled save raises the conversation's floor for subsequent admissions, which reload if their cached context is older. Legacy conversations seed the floor from validated retained save receipts.

## Lifecycle and file memory

A provider effect consumes its durable dispatch permission before transport. The owning attempt verifies the claim again before it sends. The injected SDK transport caches the first bounded response or error for that effect, so SDK retries cannot resend it. A live transport that fails before invoking fetch records fenced proof that the effect was unsent; a later owner can release that intent without repeating the effect. Missing proof remains ambiguous, and recovery reconciles the exact provider lineage without another dispatch permission for the consumed intent.

First provisioning uses the recorded creation tag and initial session. Reopen uses `Sandbox.get({ name, resume: false })` for inspection and a separate recorded `Sandbox.get({ name, resume: true })` for the verified parent. Subsequent filesystem and command work stays on the bound session. The workspace keeps the two latest created snapshots with no expiry.

The saved-memory file is root-owned with mode `0600` in a root-only directory. Saves atomically rename a sibling file that includes the revision and operation receipt. The writing session stops to create a snapshot. A separately bound verification session reloads that checkpoint and records the read witness before stopping. Redis adopts the verification session's current successor and stores the terminal tool receipt independently of chat streaming. Reads and calculations advance the current snapshot with the same protected memory digest and revision.

Generated commands use a new numeric Linux identity inside private mount and PID namespaces. The chroot exposes read-only runtime binaries, only the selected read-only artifacts, and private scratch. The application installs its report helper and manifest outside the generated script path. The session uses deny-all egress and receives no application credentials.

## Live Development evidence

Run the isolated smoke with Node 24 and the linked Development environment.

```sh
node --env-file=.env.local scripts/smoke-sandbox.mjs
node --env-file=.env.local scripts/smoke-sandbox.mjs command-limits
node --env-file=.env.local scripts/smoke-sandbox.mjs resume-timeout
node --env-file=.env.local scripts/smoke-sandbox.mjs create-timeout
node --env-file=.env.local scripts/smoke-sandbox.mjs parallel-processes
```

| Check | Observed result |
| --- | --- |
| Provision, save, replay, and process restart | Isolated workspace `shipshop-admin-4a71717aac51ffb103cc93b13f02296fe79d1989` initialized empty. Revision 1 committed, replay returned the same receipt, and a fresh Node process recalled the saved preference at revision 3 after two distinct parallel saves. |
| Stop accepted, response dropped | The calculation completed after the app reconciled the exact stopped session and its current snapshot. The probe injected one lost stop response. |
| Retention and pinned defaults | The stopped workspace inspection returned persistent filesystem, deny-all network, a 300,000 ms session timeout, two created snapshots without expiry, and older entries marked deleted. |
| Accepted create, lost response, provider timeout | A fresh process with a new login matched the creation tag and initial session in workspace `shipshop-admin-58485941ff567fbffeb65a973a5f95274e1a5e2d`. It verified empty memory and committed revision 1 on its first save. Across the two processes, one create reached the provider. |
| Accepted resume, lost response, provider timeout | The original login was revoked and a retry with that login was denied. The provider showed one new stopped session sourced from the recorded parent. A fresh login verified that session's successor and recalled revision 1 in workspace `shipshop-admin-769613c718d5a233a048d470c3db04aa7fd4a4fa`. Its in-flight record predated the added prior-session field. Recovery resolved that ID from the retained parent snapshot. |
| First operation from two Node processes | The processes converged on workspace `shipshop-admin-fe834a908a35ebf0bfaac19cc5073088a268ff96`. One create reached the provider. Both preferences were present at revision 2. |
| Command exit and output bounds | The command-limit probe captured exit 17 and its stderr, bounded a 150,000-byte write, and captured exit 124 from the in-sandbox deadline in 28,840 ms. A provider-only deadline initially returned an unconfirmed exit during the bounded lookup, so the implementation uses a 28-second in-sandbox timeout below the 30-second provider backstop. |
| Linux isolation and report execution | The generated command computed 42 inside the jail and could not see the protected memory path or host process tree. The selected-input check saw only its nominated artifact, with a read-only input directory. A different run's handle was refused. The installed helpers returned the fixture's 10% return ratio and 3 units in stock. The historical read returned the stored ratio. A repeat smoke also verified that the server-side artifact registry returns the selected handle for its owning run and rejects that handle from another run. |

Two provider details affected the implementation. The live sessions endpoint accepts page limits up to 50. Healthy operations inspect the exact current snapshot directly. Ambiguous resume recovery walks newest-first pages of 50 only back to the recorded predecessor, with a 1,000-candidate ceiling; old sessions before that anchor do not count against recovery. Ambiguous first creation retains a bounded initial-history inspection. The Node 24 image resolved `chroot` outside the initially selected fixed system path, so the trusted wrapper resolves it using a fixed system search path. [Vercel Sandbox JavaScript SDK](https://vercel.com/docs/sandbox/sdk/javascript)

## Fault tests and boundaries

The lifecycle tests use the installed Sandbox SDK with a synthetic provider and Redis CAS. They cover lost first-create and resume responses, a revoked login followed by recovery of a timed-out session, accepted verification-stop loss, a dispatch CAS whose reply and first read-back are lost, accepted detached launch with a missing command ID, read-only status, parallel saves, a missing known environment, an expired name-based claim, and a stale pinned worker. Transport tests count actual outbound calls through the SDK for network loss, HTTP 429, and several 5xx responses. They also exercise an oversized unterminated NDJSON record before parsing. Memory tests cover normalization, prior receipt replay, file corruption, and both entry and receipt limits. The workspace quarantines a confirmed file mismatch so repeated attempts cannot advance the snapshot pointer and evict earlier checkpoints.

If the provider cannot establish a unique current checkpoint or reconcile a consumed name-based intent, the workspace remains unavailable. The protocol depends on operator lifecycle changes coordinating with the same claim and on Sandbox returning the exact committed filesystem snapshots. A catastrophic loss of those checkpoints requires separate operator recovery. Missing snapshots, corrupted files, and the stale-worker race were exercised with fault injection rather than forced in the live provider. The proof also leaves operator-driven older-checkpoint recovery and catastrophic VM/storage failures outside the live probe matrix. The isolated Development workspaces retain their final checkpoints for inspection.

## Application qualification — 2026-12-16

The feature branch starts from merged PR #6 (`066c9fb`). Local execution uses Node 24.15.0, pnpm 12.18.0 and the existing lockfile; no package was added or upgraded. The linked Vercel project's configured runtime was aligned to Node 24.

| Check | Evidence |
| --- | --- |
| Automated suite | `pnpm test`: 525 passed, zero failed. `pnpm typecheck` and `pnpm build` passed. There is no configured lint command. |
| Deployment packaging | Admin chat and Workflow flow/webhook function traces include `lib/admin-analysis-helper.mjs`. Known active credential values were absent from `.next/static` client output. |
| Clean checkout | Detached checkout of `6e2f9d3` installed with the frozen lockfile, passed TypeScript and sixteen focused calculation/stream tests without a copied environment file. |
| Real store reads | `smoke:admin`: inventory, product follow-up, all back-office tools and anonymous denial passed. `smoke:catalog`: category discovery, two catalog pages and details/stock passed. |
| Real calculation and recall | `SMOKE_BASE_URL=http://localhost:3105 pnpm smoke:admin-analysis`: both versioned reports completed in Sandbox, historical details were read without recalculation, a preference committed, and a new conversation recalled it without a save/tool lookup. The Development fixture namespace was `cert-admin-e2e-20261216`. |
| Shopping recovery | `SHOPPING_SMOKE_URL=http://localhost:3105 pnpm smoke:recovery`: tool and text disconnections, same-run replay, duplicate/stale submissions and canonical reload passed. |
| Responsive calculation cards | Chromium fixtures at 320 and 375 pixels verified contained code scrolling, 44-pixel controls, retry and cancellation. Component tests cover terminal states, escaped output, memory acknowledgments and report paging. This is bounded UI evidence, not a complete assistive-technology audit. |
| Independent review | Integration and lifecycle reviews approved after regressions for failed-read history, transient replay reads, rejected memory input, status pagination, interrupted save verification, post-read authorization and retained command exits. Memory argument suppression is checked at every reconnect cursor, including a missing start frame. |

The known-value credential scan found no active credential in current tracked/unignored source. The current `ADMIN_PASSWORD` does occur in older starter history; rotate it and redeploy before publishing this private repository. This scan checks the available active credential values, not every possible historical credential.

The primary Production storefront returned anonymous HTTP 200; the alternate team deployment alias redirected to Vercel authentication. Those observations concern the existing Production revision and do not prove this feature's deployment or final reviewer route. The repository remains private. Publication, credential rotation, assigned return-backend scope, final reviewed Production deployment, Academy completions and certification portal submission remain release work. No new store mutation was needed for these Sandbox checks.

Implementation review: [PR #7](https://github.com/scotttenex/vercel-agent-foundations-certification/pull/7), targeting `main`. Its checks and PR verification notes own the exact Preview commit/deployment evidence. It has not been merged or promoted by this implementation task.


## PR #7 review fixes — 2026-12-17

The review-fix suite passed all **549 tests**, with zero failures. `pnpm typecheck`, `pnpm build` and `git diff --check` passed. There is no configured lint command. The production build retains the existing intermediate Workflow bundle warning about the helper's `import.meta`; the build and traced helper packaging complete successfully.

Regression coverage now includes:

- Revocation after a durable effect grant but before fetch, persisted unsent evidence, failed evidence persistence, stale claim rejection, and an abandoned asynchronous guard overlapping a later effect. Missing proof remains uncertain rather than authorizing another send.
- Healthy operations and ambiguous resume recovery with more than 1,100 older sessions/snapshots using SDK-style paginated history. Normal operations avoid history enumeration, and recovery stops at the predecessor. Legacy intents without a prior-session field remain covered.
- Confirmed and reconciled memory saves invalidating an older cache for later admissions while preserving an in-flight turn's frozen revision. Admission takes the maximum of its existing floor and validated legacy canonical save receipts, including when an older repair already initialized the floor; malformed, preliminary and foreign receipts cannot. Explicit unavailable/stale refreshes can recover later, while unexpected loader exceptions fail without caching fabricated unavailability.
- An actual SDK model turn correcting a rejected tool input and retaining a later valid save and completed answer. Accepted calls with missing results still fail.
- Deterministic historical page traversal without skipped rows, a final response fitting exactly 3,072 bytes, explicit oversized-row pages with continuation, and page bounds through twenty.
- Report source observation timestamps preserved by local and installed-helper fixtures, unknown observation times for legacy receipts, and separately labelled inventory record updates.

A fresh isolated Development `smoke-sandbox.mjs` run used workspace `shipshop-admin-795e36ceeae53ff565825bd990614b36d02b781f`. It verified initialization, revision-1 replay, isolated computation, recovery after one accepted stop response was dropped, the 10% return-rate and 3-unit stock fixtures, historical lookup, selected-input scope and foreign-run denial. Parallel saves returned revisions 2 and 3, and a fresh Node process recalled revision 3. This provider check preceded the final byte-boundary and legacy-admission corrections; those application-only changes have fresh regression, full-suite, TypeScript and build evidence above. It did not mutate store records or the Production workspace.

Independent code review approved the final diff with no remaining findings; the architecture review reported CLEAR. Focused re-review tests passed, and TypeScript language-server diagnostics reported no errors across all twenty-two changed code and test files.

These checks update the open PR. They do not establish a new Production deployment or complete the separate certification release gates listed above.

## Additional PR #7 recovery fixes — 2026-12-17

The final review-fix suite passed all **604 tests**, with zero failures, skips or cancellations. `pnpm typecheck`, `pnpm build` and `git diff --check` passed. No dependency or package configuration changed. There is no configured lint command; the existing intermediate Workflow `import.meta` build warning remains.

Fresh regressions cover these six changes:

- Named Sandbox create/resume requests record complete HTTP 429 responses and permit at most three separately fenced dispatches per retry batch. Recovery reconciles lineage before another attempt, preserves pending writes and cooldowns across takeovers, and adopts a unique late session. Atomic replacement grants retain one prior observation; proven-unsent replacements restore it. Early timer wakeups cannot bypass the absolute retry deadline. Request-specific cancellation prevents the installed SDK's cached retry waits from consuming the workflow's cooldown twice.
- Admin stream prefixes have a five-second total read budget. Terminal timeout recovery requires a confirmed producer/workflow boundary, an admitted operation and a successful owned-ledger read. Tail-index/storage failures, including typed 404 responses, remain retryable. Empty ledgers retain the same repairable slot.
- An unavailable memory preload can be retried by a later turn. Each admitted turn privately pins its selected context so same-run redelivery remains stable, including lost acknowledgments and concurrent cache updates; validated memory floors remain monotonic.
- The twelfth tool-calling step records a durable incomplete reason. Canonical compare-and-set retries preserve trusted results and exactly one bounded notice instead of committing an apparently successful answer. A normal stop at step twelve still succeeds.
- Legacy inventory tool inputs above the newer 200-product limit remain readable through admission, recovery and rendering. New model calls and artifact preparation retain the current input limit.
- Operation lifecycle headers distinguish terminal uncertainty from pending work without changing response JSON. Terminal and legacy uncertain receipts use manual checks. Pending work continues polling beyond one minute; retry after a temporary error restores the automatic cadence, while an explicit manual check remains one-shot through errors and retries.

Independent code review approved the fixes with no remaining findings; architecture review reported **CLEAR**. The final polling re-review passed all 24 focused tests and confirmed the 66-second regression and manual retry behavior. TypeScript diagnostics for the final changed component and its regression file reported no errors.

The named-request 429 retry policy is an explicit POC assumption: Vercel's public API does not guarantee that a 429 means the original request had no effect. Bounded retries and reconciliation reduce that risk; they do not prove exactly-once provider behavior. Incomplete responses, missing durable evidence, commands, writes and stops do not use this exception.

This pass used offline regressions and the installed Sandbox SDK with controlled provider responses. It did **not** rerun the live Development Sandbox smoke or mutate store records. The live provider evidence above belongs to the earlier revision. Exact commit and connected Preview deployment status are recorded in the PR after push; a successful Preview build does not establish a new deployed runtime demonstration or Production release.

## Fresh-review remediation — 2026-12-17

The approved [remediation plan](plans/pr7-review-remediation.md) covers twelve fresh-review findings. The implementation adds request-bound acknowledgment evidence before accepting a replacement Sandbox session, atomic settlement for callers proven not to have been admitted, truthful log-collection failures, retryable missing-tail completion, run-pinned memory prompts, shared credential rejection, and input-lifetime replay redaction. It also tightens return windows, suppresses sales rankings with conflicting source rows, validates inventory prefixes, qualifies artifact retention notices, and preserves keyboard focus during report pagination. Newly calculated reports use helper `@2`; historical `@1` reports remain readable without rewriting their bytes or digests.

Independent implementation review added regressions for both orders of overlapping memory redelivery, credential rotation before and after save, legacy retained results, exact owned late-ledger adoption, and timeout receipt preservation. Confirmed saves retain their revision while input, result keys and messages remain redacted. Provider regressions check raw command/session identity, separate bounds on unsuccessful log bodies, stopped-session exit recovery after log failure, and healthy-log workspace recovery with an unreadable exit.

The browser fixture compiles the production result component with installed Next tooling and runs it in headless Chrome. Both helper versions passed keyboard disclosure, guarded Previous/Next activation, transient-error retry, final-page heading focus and Tab traversal, including no focus theft after the user tabs away. Exploratory commands and failed requests without report history have no pagination tab stops. An oversized first historical row retains its continuation to readable later rows. A terminal missing receipt stopped automatic polling, a manual check recovered a late receipt, active absence continued at observed intervals of 3,005 and 3,005 ms, and HTTP 401 ended polling. The fixture made no external service calls. An initial temporary-profile cleanup race was fixed with bounded filesystem retries, and the complete rerun exited successfully.

The isolated Development Workflow smoke used real Gateway, Redis and Sandbox services with synthetic employee context and a fresh fixture namespace. The final fixture was `cert-memory-recovery-7c6114af-a293-4c20-a30f-94500e5f5731`, using the final application code after the legacy-redelivery correction. It disconnected after `saveMemory` input, reconnected to the same workflow run, observed exactly one canonical assistant and one saved revision, then recalled the preference in a new conversation without tools. Both durable runs completed. The loopback store fixture observed **zero reads and zero writes**. The fixture's final Sandbox checkpoint remains available for inspection; the ordinary Development workspace was not reset or reused.

The final offline run passed **688 tests**, with zero failures, skips or cancellations. The production build, TypeScript check, helper/script syntax checks and `git diff --check` passed. A configured-value scan of 399 files across changed source and generated browser assets found no matches for the four available credential values. No lint command is configured. The existing intermediate Workflow `import.meta` warning remains. Independent code review returned **APPROVE** and architecture review returned **CLEAR** after closing the concrete implementation findings. Their separate offline probes checked overlapping result order, legacy normalization, exact revision preservation, digest/byte accounting and byte-stable redelivery with one save.

The accepted complete-429 retry uncertainty remains: the public provider contract does not prove the earlier request had no effect. Unknown replacement outcomes now hold their original claim, generation, checkpoint and pending write, including across retry-batch rollover, rather than accepting a merely plausible session. Such a hold can persist indefinitely without stronger evidence. This is distinct from an explicitly recorded complete 429 and does not authorize automatic workspace reset. These checks do not establish a new Production runtime demonstration, repository-publication approval or certification submission.
