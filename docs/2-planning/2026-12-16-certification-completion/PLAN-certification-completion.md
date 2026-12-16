---
id: PLAN-certification-completion
type: PLAN
created: 2026-12-16
updated: 2026-12-16
---

# Complete Store Agents certification: Sandbox, memory, and submission

## Outcome

Finish the Store Agents assignment by extending the existing application with inspectable Sandbox calculations, persistent employee memory in that same environment, and a demonstrably working, reviewable deployment. Preserve the shopping agent, background returns, storefront, and protected read-only admin tools.

In plain language: **the employee assistant must calculate from actual store records, remember useful business context next time, and show enough evidence that a reviewer can trust both behaviors.** The customer assistant is already implemented and needs regression verification rather than a replacement.

This package was authored using the **intense** branch of `$create-plan`. The proposal and discovery baseline below are historical. Implementation evidence and remaining release gates are recorded in the execution log and [runtime evidence](../../sandbox-runtime-evidence.md); the proposal itself is not proof that a feature works.

## Baseline and sources of authority

- Requirements: [assignment checklist](../../ASSIGNMENT.md), derived from the brief supplied in this conversation. The brief specifies behavior, not grading weights, a pass percentage, a submission deadline, or private reviewer tests.
- Existing sequencing: [Store Agents slices](../../plans/store-agents-slices.md), especially Slices 6–8. This package elaborates those remaining slices; it does not reopen Slices 1–5 wholesale.
- Source baseline: `67104c23c4e818aafac81d6aced66cbbf9f4c0f6`, branch `tenex/durable-admin-chat`, [PR #6](https://github.com/scotttenex/vercel-agent-foundations-certification/pull/6). PR #6 is open. Its Vercel checks succeeded at discovery; that is build/deployment evidence, not live acceptance evidence for this plan.
- The [codebase map](codebase-map.md) distinguishes current code from proposed files. No `ARCH-*` document exists in the inspected repository. Code and verified behavior remain current truth until C6 creates architecture documentation from the implementation.
- Evidence labels throughout: **Source-verified** means inspected source/types; **Provider-verified** means a read-only provider response; **Runtime-tested** requires a recorded execution; **Proposed** means an implementation decision to prove; **Unknown** means not yet established. Provider documentation is evidence of a supported contract, not proof that this project's credentials and runtime exercise it successfully.

## Discovery findings before implementation

**No blocker prevents completing this plan.** These execution and submission gates remain visible in [infrastructure and blockers](infrastructure-and-blockers.md#discovery-and-unblock-register):

1. **PR #6 must land before the feature branches start from `main`.** Its protected admin workflow is the base for the remaining work.
2. **The GitHub repository is private.** That directly conflicts with the public repository submission requirement; make it public after the final source and secret review.
3. **Vercel reports SSO protection on deployment domains.** Anonymous reviewer access has not been demonstrated. Arrange a supported reviewer-access route and prove it without a signed-in Vercel browser before submitting.
4. **The project uses Node `26.x`; `.nvmrc` and setup instructions specify Node 24.** Reconcile the declared runtime and validate on the selected supported LTS version. This discrepancy is not evidence that the current build is broken.
5. **Persistent Sandbox execution is not proven for this application.** The project lists an old stopped non-persistent probe, and installed SDK 5.2.0 supports named persistence. C1 must prove save/stop/resume, credentials, concurrency, and output bounds before building the memory promise around them. An actual access or quota failure becomes a concrete Scott-owned blocker then; do not invent one now.
6. **Before widening reviewer access, verify the assigned return API's demo isolation/effect scope.** Current return code validates the conversation and order eligibility rather than shopper order ownership. B8 records the evidence gate and the smallest fallback; it does not automatically add a new customer-account system to this POC.

Scott's eventual account-level actions are repository visibility, any reviewer-access policy decision that requires an owner, and completing/checking Academy coursework and submission. Engineering can perform ordinary setup, development, tests, and probes within the already authorized project. Never ask Scott to paste secret values into chat.

## Reading map and contract ownership

Read this document first, then the notes needed for a checkpoint. The owner is the document, not a second implementation team.

| Material concern | Authoritative note | What it owns |
| --- | --- | --- |
| Existing behavior, module boundaries, tests, extension seams | [Codebase map](codebase-map.md) | Current implementation facts and missing boundaries |
| Calculation questions, source data, artifacts, bash contract, result UI | [Sandbox computation](sandbox-computation.md) | Slice 6 behavior, formulas, coverage, execution feedback, replay integration |
| Environment identity, serialized access, file memory, commit and recovery | [Sandbox lifecycle and memory](sandbox-lifecycle-memory.md) | Shared lifecycle for Slices 6 and 7; sole authority for persistence/concurrency |
| Project access, runtime, environment names, costs, deployment dependencies, blockers | [Infrastructure and blockers](infrastructure-and-blockers.md) | Operational setup and actual versus unproven gates |
| Assignment coverage, test fixtures, demos, review, release and submission | [Verification and submission](verification-and-submission.md) | Evidence needed to call each checkpoint complete |

The eight concern families are covered deliberately: product and product surfaces belong to computation/memory; domain and specialized arithmetic belong to computation; system contracts and persistence belong to lifecycle/memory; current state belongs to the map; infrastructure and delivery have their own notes. A new service, generic agent framework, Terraform stack, or redesigned storefront is unnecessary.

## Recommended shape

Use the **already installed `@vercel/sandbox`** and the existing managed Redis. One named, persistent **store workspace per environment namespace** serves both calculation and memory. Sandbox files hold the actual memory and calculation inputs; Redis holds coordination, operation references, and existing chat history. Redis does not replace the required memory file.

Keep Vercel Sandbox calls in authenticated durable server steps. Extend the existing admin tool registry, UI-message contracts, history validation and completion parser together. Keep the shopping registry unchanged. Application code loads memory before the first model call of each new admin conversation; the model is not responsible for remembering to request it.

```mermaid
flowchart LR
    U[Employee chat] --> A[Existing protected admin workflow]
    A --> D[Read-only store API helpers]
    D --> F[Validated calculation files]
    A --> W[Named persistent admin workspace]
    F --> W
    W --> B[Bash calculation and visible results]
    W --> M[Persistent memory file]
    M --> I[Application preload on new conversation]
    I --> A
    R[Existing Redis] --> C[Coordination and operation references]
    C --> W
    S[Shopping chat] --> T[Existing shopping tools only]
```

## Ordered implementation checkpoints

Checkpoints preserve the original Slice 6 → Slice 7 → Slice 8 order. Each significant step is a **local Linear Issue candidate**, pending Scott's acceptance of the project proposal below. Do not fabricate issue URLs. Small changes should land together when splitting them would create a half-working contract.

### C0 — Establish the implementation base

- **C0.1:** Recheck PR #6's exact head, review conclusions and deployment checks; merge through the normal repository process when authorized, then branch from updated `main`. If PR #6 changes after this source baseline, update the map and re-evaluate affected seams.
- **C0.2:** Record the linked project/team, runtime selection, environment variable names and effective namespaces. Refresh local OIDC privately if needed. Resolve the runtime mismatch described in the infrastructure note without upgrading unrelated packages.
- **C0.3:** Read current Sandbox types and official references. Keep the lockfile and installed versions; request a dependency change only if a documented required capability is actually absent.

**Exit:** a reproducible source/runtime baseline and no unresolved access/configuration rejection that prevents C1. Submission-only visibility and reviewer-access gates can remain scheduled for C6.

### C1 — Prove the shared Sandbox lifecycle before feature work

- **C1.1:** Run the bounded live probe matrix in the lifecycle note in an isolated Development namespace. Establish named create/get, a real generated calculation, file write/read, stop/snapshot, fresh-session resume and a fresh application process reconnect.
- **C1.2:** Prove pinned sessions, recorded intents, **one-shot durable dispatch permission plus single-send transport despite SDK retries/redelivery**, write/verification snapshot lineage and file-receipt checks, and environment/branch isolation even with a shared fixture override. Include paused/delayed workers, two processes and retention. Do not substitute a saved name/ID for proof.
- **C1.3:** Prove that computation cannot overwrite the protected memory/receipt files and that credentials are absent from the VM. Confirm command cancellation semantics and bounded output collection. Capture actual API outcomes, not assumptions from method names.
- **C1.4:** Record SDK/API recipes, sanitized evidence and exact limits in the implementation PR. If required persistence, permissions or acknowledgment semantics fail, stop that dependent feature and report the first rejecting boundary and owner. Complete independent data-contract work while an account blocker is being resolved.

**Exit:** the selected lifecycle is demonstrated, affordable for a POC, and documented with no hidden fallback to local shell or database-only memory. Expected size: one small proof/integration PR or the first clearly separated commit of Slice 6.

### C2 — Slice 6: deliver traceable calculation inputs

- **C2.1:** Extend existing admin read tools to stage sanitized, schema-validated data artifacts from their real results. Preserve existing filters, errors and metadata. Keep artifact handles server-controlled and owned by the current conversation/turn; do not let the model fabricate numeric input records.
- **C2.2:** Implement the artifact envelope and fixed input limits from the computation note, including source window, fetch time, money unit, currency, count and pagination/coverage. Keep existing successful read-only tools useful if artifact staging fails.
- **C2.3:** Support paginated inventory assembly without losing filters or silently dropping duplicates. Record capped returns and any missing join/product/currency information. Select a demonstrable window from actual returned records; do not assume that the current month contains fixtures.
- **C2.4:** Build the two versioned deterministic report helpers and independent expected fixtures before integrating bash. Cover mismatched effective windows, any saturated limit, zero denominators, duplicate lines, pending/rejected returns, mixed/missing currencies, missing/filtered stock and partial coverage. Helpers execute in Sandbox; arbitrary generated output does not earn verified-report status.

**Exit:** source-backed inputs can be inspected and reproduced in the shared workspace. No model-authored values are accepted as a substitute for fetched records. C2 and C3 should ship as one complete Slice 6 PR if C2 alone would expose an unusable surface.

### C3 — Slice 6: execute bash and explain results in chat

- **C3.1:** Add admin-only `bash` input/output schemas, durable execution and bounded feedback using the lifecycle owner. Execute generated scripts in Vercel Sandbox against staged artifacts; retain command IDs and reconcile uncertain execution instead of blindly rerunning it.
- **C3.2:** Update every registry-dependent path atomically, including the small read-only `getAnalysisResult` tool for omitted historical report rows. Recover exact terminal receipts into in-place assistant placeholders even after terminalization; freeze admission history so late repair cannot alter the next run. Serialize admin tools, account for accepted inputs during the complete public input-lifecycle phase and results before SDK batch emission, reserve capacity before effects, and retain trusted operation parts if later raw chunks overflow. Test maximum-size reports/follow-ups and late receipts. Remove the computation-unavailable instruction only when connected.
- **C3.3:** Show queued/running/completed/failed/uncertain activity, escaped command text, bounded stdout/stderr, terminal detail disclosure, exit status, truncation and source coverage in the same responsive AI Elements conversation. Reconnect to existing work using the current transport; never resubmit to recover a display.
- **C3.4:** Demonstrate highest return-rate **proxies** and low-stock top sellers using the definitions in the computation note. Have the assistant cite names, actual windows, units and limits; use the Sandbox for derived arithmetic and joins.
- **C3.5:** Run fixture, authorization, retry/recovery, typecheck and build checks; complete live local and deployed Slice 6 demos. Keep shopping and read-only admin behavior working.

**Exit:** both required cross-tool questions work with reproducible calculations and truthful coverage; timeout/nonzero/unknown outcomes are visible. No command runs on the application server or developer computer.

### C4 — Slice 7: persist and recall employee memory

- **C4.1:** Implement the bounded, versioned memory file and deterministic `saveMemory` tool using the already proven workspace owner. Commit atomic file changes and operation IDs through a completed snapshot before returning `saved`.
- **C4.2:** Add mandatory application preload at conversation initialization in the durable workflow. Read once per conversation before its first model call, distinguish empty from unavailable, checkpoint the result and supply it as lower-priority business context.
- **C4.3:** Define preference correction/upsert behavior, explicit employee intent, overflow and schema-version failures. Save neither credentials nor a cache of operational totals. Fresh operational answers still use the store tools.
- **C4.4:** Update tool contracts, completion/history replay and a concise saved/unavailable/uncertain UI. Exercise replay after a write commits but before the workflow checkpoints its result.
- **C4.5:** Prove recall in a new conversation, after logout/login, after stop/resume and after an application process restart. Run concurrent-save, save-versus-bash and failed-snapshot tests. An unavailable or corrupted workspace must not silently become a fresh empty one.

**Exit:** a saved business preference survives the demonstrated lifecycle and affects a later answer; current stock/sales are independently refreshed. No lost concurrent writes or false save acknowledgment in the tested failure windows.

### C5 — Slice 8: qualify the complete assignment

- **C5.1:** Execute the full requirement-to-proof matrix and all existing meaningful regressions. Add only tests that protect changed behavior or a required failure boundary. The current project has no lint script; do not claim lint passed or add a new dependency merely to create that claim.
- **C5.2:** Verify narrow/mobile and desktop presentation, keyboard operation, labels, focus, live status announcements, overflow and reconnect behavior for both assistants. Smoke home/search/categories/product/cart and admin login/logout.
- **C5.3:** Exercise durable shopping refresh, return-step failure without duplicate completed effects, durable admin model/tool retries, Sandbox timeout/recovery and memory lifecycle on the deployed runtime. Use assigned demo data; keep logs sanitized.
- **C5.4:** Independent code/architecture review of each feature PR, then a final requirement coverage review. Resolve material findings and rerun affected checks on the reviewed head. Record gaps honestly rather than marking a whole slice complete from passing helper tests.

**Exit:** every applicable requirement has fresh code/test/demo evidence or an explicit blocker. Remaining owner actions are identified before release.

### C6 — Release, explain and submit

- **C6.1:** Rewrite stale README/assignment implementation maps and setup instructions from the shipped code. Create `docs/ARCH-store-agents.md` covering current workflow boundaries, recovery, Sandbox lifecycle, calculation definitions and memory ownership; remove wording that treats a proposal as implementation authority.
- **C6.2:** Finish source/history/client-output secret review and the assigned demo-backend evidence gate B8, then make the repository public as required. Establish reviewer access without sharing credential values in chat/docs. Keep `/admin` authentication intact.
- **C6.3:** Merge reviewed feature work through the connected repository; verify the final Production deployment's Git SHA, ready state and demos. Run a clean-clone setup check against the public instructions. Keep a known-good deployment reference and document the rollback limits for persistent files.
- **C6.4:** Confirm the three Academy courses are complete, prepare the explanation checklist and submit the repository from the certification portal. Record the submission and later result; certification is not issued merely because a deployment is green.

**Exit:** public source and usable deployment match the reviewed commit, setup works, coursework and portal submission are complete, and architecture docs describe what actually shipped. This is the stop condition for the remaining implementation work; the reviewer decides the certification result.

## Scope, sequencing and estimates

Prefer three reviewable feature/release slices matching the existing plan, with a bounded C1 proof before committing to persistence. C2/C3 share one Slice 6 contract and may be implemented/reviewed together; C4 depends on its shared lifecycle. Documentation and fixture preparation can proceed while access issues are being resolved, but memory must not ship on an unproven lifecycle.

| Work | Focused engineering estimate | Main uncertainty |
| --- | --- | --- |
| C0–C1: base and lifecycle proof | 2–4 hours | Project credentials, snapshot completion, command/concurrency semantics |
| C2–C3: Slice 6 | 7–11 hours | Real data coverage, generated calculation and replay integration |
| C4: Slice 7 | 6–10 hours | Interrupted persistence and concurrent saves |
| C5–C6: qualify and prepare submission | 5–9 hours | Deployed demos, review fixes, account-level release actions |
| Total | **20–34 focused hours** | Excludes coursework, waiting on account/provider access and reviewer turnaround |

These are planning ranges, not a promised completion date. Reserve additional review time if the lifecycle probe rejects the proposed recipe. The pasted brief supplies no completion deadline; Scott should check the certification portal/program communications for account-specific timing rather than infer a deadline from this estimate.

## Proposed Linear altitude

Recommend **one Project: “Complete Vercel Agent Foundations certification”**, with Issues for C0/C1 preflight, C2/C3 Sandbox analysis, C4 memory, C5 end-to-end qualification and C6 submission. Do not create an Initiative for one application. Read-only searches for `Vercel` and `certification` found no matching certification Project; the unrelated Vercel spike is not a suitable owner.

No Linear resources have been created or linked. After Scott accepts the proposal, create/reuse the Project, link this canonical Plan, and replace candidate ownership with stable Issue links without copying mutable Issue status into this file.

## Decision and execution log

| Date | Evidence or decision | Consequence |
| --- | --- | --- |
| 2026-12-16 | Comprehensive `$create-plan` request; intense branch selected | Planning package only, with map, owned notes and independent hostile review |
| 2026-12-16 | PR #6 exact head and project configuration inspected | Base remains PR #6 until it lands; no merge performed while planning |
| 2026-12-16 | Installed SDK 5.2.0 and current persistence documentation support named sandboxes | Prefer native persistence over a new snapshot-management subsystem; prove it at C1 |
| 2026-12-16 | Existing repo uses managed Redis and has no `ARCH-*` or Terraform files | Reuse Redis coordination; no new storage service; architecture closeout at C6 |
| 2026-12-16 | Independent hostile review approved the complete package against `67104c2`; no unresolved blocker or important planning findings | Planning review gate cleared; C1 live proof and account/release gates remain execution work, not claimed results |
| 2026-12-16 | `tenex plan validate PLAN-certification-completion` passed with no diagnostics; 63 local file links resolve and document checks pass | Package validated locally; no app test, runtime proof or implementation completion is claimed by these documentation checks |
| 2026-12-16 | User requested implementation on a new PR; PR #6 exact head passed checks and landed as `066c9fb` | C0 base established; feature branch `tenex/sandbox-analysis-memory` created from updated `main` |
| 2026-12-16 | Local frozen-lockfile install and project Node 24 alignment; live lifecycle probes cover named persistence, process restart, two processes, lost create/resume/stop responses, deadlines and output bounds | C1 recipe proven within the recorded matrix; destructive/catastrophic provider failures remain fault-test evidence, not live claims |
| 2026-12-16 | Source artifacts, two versioned Sandbox reports, command/status cards, durable operation repair, protected file memory and mandatory private preload implemented | C2–C4 code delivered together because calculation and memory share one lifecycle and canonical replay contract; no new package or storage service |
| 2026-12-16 | 525 automated tests, typecheck and production build pass; real admin/catalog/recovery probes and both report/new-conversation-memory demos pass; independent integration and lifecycle reviews approve after fixes | C5 has local/runtime evidence; exact feature deployment qualification is recorded separately in the PR rather than inferred from these checks |
| 2026-12-16 | README/setup/assignment maps updated and `docs/ARCH-store-agents.md` created; primary Production home returned anonymous 200 while alternate alias requires Vercel authentication | C6 documentation prepared; source publicity, demo-return scope, final Production SHA/demos, coursework and portal submission remain explicit release gates |
| 2026-12-16 | Known-value source scan found no active credential in current source; the current admin password occurs in older starter history | Keep the repository private for this PR; rotate the server-side password and redeploy before publication. Do not expose the value or rewrite history as part of feature delivery |
| 2026-12-16 | [PR #7](https://github.com/scotttenex/vercel-agent-foundations-certification/pull/7) opened against `main`; clean checkout `6e2f9d3` passed frozen install, typecheck and sixteen focused tests | Implementation is available for review. Next resumable work is final review/Production qualification and the remaining C6 account/release gates, not automatic merge or certification submission |
