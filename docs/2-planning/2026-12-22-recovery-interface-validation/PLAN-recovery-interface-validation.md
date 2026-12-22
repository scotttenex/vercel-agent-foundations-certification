---
id: PLAN-recovery-interface-validation
type: PLAN
created: 2026-12-22
updated: 2026-12-22
---
# Recover streamed model failures and qualify the interfaces

Implement the approved conversational plan without new dependencies or model upgrades. Use a version-pinned pnpm patch for three durable attempts of the failed model step, retaining SDK attempt/reset/commit framing and completed tool steps. Keep SDK request retries only for direct calls outside the compiled runtime. Recheck employee authorization on each actual dispatch. Preserve truthful terminal failures and current stream cursor semantics.

- [x] C1: Regression fixtures and pinned SDK patch for pre-output, partial-output, exhaustion, permanent errors, cancellation and completed tool retention.

- [x] C2: Mobile shopping close/dialog focus, accessible icon targets, narrow-layout and composer checks, and cart keyboard interactions; retain the disabled checkout.

- [x] C3: Full tests/typecheck/build and compiled local Workflow recovery, followed by isolated Preview checks. Keep deterministic faults server-controlled and disabled in Production.

- [x] C4: Record exact evidence, deployment and remaining manual device/screen-reader gaps. Update current architecture and release documentation; open a reviewable PR. Merge/Production qualification follows review rather than silently landing unreviewed code.

No Linear resources are linked to this bounded follow-up. One Issue would be sufficient if separate tracking is desired; no Linear writes are needed to implement it.

## Execution log

- 2026-12-22: Started from clean main at 53d7482 on tenex/stream-recovery-interface-validation. Installed SDK 2.0.123 deliberately returns streamed errors as terminal data. It already supports per-attempt reset and committed-attempt replay. Native executor delegation failed because its configured model is unavailable; execution continues directly.
- 2026-12-22: C1/C2 implemented. Fresh suite: 702 passed. Typecheck, secret-free clean frozen install and clean production build passed. Both agents passed compiled pre-output recovery, partial-output disconnection/cursor recovery, exhaustion and actual browser reload during partial failure. Four viewport widths, keyboard focus/close, real cart persistence/subtotals and admin login/logout passed. Architecture and exact qualification evidence promoted to `docs/ARCH-store-agents.md` and `docs/recovery-interface-evidence.md`. Preview checks and PR are the next resumable actions; real-device/zoom/screen-reader gaps remain explicit.
- 2026-12-22: C3 complete. Isolated Preview `dpl_6ev3bHcHkv1WiG9a4a1dH5Q8tKQd` is READY at implementation SHA 8f9455e. Both stream smokes and the full real-app browser suite passed there, including both page reloads during partial failure. Sanitized JSON and screenshots are retained under `docs/evidence/recovery-interface-2026-12-22/`. Publish the review PR and retain a normal fault-free connected Preview next.
- 2026-12-22: C4 complete in [PR #9](https://github.com/scotttenex/vercel-agent-foundations-certification/pull/9), targeting main. A normal-Preview regression exposed cart focus loss; guarded `aria-disabled` controls fixed it, and the full actual-app walkthrough including both focus assertions passed locally. The final normal connected Preview is validated and linked in the PR. The tenex Plan validator cannot run in this plain application repository because it has no Process 3 root; no tracking infrastructure was added. Review/merge and Production requalification are the next delivery actions. Real-device, actual zoom and screen-reader checks remain explicit manual qualification.

- 2026-12-22: Final SDK inspection exposed normalized wire errors and branded Gateway HTTP errors missing from the first classifier. Added six regressions that reproduced the omission, then passed with the correction. Final suite: 708 passed. Typecheck, frozen patch install and clean build passed. Both agents passed wire-format local pre-output/partial/exhaustion and Preview stream/page-refresh checks. Final code SHA 1236bc7 is READY on both the isolated fixture deployment dpl_EbvZvmUTW5Lhp7auFkv9nnboTbwk and normal deployment dpl_Ft8RXJGmxXJFY73mM2ZZhVmRoip2. The normal browser walkthrough passed with cart focus retained. Evidence and screenshots now reflect this final code; PR #9 remains open for review.
