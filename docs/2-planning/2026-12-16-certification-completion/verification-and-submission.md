# Verification, demos and certification submission

## Overview

Completion means the required user workflows work on the reviewed source and deployed runtime, with honest failure behavior and reproducible evidence. Passing a build or helper test does not establish persistent memory, correct return rates or certification approval. This note owns acceptance for Slices 6–8 plus regression coverage for earlier slices.

The supplied assignment is the public requirement set. It gives no numerical grading rubric, pass mark, private test suite or deadline. The matrix below is our engineering acceptance plan, not a claim about Vercel's hidden grading. [Computation](sandbox-computation.md) and [lifecycle/memory](sandbox-lifecycle-memory.md) define the behavior these checks prove.

## Visual model

```mermaid
flowchart LR
    Q[Assignment requirement] --> C[Source contract and fixture]
    C --> T[Targeted tests]
    T --> B[Typecheck and production build]
    B --> L[Live local provider demo]
    L --> P[Deployed reviewed-SHA demo]
    P --> R[Independent review and gap closure]
    R --> S[Public source, access and portal submission]
    S --> V[Vercel review result]
```

Run only the checks necessary to establish a checkpoint. Repeat broader checks after new changes or unresolved failures, rather than looping on a fixed passing result.

## Evidence record

Create `docs/verification/store-agents.md` during implementation/closeout, with sections for each shipped slice. It records the source SHA, date/runtime, commands, concise results, data/fixture definition, tested local/Preview/Production target, known limits and sanitized links/screenshots. Link the evidence from the final README and architecture document. Do not paste private tokens, admin password values, raw environment output or secret-bearing store request URLs.

For each live demonstration retain enough to reproduce it: actual product IDs, reporting bounds returned by the API, source counts/coverage, operation/workflow reference, expected versus observed result, command exit/timeout state and memory revision/snapshot outcome. Label synthetic fixtures separately from real store records. A screenshot of a chat answer alone cannot prove the computation ran remotely or used the correct inputs.

Planning validation is different: the comprehensive Plan receives an independent hostile review before `tenex plan validate`; it does not trigger model calls, returns or a cloud setup probe merely to validate Markdown.

## Requirement-to-proof matrix

The baseline column reflects inspected source or prior recorded checks, not fresh end-to-end testing during plan creation.

| Requirement | Baseline / remaining scope | Required evidence before submission |
| --- | --- | --- |
| Starter storefront and access controls preserved | Implemented storefront/cart plus PR #6 auth | Home, category/search, product options/images, cart add/update/remove and admin login/logout smoke on final deployment |
| Separate AI SDK and AI Elements chats | Shopping implemented; admin in open PR #6 | Stream a message and contextual follow-up in each; inspect separate tool registries and canonical sessions |
| Gateway model access | Both agents use Gateway through their existing agent/model abstractions | Live successful calls and source/config review; no direct-provider key workaround |
| Real store facts, input validation and useful failures | Existing schemas and validated adapters | Invalid ID/filter/date, missing item, empty results and transient/unavailable service tests; no fabricated success |
| Mobile/desktop/accessibility | Existing components, final audit pending | 320/375 px and desktop checks, keyboard-only send/retry/new-chat, labels/focus/live announcements and overflow |
| Secret handling | Server config/auth implementation present | Review tracked source/history, client import/bundle boundary and sanitized model/tool/error outputs; no actual secret values in documentation |
| Shopping search/categories/details | Slices 1–2 implemented | Actual categories → filtered products → follow-up “second one” → richer detail cards with existing page links and money/options |
| Shopping context/progress/result states | Implemented, needs final regression | Streaming and pending states; invalid category/product and API failure visible in same conversation |
| Background return admission | Slice 4 implemented | Real safe demo request receives confirmed workflow admission promptly while processing continues; status is truthful |
| Return side-effect retry safety | Existing ledger and uncertain-outcome handling | Fixture counts show completed notification/pre-authorization do not repeat; lost-response scenario stays uncertain rather than inventing completion |
| Shopping durable model/tool work and recovery | Slice 3 and workflow implementation | Interrupt/refresh in text and tool stages, resume original run/message without duplicate output/task; transient retry in actual Workflow runtime |
| Admin chat and starting prompts | PR #6 | Operational suggestion, follow-up, refresh/reconnect and expired-auth behavior |
| Admin support filters and metadata | PR #6 tools | From/to, status, priority, category, assignee and limit forwarded intact; real range/count displayed; unavailable distinct from empty |
| Admin returns filters/order/refund context | PR #6 tools | Range/status/decision/limit plus optional order and nullable refund; correct source currency handling |
| Admin stock filters/pagination | PR #6, analysis traversal new | Product IDs and true/false stock filters; multi-page completion/partial state with consistent filters |
| Admin sales/product context | PR #6, analysis interpretation new | Actual date range, optional product, totals/row coverage and category/product resolution |
| Read-only back office | PR #6 registry, must remain true | No admin return mutations/inventory writes; bash receives no API credentials or public shell capability |
| Admin durable model/tool retries | PR #6 plus new tools | Recheck auth on retries; replay fetch, Sandbox and memory steps correctly; completed operations not duplicated |
| Sandbox bash and visible feedback | **Slice 6 new** | Provider-confirmed remote command, running/failure/timeout/exit/log/truncation UI and no local/app-server command execution |
| Return-rate and low-stock analyses | **Slice 6 new** | Independent fixture oracle plus actual store demo; named products, source windows, defined metrics, currencies and coverage |
| File memory in same persistent environment | **Slice 7 new** | Same workspace lineage for bash and file; new chat reads committed preference after stop/resume and application restart |
| Mandatory preload and write capability | **Slice 7 new** | Application read before first model dispatch; legitimate empty/unavailable states and committed upsert acknowledgment |
| Current store data despite remembered context | **Slice 7 new** | Remember preference, then fresh operational fetch on later conversation; changed fixture data is reflected without overwriting preference |
| Public repository, setup and deployment | **Slice 8 new** | Anonymous GitHub access, clean clone/setup, readable env-name documentation, matching reviewed SHA and reviewer-accessible deployment |
| Courses, explanation and portal submission | Scott/program action | Three courses complete; explanation checklist practiced; repository submitted and result checked in portal |

## Slice 6 proof

### Targeted tests before integration

Use the existing Node test pattern and real contracts/adapters around controlled provider boundaries. Proposed focused files are `tests/admin-sandbox.test.mjs`, `admin-artifacts.test.mjs` and `admin-calculations.test.mjs`, plus changes to existing admin tools/results/flow/recovery tests where those behaviors already belong. Exact filenames may be combined if doing so improves ownership.

Required cases:

1. Auth failure denies artifact creation, command dispatch, output reads and status lookup; per-attempt recheck denies a retry after logout. A shopping request cannot reach the new registry. Status lookup cannot resolve another conversation's operation.
2. Source schemas reject malformed quantities/currency/ranges. Artifact bytes/digest/ownership match the fetched source, not model-supplied rows. Successful source fetch with failed staging remains a useful lookup but cannot claim a calculated answer.
3. Inventory traversal preserves false filters and product IDs; terminates at next=false; detects repeated page, duplicate conflict, page/byte cap and inconsistent metadata. Any saturated returns limit, including default 25, is partial/unknown unless authoritative completeness metadata proves otherwise. Missing inventory after a caller-supplied filter is not interpreted as known zero stock.
4. Known deterministic helper arithmetic: 2/20=10%, 3/10=30%, zero/missing denominator excluded, ratio above 100% preserved, rejected/pending excluded, repeated return IDs deduplicated and legitimate same-product lines summed. Check top-N-then-intersect separately from filter-then-rank. Reject a ratio across incompatible effective windows; schema-valid exploratory JSON is not a verified report.
5. Two different runs stage artifacts, then the generated command can read only the selected inputs through its command-specific identity/view. It cannot read other runs, old scratch or memory, or overwrite protected memory/receipts/input/helper files. No application credential/environment map is forwarded. No host shell implements the tool.
6. Provider command exit 0 with valid result, exit nonzero, launch failure, malformed JSON, timeout, remote still running after local abort, ambiguous launch and oversized output each produce the correct distinct state. Incremental collection is bounded before the SDK parser can accumulate an oversized or incomplete NDJSON record; assert raw byte limits across repeated reads, decoded caps, cleanup and useful output-limit state.
7. Queued/running status reflects a confirmed provider command, not just tool input. Polling is read-only and stops on terminal/unmount/logout. Reconnect does not relaunch. A lost terminal tool-output chunk is recovered from the exact turn/run/tool-call's trusted compact receipt into the same assistant message; committed memory and calculation cards survive reload. Old read-tool history remains valid. A maximum-size supported analysis fits canonical history and permits a follow-up; near-full conversations are denied before effects rather than losing completed work.
8. Pause a worker after its token check and before provider dispatch. An unresolved create/resume intent must prevent takeover. After safe takeover, an old pinned call cannot resume by name or stop the new session. Snapshot reconciliation matches the source session and file receipt after a lost stop response or after success before Redis acknowledgment. Exercise `Sw → S0 → Sv → S1`, lose the verification-stop response, and commit the exact current successor once using the durable read witness; never commit a stale original checkpoint.
9. Inject accepted-then-lost command/create/resume/stop responses and retryable statuses at the raw fetch boundary. Count outbound requests: one per effect intent despite SDK retries. Then discard the adapter/process after acceptance but before result persistence, redeliver the Workflow step with a new attempt token, and assert the consumed durable dispatch permission prevents a second send. Also crash after token grant before send and require uncertain/reconciliation rather than automatic resend. Two distinct intended identical commands still dispatch separately. Verify the public injected transport survives supported credential/session construction; if not, C1 cannot exit with that recipe.
10. Model requests two tools competing for remaining history capacity: serial execution/reservations allow only safe effects. Both lookup-then-save and save-then-lookup in one model response are tested before SDK batch emission. Accepted results are charged before each callback returns, the complete `onInputAvailable` phase charges all accepted valid inputs before execution (including replay and invalid-input handling), and insufficient room produces a useful budget error before an unsafe effect/result. Lookup-only turns keep their documented detail. Commit a save, then stream a later batch with oversized inputs/excess parts; finalization retains the trusted bounded save receipt/placeholder, drops unexecuted oversized parts, marks incomplete, and reload plus follow-up passes real history validation without a notice-only loss.
11. Repair a lost old receipt after the next user turn is reserved and again after its run is attached. Replace the existing assistant/tool placeholder without shifting message positions or changing the newer turn's frozen input; deduplicate repeated repairs. Resolve status with conversation + assistant + tool-call ID, including reused tool-call IDs across turns.
12. A maximum-size 20-row report gives the model only its bounded leading facts and explicit omissions; prose never invents unseen rows. Ask about row 17 and verify `getAnalysisResult` returns that verified historical row with source window. Current-data requests still refetch. Render a terminal card directly from canonical history with no prior poll; its disclosure fetches command output and an omitted row, handles a failed detail read, and never launches a command.

The calculation oracle must be manually checked data or independently implemented expected constants. A generated program agreeing with its own repeated arithmetic is insufficient.

### Live Slice 6 demonstrations

Add `scripts/smoke-admin-sandbox.mjs` or a similarly focused extension to `smoke-admin`; use the linked project and an isolated namespace. It should report sanitized pass/fail stages, not dump the environment.

- Use a known tiny fixture staged by application code and confirm the command runs through the actual Sandbox provider. Capture provider command/session references and expected result.
- Fetch actual sales/returns/inventory for a range with records. Ask the two required cross-tool questions and compare selected rows to a hand check. Preserve and state API limits, including a supported proxy if a true purchase cohort is impossible.
- Run a harmless nonzero command and a bounded timeout, then show their failure states and successful subsequent use of the workspace.
- Interrupt browser delivery while a command is active, reload and observe the same operation/card/result. It must not submit a new turn or start a new command to repair presentation.
- Repeat the normal successful path on the deployed Preview/Production runtime as appropriate. Isolated failure injection belongs to fixtures/Preview, not a hidden Production flag.

## Slice 7 proof

Add focused memory/lifecycle tests, and a live `scripts/smoke-admin-memory.mjs` probe using the same owner as computation.

| Scenario | Expected proof |
| --- | --- |
| First new workspace | Legitimate missing file becomes empty context; application read precedes first model dispatch. Lost accepted create response plus initial VM timeout before initialization recovers matching intent tag/initial session, atomically commits first checkpoint with Redis initialization, reopens legitimately empty and accepts first save without another create |
| Explicit save | Tool upserts one bounded entry, snapshot is created, and only then reports saved |
| Same operation replay | Same input yields recorded committed result; changed input under same ID is rejected |
| Preference correction | Same key replaces old text; subsequent turns do not re-inject obsolete context |
| New conversation | New conversation ID automatically loads committed file context before first model call |
| Logout/login and app restart | Workspace identity/lineage survives changing auth session and application process. Save, interrupt later preload with logout/timeout, then a new live admin initiates scoped read-only recovery and recalls memory; revoked run cannot dispatch or expose old outputs |
| Resume response lost before binding | Use recorded complete session baseline and expected parent to bind the unique new session, let it time out, verify exact successor and recall saved preference without resending the same intent |
| Stop/timeout/resume | Snapshot revision and file bytes survive; new VM session belongs to the same logical environment. Lose a later worker before stop intent/witness, allow provider timeout, verify exact successor against committed state and recall through the application |
| Two saves / save versus bash | Both distinct entries persist with increasing revisions; one operation cannot stop another's newer VM |
| Lost snapshot response | Outcome stays uncertain until reconciled; no false saved acknowledgment |
| Unchanged-memory stop response lost | After a committed save, preload or bash advances the checkpoint; reconcile exact successor with the same file digest/revision, then reopen and recall |
| Snapshot committed but result lost | Retry reads receipt/committed revision without applying the old write again |
| Missing/expired known snapshot | Unavailable, no empty getOrCreate replacement and no silent reset |
| Corrupt/oversized/unknown-version file | Useful unavailable state and protected original file; no silent overwrite |
| Memory/receipt capacity reached | Honest refusal without truncating old entries or losing deduplication receipts |
| Store data changes | Current API totals/stock update while remembered reporting preference remains context |
| Shared override across environments | Same override in Production and two Preview branches yields different workspace identities and coordination keys |

Canonical demo: “Remember that our weekly reports should use USD.” Confirm the committed save. Start New chat, ask for the preference and a report, then stop/resume the workspace and restart the app process and repeat. A source in a different currency stays labelled with its real currency; the preference cannot invent a conversion. Add a separate correction and prove the later conversation uses it.

## Meaningful regression and build sequence

After the relevant targeted tests pass, run the project's existing checks on the implementation head:

```bash
pnpm test
pnpm typecheck
pnpm build
git diff --check
```

Use the pinned pnpm version, or `npx --yes pnpm@12.18.0` if needed. Do not run production build against an active dev server writing the same `.next`; stop it or use an isolated checkout. Run `node --check` for changed smoke `.mjs` files. There is currently no lint script/configuration; report that fact instead of claiming a nonexistent check. Review client/server import boundaries and tracked files as part of static inspection.

Then run applicable existing smokes: shopping, catalog, recovery, Redis and admin. The return scripts have distinct modes: the live return smoke requires an explicitly assigned safe demo order; failure/effect counts use the isolated fixture harness. Do not invoke a return for an arbitrary historical order to obtain evidence. Keep the dev-only failure mechanism out of Production; use an isolated deployed fixture/Preview harness if deployed retry proof requires controlled rejection.

Record the actual results after each final change. The historical baseline's 443 passing tests are useful context but do not substitute for the new checks. Browser-only manual QA and unit-only verification each leave material boundaries unproven.

## Accessibility and storefront audit

At 320 px, 375 px and a desktop width, test both chats open/close, send, suggestions, long responses, tool cards, code output, failures, retry and New chat. Confirm the mobile composer remains reachable, scroll does not trap keyboard focus, images have useful alt text, product links work, code overflows inside its own region and controls remain labelled.

Use keyboard-only navigation through the header chat, message composer, product cards, log disclosure and retry/new-chat controls. Confirm visible focus and reasonable focus restoration. Use a screen reader or accessibility tree check for prompt labels, message roles and status announcements; do not repeatedly announce every polled log fragment. Check both light/dark styling where the starter exposes it.

Smoke storefront category/search/details, product quantity/options, cart add/change/remove and existing navigation. Test logged-out admin page redirect, direct API denial, login, logout during an active response and subsequent output gating. These are the assignment's existing behavior constraints, not a request for a new authentication product.

## Review and release gates

Each feature PR needs review against this package and the current source, with special attention to retries, uncertain commands, snapshot commit, concurrent saves and stream/history compatibility. Keep implementation ownership separate from independent review. Resolve important/blocking findings and run affected checks before merging.

Final release evidence must include:

1. Public repository access verified without an authenticated GitHub session; no secret-bearing source/history/fixtures introduced. Keep `.env.local`, `.vercel` and workflow build state ignored.
2. README/setup describes the selected supported Node runtime, pinned pnpm, install/run/link/env pull commands, server-only environment **names**, local OIDC refresh, all supported checks and Sandbox lifecycle limitations.
3. `docs/ARCH-store-agents.md` describes current source: two separate agents, Gateway, workflow/return boundaries, read-only admin tools, command/artifact handling, same-environment file memory, replay and recovery. Remove stale claims that the admin routes are stubs or that plans are current architecture authority.
4. Production deployment is READY and linked to the reviewed final Git SHA. Verify the actual target/domain after any access policy change; do not rely on a stale Preview URL or an owner's authenticated browser.
5. Before widening access, record evidence for B8 that the connected return services are an isolated authorized demo target; an assigned smoke order alone does not establish that backend boundary. If the target cannot be verified, keep it constrained and flag the exact decision instead of silently exposing real-order mutation. Then prove a reviewer can reach the storefront and use the provided admin access flow. Resolve Vercel-level protection while retaining application checks and keeping credential values private.
6. Clean-clone install/typecheck/build and the documented local setup work with the required privately supplied project environment. Sanity-check a fresh conversation and memory recall on the final deployed runtime.
7. Record known limits plainly: period proxy versus cohort return rate, source pagination/caps, shared store-wide memory, snapshot-based durability, bounded operation/output/receipt capacities and rollback compatibility.

## Explanation and submission checklist

Scott should be able to answer, using this code and its evidence:

- How does an AI SDK tool turn a model request into an actual store API call, and how do AI Elements render it?
- Why are shopping/admin tool registries and conversations separate, and where are protected operations authorized?
- What does AI Gateway do, and how do local versus deployed credentials work without exposing them?
- Which functions are durable workflow steps? What retries, and what must be reconciled instead of repeated?
- How does refresh reconnect to an existing run rather than start another response?
- How does a return avoid repeating completed notification/pre-authorization actions? What happens after a lost response?
- Why are calculations run in Vercel Sandbox, how are real data files staged, and how can a reviewer reproduce one result?
- What exactly does the return-rate number mean? Where do coverage, dates, cents and source currencies enter the answer?
- What is the difference between conversation history and persistent memory? Where is the file, when is it read, and what makes a saved acknowledgment durable?
- What happens on timeout, stop/resume, concurrent writes, a missing snapshot and app deployment rollback?

Complete the Builders Guide to the AI SDK, Workflow Foundations and Vercel Sandbox Academy courses. Check the certification portal/program communications for any personal due date or AI-assistance rule not included in the pasted brief; this plan does not invent either policy. Be ready to explain and defend the implementation even if AI assisted the coding.

Submit the public GitHub repository from the assigned project page after all gates pass. Check the certification page or My Certifications for the result. Record a rejection or requested revision as new concrete work; never represent submission or a successful Vercel deployment as an issued certification.
