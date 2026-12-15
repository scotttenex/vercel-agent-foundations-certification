# Slice 4: background shopping returns

## Outcome and implementation plan

PR #4 was squash-merged into `main` before this branch. Extend the existing shopping conversation with `returnOrder`, retaining AI SDK, AI Elements, Gateway, durable model execution and authenticated recovery. A return is a separate Workflow run: the chat acknowledges confirmed admission promptly and remains available for another question while processing continues.

1. Validate a path-safe order identifier and a trimmed reason (3–500 characters). Reject control characters and email addresses. Start one owner-bound action per order within a conversation. Repeated calls reuse its identity; changed arguments do not silently create another action.
2. Persist an action reference on the active shopping turn before starting work, then store the action in the existing managed Redis with the existing environment namespace, immutable identity and a fixed two-day lifetime. Use an atomic retained Workflow start hook; an attached run cannot be replaced. Browser identifiers never substitute for the ownership cookie.
3. Execute order lookup/eligibility validation, simulated notification, refund pre-authorization and full-order return filing as separate durable steps. Build items from the actual order. Validate and retain successful outputs independently of chat streaming.
4. Record intent before each mutation. Reuse confirmed effects. Retry demonstrably rejected requests; stop ambiguous writes in `outcome_unknown` rather than dispatching them again. Completed steps must not repeat if filing fails.
5. Render accessible progress in the existing conversation. Fetch current state through an owner-authorized, origin-checked, uncached endpoint. Restore saved action references even if the parent loses its tool receipt. Stop automatic polling on terminal state/unmount/hidden document. An unknown result receives one fresh read on restoration and an explicit read-only status check. Historical tool output remains unchanged. Known failures receive specific, allowlisted guidance.
6. Run focused fault-injection and authorization tests, the existing regression suite, TypeScript, production build, managed Redis checks, and controlled live return/recovery demos. Open a separate PR with evidence and remaining limits.

## Verified service evidence

The [workshop](https://ship-sf-agent-foundations-docs.vercel.app/docs/workflow) documents five-digit orders ending in `01`: pre-authorization takes about 30 seconds and filing fails twice before succeeding. The [API reference](https://vercel-agentic-swag-store-api.vercel.app/) describes order lookup, return creation and eligibility, but does not document mutation idempotency keys or the refund endpoint used by the starter helper.

Read-only checks confirmed demo orders `11111` and `10001` are `fulfilled`; `44444` is `paid`. The starter's order type omitted `fulfilled`. A controlled filing attempt with an actual demo order's items returned HTTP 503 with `RETURN_TEMPORARILY_UNAVAILABLE`. This known rejection is distinct from an arbitrary 503 or a lost response. A controlled pre-authorization returned HTTP 201 with `status: authorized`, integer-cent amount and currency, after approximately 31 seconds. No idempotency-header guarantee was inferred from these checks.

The notification helper is a logging simulation; the interface must not claim real email delivery. An acknowledgment means the request has entered processing. A return is filed only after validated store confirmation. Pre-authorization is not refund issuance.

## Acceptance and limitations

- Missing/ineligible orders perform no effects. Malformed arguments cannot enter the workflow.
- Duplicate calls, refresh and admission response loss preserve action/run identity. Foreign or expired ownership cannot read status.
- Repeated admissions share GET's lifecycle projection and may wake a stale pending child through its original resolved hook, at most once per minute across concurrent callers. Status GET performs no mutation or hook wake.
- Failures after completed effects do not repeat them. Lost responses and uncertain checkpoints reconcile from confirmed ledger data or remain unknown without automatic redispatch.
- A slow return does not block another shopping turn. Progress survives refresh independently of the original chat run.
- Public results contain no email, credentials, raw upstream error, internal ledger or ownership hash. Current status remains separate from historical tool output.
- Full-order requests only. Final approval decisions, callbacks, issued refunds, employee tools and sandbox memory belong outside this slice.
- The assigned API has no verified general idempotency/reconciliation contract for ambiguous mutations. Safe unknown-state handling is implemented; automatic recovery from every such ambiguity remains an explicit certification limitation until the service supplies that contract.

## Verification

- All 217 offline tests passed after integration, including return admission, immutable identities, ambiguous mutation results, checkpoint failures, history compatibility, status authorization and terminal races, polling cancellation/visibility, and pre-admission reference recovery. Independent review runs are recorded in the PR.
- TypeScript, production build and diff checks passed. No lint script exists. Configured credentials were absent from changed source and browser bundles.
- Real managed Redis passed eight concurrent return reservations with one action, four concurrent updates with no lost increment, fixed retention, reason conflicts, immutable runs and owner-only reads. Existing chat Redis checks also passed. The initial real Redis test exposed identical CAS snapshots conflating competing updates; unique write identities fixed it and an offline regression now covers it.
- Compiled Workflow/Gateway fixtures verified one authorization and three filing attempts on the explicit temporary rejection; lost filing responses stopped unknown after one write; paid/missing orders caused no mutations; a lost authorization response stopped unknown without filing. Fixtures rejected private upstream details in responses and logs.
- A real demo-store return completed in the background while a second shopping turn remained usable. Duplicate submission, canonical reload and foreign-owner denial passed. Existing live shopping, catalog and both tool/text recovery smokes passed.
- Offline Chromium checks verified the actual card at 320px with long identifiers, read-only retry, late unknown-to-filed confirmation, cancellation, and no horizontal overflow.
- Review fixes preserve an unconfirmed state for reference-only cards. A saved pointer with no ledger or bound child produces a retryable status read; a successful read establishes processing. Foreign, expired and random actions retain 404 responses. Permanently unsuccessful reservations may keep retrying while visible; status reads never start or wake work.
- Earlier implementation reviews were superseded by the PR #5 review, which identified four additional recovery and response-validation issues. Their fixes and fresh verification are recorded below.

Run `pnpm test`, `pnpm typecheck`, `pnpm smoke:redis`, `pnpm smoke:return-redis`, and the live chat checks with the normal dev server. `RETURN_SMOKE_ORDER_ID=<assigned-demo-order> pnpm smoke:returns` makes a real demo-store mutation. Stop the normal dev server before `pnpm smoke:return-errors`, `pnpm smoke:catalog-errors` or `pnpm build`.

Deployment protection remains enabled; deployed runtime checks require authenticated access. This slice does not complete the certification's admin, sandbox or memory requirements.


## PR #5 review fixes

- Recover saved references through owner-authenticated, origin-checked, uncached `GET /api/chat/returns` without parent reconciliation or Workflow operations. Missing parent chats retain standalone status cards, including a parent 404 during history refresh after a rejected 400/413 submission; transient discovery errors offer retry. New chat aborts recovery and clears old references. Ownership/session expiry still denies access.
- Project stopped children with nonterminal ledgers as `outcome_unknown`, including cancellation before intent persistence. A running step may still finish after cancellation. Definitive ledger failures remain failed, and manual read-only checks can observe late filing confirmation.
- Validate returned full-order items, aggregate quantities by exact product ID regardless of ordering, reject whitespace-padded IDs and unsafe totals, and compare the trimmed reason. Partial, malformed or contradictory confirmations remain unknown with the original intent; no mutation is repeated.
- Replace generic HTTP 4xx business refusals with an operation-specific allowlist, initially empty because no business rejection codes have a verified contract. Unrecognized mutation errors retain intent and use sanitized `service_error` guidance. The verified temporary filing rejection still permits at most three attempts. The former synthetic `INELIGIBLE` fixture now remains unknown.
- Fresh verification: 248 offline tests passed; TypeScript and diff checks passed; an isolated production build with webpack compiled 39 steps and two workflows. No new dependency, environment variable or migration is required. The existing dev server was left running.
- Offline Chromium at 320px passed standalone recovery, technical error guidance, manual GET status recovery to a late filed result, 44px touch targets and no horizontal overflow.
- Fresh independent code review closed both additional edge cases with APPROVE; independent architecture review returned CLEAR. Each reran six focused closure tests after the final changes.
- Existing terminal records and historical tool receipts are preserved. These changes do not refile historical requests, add customer identity verification, or remove the upstream idempotency limitation.
