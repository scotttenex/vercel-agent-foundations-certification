# Slice 3: PR #4 recovery review fixes

## Goal

Resolve the seven PR #4 findings while preserving cookie ownership, Redis atomicity, stable message/run identity, and the existing storefront. PR #3 is merged into main. Keep the fixes on the existing PR #4 branch; merging is a separate action.

## Implementation sequence

1. Add regressions for stale pending admission, unmaterialized candidates, unknown-tool history, duplicate framing, premature EOF, raw stream overflow, competing initial tabs and stale failure notices.
2. Recover stale pending runs through the original start token after one minute, including automatic stream reconnects. Do not attach an unmaterialized candidate; use the SDK hook recovery protocol and retryable responses until its admission resolves. For an older candidate already attached by the previous version, confirm its release through the original token before replacing it with an atomic previous-ID guard.
3. Prepare trusted canonical model history before reservation. Omit failed or incomplete static and dynamic calls carrying no completed facts; retain the successful-tool allowlist. Preserve duplicate handling and atomic revision checks. Release legacy invalid, unadmitted reservations with an atomic guarded operation.
4. Normalize durable reconstruction using the SDK. Reject incomplete advertised tails. Persist bounded failed responses for deterministic overflow or irreparable UI framing; keep transient storage/read failures retryable. Do not change UI cursor indexing.
5. Serialize cookie-creating initialization/reset using origin Web Locks and cancellation guards. Show an actionable disabled state when locks are unavailable. Let canonical terminal state override stale transport errors.
6. Verify targeted/full tests, TypeScript, real Redis transitions, live shopping/catalog/recovery and the production build. Review the final diff independently before updating the PR.

## Constraints and acceptance

No added dependencies, environment variables or public request schemas. Existing Redis records remain compatible. Returns/admin features and unrelated lessons are outside this slice. The same accepted task must retain one run and assistant identity through refresh/retry. No deterministic output failure may permanently occupy the active slot; transient failures must preserve recoverable results.

Implementation evidence is recorded in [the Slice 3 plan](slice-3-shopping-recovery.md) and PR #4.
