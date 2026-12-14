# Slice 3: PR #4 recovery review fixes

## Goal

Resolve the seven PR #4 findings while preserving cookie ownership, Redis atomicity, stable message/run identity, and the existing storefront. PR #3 is merged into main. Keep the fixes on the existing PR #4 branch; merging is a separate action.

## Implementation sequence

1. Add regressions for stale pending admission, unmaterialized candidates, unknown-tool history, duplicate framing, premature EOF, raw stream overflow, competing initial tabs and stale failure notices.
2. Recover stale pending runs through the original start token after one minute, including automatic stream reconnects. Do not attach an unmaterialized candidate; use the SDK hook recovery protocol and retryable responses until its admission resolves. Follow-up review tightened this rule: every attached ID is immutable; a missing attached run requires New chat, including ambiguous legacy records.
3. Prepare trusted canonical model history before reservation. Omit failed or incomplete static and dynamic calls carrying no completed facts; retain the successful-tool allowlist. Preserve duplicate handling and atomic revision checks. Release legacy invalid, unadmitted reservations with an atomic guarded operation.
4. Normalize durable reconstruction using the SDK. Reject incomplete advertised tails. Persist bounded failed responses for deterministic overflow or irreparable UI framing; keep transient storage/read failures retryable. Do not change UI cursor indexing.
5. Serialize cookie-creating initialization/reset using origin Web Locks and cancellation guards. Show an actionable disabled state when locks are unavailable. Let canonical terminal state override stale transport errors.
6. Verify targeted/full tests, TypeScript, real Redis transitions, live shopping/catalog/recovery and the production build. Review the final diff independently before updating the PR.

## Constraints and acceptance

No added dependencies, environment variables or public request schemas. Existing Redis records remain compatible. Returns/admin features and unrelated lessons are outside this slice. The same accepted task must retain one run and assistant identity through refresh/retry. No deterministic output failure may permanently occupy the active slot; transient failures must preserve recoverable results.

Implementation evidence is recorded in [the Slice 3 plan](slice-3-shopping-recovery.md) and PR #4.

## Follow-up review: five remaining findings

1. Add regressions before changing run identity, pending-stream recovery, submission rejection, interrupted history, and overflow replay.
2. Remove previous-run replacement from the attachment API and Lua. Resolve and resume only the original attached owner's hook; keep SDK candidate recovery for unattached admissions.
3. Watch pending owners every five seconds on initial and resumed streams. Wake after one minute, at most once per minute while pending. Use a Redis claim to share that throttle across duplicate requests and concurrent readers. Stop on running/terminal state, reader cancellation or request abort; skip response setup for already-aborted requests, and retain in-flight wake work through the route lifetime.
4. Retire definitive submission 400/413 IDs, reload canonical history, and persist the invalid/full reason in the existing storage key. Keep network/service/conflict recovery.
5. Expose interrupted assistant IDs from failed turns and display an accessible per-message indicator. Omit streaming text/reasoning from future model context while retaining visible partial text and validated completed tool results.
6. Drain the same 100,000 raw-chunk prefix for live and terminal replay, then emit sanitized error/finish on proven overflow. Keep durable finalization bounded.
7. Run full offline tests, TypeScript, managed Redis, live smokes, fixture checks, build and credential scan; obtain independent code and architecture reviews; push the existing PR branch and verify Preview readiness. Keep PR #4 open.

The independent follow-up review also required guarding terminal unadmitted turns, using the actual Redis claim for first-wake eligibility, cancelling terminal-status I/O, explicit HEAD handling, consistent missing-run classification during metadata races, and draining multi-chunk retry commits before the overflow error. These are covered by focused regressions and the same verification sequence. Application admission hooks never use force claims.
