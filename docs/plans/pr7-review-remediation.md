# PR #7 review remediation plan

**Approved implementation plan.** Baseline `6197885aafc292061194c8537b80aecbc6d9f4de`: 604 tests, typecheck and build passed. Three independent fresh reviews produced the 12 work items below. Architect reviewed the amended plan as CLEAR and Critic approved it. The controlling addendum below supersedes conflicting details in the original work items. Scope excludes new dependencies, merge and Production changes.

## RALPLAN-DR and ADR

**Principles.** Require evidence before settling an effect. Preserve admitted context across redelivery. Expose uncertainty where evidence ends. Keep persisted records and client contracts readable.

**Decision drivers.** First, prevent an ambiguous Sandbox request from corrupting shared memory lineage. Second, make reported figures and operation status defensible. Third, preserve the approved 429 retry policy and existing interfaces.

**Options.** Suppress the entire verified top-seller ranking when any sales group conflicts, or derive rank bounds and publish only positions invariant across all observed alternatives. Suppression is simple and auditable. Bounds preserve useful ranks below some conflicts but require precise tie and cutoff semantics. For Sandbox recovery, use request-bound evidence after an ambiguous replacement. Parent and position can identify plausible lineage, but the delayed-two-attempt probe demonstrates why they cannot establish request identity.

**ADR.** Choose conservative recovery and whole-ranking suppression. An unresolved replacement can keep the workspace unavailable, and even a below-cutoff conflict can suppress the ranking. Existing records stay readable. Revisit either tradeoff only with provider attempt correlation or an approved ranking contract.

## Sequence and ownership

### A. Sandbox and status

1. **Name-dispatch recovery.** In `admin-sandbox.ts` and `admin-workspace-store.ts`, classify durable evidence before candidate binding or takeover. A validated success acknowledgment binds the exact returned session under the current grant. A fully read, durably recorded 429 preserves the approved three-dispatch batch, absolute numeric cooldown and pre-retry lineage recheck. A replacement that may have been sent and lacks either outcome retains the original claim, pending write and checkpoint. Require evidence tied to that replacement or matching durable proof it never sent. With proven-unsent evidence, restore the validated prior 429 and its deadline. Interpret existing `retry`, `prior`, effect and unsent tokens conservatively, including batch rollover. Preserve exact-lineage recovery for a demonstrably single pre-429 lost request, including supported legacy lineage records. Leave ambiguous or inconsistent legacy state intact. Test direct acknowledgment, complete versus truncated 429, cooldown across workers, third dispatch, unsent restoration, single-request recovery and two delayed successors. Assert zero further name-based actions or claim rotation while replacement ambiguity persists.

2. **Queued and missing receipts.** Extend the existing receipt CAS in `admin-sandbox.ts` to cover blocked admission, recovery exceptions and wait expiry. Compare workspace, receipt and exact owned operation ID and input digest. Insert or settle the exiting caller’s terminal failed receipt only when admission evidence proves it never dispatched. A concurrent admission forces a reread. Preserve the original ambiguous claim and its receipt. In the operations route, keep `{ operation, analysis }` and use the existing lifecycle header. A present receipt determines lifecycle. After a successful missing-receipt read, use the exact owned turn’s starting/running versus completed/failed state. Keep read failures retryable. In `admin-command-result.tsx`, stop automatic polling at terminal and offer a manual check for late evidence. Test quarantine, queued takeover failure, active and terminal null receipts, concurrent admission, late repair and unchanged auth/scope behavior.

3. **Log collection.** Track collection failure separately from actual raw or retained byte overflow. Check the exact pinned command before cleanup. Kill only when required and the command is confirmed live. Preserve uncertainty and defer cleanup if terminal state cannot be confirmed. A log outage fails truthfully even with exit zero, with bounded partial logs and no parsed report. Test HTTP 503, genuine overflow and a healthy zero exit, plus live and unconfirmed command states.

### B. Conversation and memory

4. **Truncated completion.** In `admin-completion.ts`, require a successful owned-ledger read before finalizing EOF with a missing reserved operation result. Keep the same active turn retryable on outage. A successful empty read leaves an in-place repairable slot. Recover matching receipts and advance the memory revision floor before another turn can admit. Test EOF after a committed save with the ledger down, restored and successfully empty, plus the existing timeout behavior.

5. **Pinned prompt.** In `admin-agent.ts`, use the admitted preload for step zero and its redelivery. In `admin-session.ts` and `admin-tools.ts`, persist optional private, run-bound memory after a confirmed save. Accept refresh text only at the confirmed revision, otherwise record unavailability for that revision. Later steps use this run’s update or the preload. Keep the shared cache for future admissions. Test the actual first Gateway prompt during a delayed prior-run refresh, followed by a same-run save and next model step.

6. **Credential guard.** Share one server-only predicate across input retention and save admission. Cover configured Sandbox credentials, including `VERCEL_TOKEN` and available OIDC values, alongside existing checks. With synthetic credentials in the key or text, assert redacted retention, no save dispatch and no leaked value in the result.

7. **Replay redaction.** In `admin-http.ts`, reset tool-input identity on model-step boundaries and clear it when each input settles. Blank `saveMemory` and orphan deltas, preserve one output frame per raw chunk and apply cursor slicing afterward. Test reused call IDs with a missing start on initial delivery and reconnect, including a normal non-memory input.

### C. Analysis and presentation

8. **Return windows.** Share strict calendar and offset-ISO validation between artifact preparation and the Sandbox helper. Compare normalized instants with full fractional precision and inclusive bounds. Preserve date-only UTC `00:00:00` through `23:59:59.999` semantics. Validate actual response windows and `createdAt`. Invalid or out-of-window rows contribute no units. For affected eligible products, return null numerator and rate with explicit partial coverage. Invalid bounds make the report unavailable. Test malformed dates, offset equality, reversed bounds, exact endpoints and sub-millisecond values on either side.

9. **Conflicting sales.** In the helper, emit zero verified top-seller rows and explain partial coverage when any sales group contains conflicting observations. Preserve exact duplicate deduplication. Test A=100/90 versus B=10 at `topN=1`, a conflict below the cutoff and a conflict-free ranking.

10. **Inventory prefix.** In `admin-artifacts.ts` and `admin-analysis.ts`, validate page identity and pagination consistency before accepting its metadata or rows. Stop at the first bad page, retain a valid prefix as partial, and make an invalid first page unavailable. Test a repeated page whose unique product has unknown stock, plus valid traversal, filter preservation and existing caps.

11. **Artifact notice.** Claim omitted rows are available in the workspace only after confirmed staging and only when rows were omitted. Test a failed four-row upload with a usable preview, `artifactUnavailable` and no handle.

12. **Pagination focus.** Keep Previous and Next mounted through loading, error and final page. Expose disabled state and guard activation. Keep focus on transient loading or error. When Next becomes unavailable after a successful last-page load, move focus to the page heading. Verify Enter and Tab in a browser.

## Pre-mortem and acceptance

- **A delayed replacement advances the pointer after takeover.** Assert transport sends, claim generation and pending-write retention with a two-worker fault fixture.
- **A late receipt or prior worker poisons the next prompt.** Combine EOF recovery, revision-floor and captured-prompt assertions.
- **An empty result looks like verified absence.** Assert explicit coverage and availability language in helper output, historical responses and rendered cards.

Implement A before B’s recovery integration. Land C’s helper, additive coverage schema and UI changes together. Preserve existing artifact and report readers, historical inventory inputs, owned lookup keys and cursor offsets. Each area owner adds the regressions above. The PR owner runs targeted unit and integration tests, then `pnpm test`, `pnpm typecheck`, `pnpm build`, helper syntax and `git diff --check`. Verify polling and pagination in a fixture browser, and run a fixture-backed isolated Development Workflow smoke for save, reconnect and recall with sanitized effect counts.

Stop when all 12 regressions pass on the same implementation SHA, legacy fixtures remain readable, and the evidence shows neither duplicate dispatch nor unsupported verified output.

## Controlling addendum

This addendum changes only conflicting behavior in the original plan. All 12 work items, acceptance tests, pre-mortems and scope limits carry forward. Review order is Architect, then Critic.

**Sandbox recovery and receipts.** For create and resume, classify the current attempt and grant before trusting a stored session, binding a candidate or rotating the claim. A durable, validated acknowledgment binds its exact attempt. A complete, durably recorded 429 retains the approved three-dispatch batch, numeric cooldown, lineage checks and accepted uncertainty. Matching durable unsent proof restores the prior 429 and original deadline. Otherwise, an ambiguous replacement holds the claim, generation, checkpoint and pending write indefinitely if needed, including at rollover and with unproven legacy metadata. Preserve demonstrably single-request recovery with exact lineage. On caller exit, atomically fail only the exact owned receipt with positive evidence of non-admission. A matching active claim takes precedence over `queued`. After successful reads, project a legacy queued receipt on a terminal turn without a matching claim as uncertain, stop automatic polling and offer a manual check. Preserve the ledger, JSON shape and lifecycle header. For missing receipts, use the exact owned turn lifecycle.

**Completion and prompts.** Missing-tail EOF with a missing reserved result keeps the turn active during a ledger outage. A successful empty read leaves a repairable slot. Accept a matching saved receipt and advance the revision floor atomically. Step zero and redelivery use the pinned preload. Later steps use the latest confirmed same-run correction monotonically. A newer foreign revision can refresh the shared cache for future admissions. The current run records unavailability at its confirmed revision.

**Inventory and reports.** Set optional `sourceMetadata.validatedPrefix: true` only after validating every retained page. An invalid first page yields no artifact. A later bad page is omitted with partial coverage and the valid prefix retained. The helper revalidates metadata regardless of the flag. For legacy inconsistent pagination without the flag, expose all stock as unavailable with partial coverage. Sales ranks can remain when sales evidence supports them. Emit no low-stock findings. Preserve legacy artifact bytes and digests. Strict schemas accept the optional field and both helper versions. Stored `@1` reports remain readable through history, previews and paging without recalculation. New reports suppress the entire ranking on any sales conflict.

## Required test union

- **Dispatch:** valid acknowledgment, stale or mismatched proof, lost proof CAS acknowledgment with matching readback versus absent proof, proven-unsent restoration, single-request recovery, delayed successors, complete and truncated 429, fake-clock early wake, numeric `Retry-After`, caps, budget, cross-worker cooldown and rollover.
- **Receipts and memory:** quarantine, takeover failure, concurrent admission, active and terminal missing receipts, stale queued with and without matching claim, late/manual repair, auth/scope, failed/empty/restored EOF ledger, timeout, revision floor, actual first Gateway prompt and redelivery during a prior-run refresh, exact same-run correction and newer foreign revision.
- **Security, reporting and UI:** synthetic credential retention/write rejection, orphan replay deltas and cursor stability, log 503 versus overflow across command states, malformed/out-of-window/offset/fractional/reversed timestamps, sales conflict above and below cutoff, exact duplicates, clean rankings, legacy and validated-prefix manifests with a bad-page-only product, invalid first page, traversal filters and caps, `@1` playback and paging, and failed staging with omitted rows.

Completion still requires the full offline checks, fixture-browser keyboard focus and polling tests, and a fixture-backed isolated Development Workflow smoke for save, reconnect and recall on the same implementation SHA.

## Delivery

Implement on PR #7, preserve existing source bytes and historical readers, run the required checks, record actual evidence in `docs/sandbox-runtime-evidence.md`, then commit and push. Verify the connected Preview is READY for the pushed SHA. Leave the PR open and unmerged.

## Implementation review edge cases

Independent implementation review identified additional cases within the same work items. Before delivery:

- Persist sensitive-input rejection for the exact admitted call and digest across credential rotation. If execution first recognizes sensitive input, redact the retained record before returning its failed result.
- Validate the provider's command and session IDs on both initial exit lookup and wait results. A wrapper's requested session is insufficient evidence. Unconfirmed identity permits neither kill nor cleanup.
- Bound unsuccessful log response bodies separately from successful raw log output. An oversized HTTP error remains a collection failure, without claiming command output was truncated.
- Read the pinned command after a log failure even when its session has already stopped. Settle known exit evidence truthfully; kill only a confirmed live command.
- Require eligible return rows to carry a complete offset timestamp. Date-only values remain valid window bounds, but do not establish an observation instant. Stored historical reports remain unchanged.
- Permit an unavailable same-run correction to become loaded at the same exact confirmed revision after a lost CAS acknowledgment. Preserve loaded context against later unavailable or older observations.
- Show report pagination only for report results, preserve its controls during transient reads, and move final-page focus only while Next still owns focus. A user who tabs away keeps their chosen focus.

Follow-up review also requires redacting an earlier retained save result in the same CAS as its now-sensitive input, while preserving confirmed status and revision. Result recording must independently apply the current durable redaction within its CAS and return the retained value, including when an earlier save worker resumes after a redelivery. Timeout completion preserves validated, exact-owned, confirmed redacted receipts and their revision floor. A stopped session with healthy logs may recover its exact successor without requiring an unavailable command exit; its calculation remains terminal and uncertain. Mount pagination only after historical report data or an explicit validated continuation establishes it, then retain the controls through later page loads and failures. Failed requests with no historical report or continuation have no pagination tab stops; an oversized first row must still allow access to later readable rows.

Exact owned confirmed save evidence must supersede a redelivery rejection in either result-arrival order. Canonical projection must sanitize legacy retained results, including during timeout recovery. A matching late ledger save can repair a redacted rejection while preserving redaction and advancing its revision floor. Add regressions for these cases and rerun the required checks and both independent review lanes before pushing.
