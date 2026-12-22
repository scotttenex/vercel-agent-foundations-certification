# Stream recovery and interface qualification — 2026-12-22

This follow-up addresses the streamed model failure observed during the December 18 release. It is review work on `tenex/stream-recovery-interface-validation`; the previous Production release remains the baseline until this branch is reviewed and merged. No certification submission or coursework completion is claimed.

## Behavior and evidence

The pinned SDK patch retries the failed model step within its existing Workflow run. It permits three total dispatches with one-second and two-second delays for recognized transient provider errors. Partial prose is replaced through the SDK's existing reset/commit mechanism. Completed tool calls are retained. Exhaustion produces one terminal error. New admin dispatches recheck authorization. The [patch notes](../patches/README.md) describe the classification and upgrade/removal requirements.

| Check | Observed result |
| --- | --- |
| Automated suite | 702 passed, zero failures/skips/cancellations |
| Focused SDK regressions | Pre-output and partial-output failures for both agents; request failure; three-attempt exhaustion; permanent/unknown errors; cancellation; logout between attempts; completed return/bash/memory tool retention |
| Development/Preview fault gate | Unit check rejects Production and other environment combinations |
| TypeScript | Passed |
| Clean install | Node 24.15.0 / pnpm 12.18.0; frozen-lockfile offline install in a separate source copy without secret files; pnpm patch applied |
| Clean production build | Passed; existing intermediate Workflow `import.meta` warning remains |
| Existing result-component browser fixture | Passed report keyboard navigation, disclosure, pagination, focus, late receipts and polling/auth-loss scenarios |
| Compiled local Workflow | Both agents passed pre-output recovery, partial-output recovery with disconnection, and three-attempt exhaustion |
| Actual local app in Chrome | Both chats passed 320/375/768/1440 px layout checks; shopping passed named mobile dialog, focus trap, Escape/visible close and opener restoration |
| Effective short viewport | Shopping composer fit at 640×400 CSS pixels; this simulates reflow, not actual browser zoom |
| Actual cart and access flow | Real product add, quantity/subtotal, refresh persistence, removal, disabled checkout, cart focus restoration and admin login/logout passed |
| Actual page refresh during partial failure | Both chats resumed the same run after reload, removed failed draft text and completed with a usable composer; refresh sent no new agent POST |

Unit tests simulate the scheduler and action bodies. They establish that a later model retry does not call completed `returnOrder`, `bash` or `saveMemory` tools again; they do not perform real return effects or Sandbox writes. Compiled live demonstrations use real Gateway and store reads. No new refund, notification, return filing or saved-memory write was needed for this follow-up.

## Compiled local runs

| Scenario | Shopping run | Admin run |
| --- | --- | --- |
| Before output | `wrun_01MAF4N6KP37S6SHV1J17THJMN` | `wrun_01MAF4N7MXSHCW0PF1W0N267VM` |
| Partial output + connection resume | `wrun_01MAF4KNWG8PDYG6TXFHKV1G2X` | `wrun_01MAF4KQ1DTJRACMWCMKARG1KZ` |
| Exhaustion | `wrun_01MAF4PB8114PA1H0T7WQHGV1E` | `wrun_01MAF4PBZV006EHVZ1QBJ614DY` |
| Browser page reload during partial output | `wrun_01MAF4RQEDHEVDWBSYTHDMNFBQ` | `wrun_01MAF4RXTKJG771GGT8S0RFV6N` |

The stream smoke checks stable assistant/run identity, one completed lookup, final canonical history and duplicate-submission reuse. It compares a cursor replay with the exact suffix of replay from zero. In the partial failure case it disconnects after the injected draft, restores the active run and continues at the guarded UI cursor. Both the live and fresh-page streams reduce to the saved successful answer with no failed draft. Exhaustion logs show attempts 1, 2 and 3 and a final `exhausted` outcome.

The browser walkthrough uses the actual application with real store services in a fresh headless Chrome profile. The result-component fixture remains a separate deterministic check. Commands, required variables and protected Preview access are in [setup](SETUP.md#stream-recovery-and-interface-demonstration).

## Remaining manual qualification

Automated keyboard events, viewport emulation and DOM assertions do not establish screen-reader usability or physical-device behavior. Before calling the full accessibility walkthrough complete:

- On a real phone, open/close both chats and the cart, type with the on-screen keyboard, scroll a long answer and verify the composer stays reachable through keyboard appearance and orientation changes.
- At actual 200% browser zoom and with enlarged text, check the storefront, product cards, both chats, command disclosure and cart for overlap or clipped controls.
- With VoiceOver or another screen reader, verify dialog name, customer/assistant roles, progress/failure announcements, command disclosure and focus return. Inspect visible keyboard focus throughout those paths.

The disabled starter checkout stays disabled. Production requalification follows review/merge; Preview evidence is recorded separately below when available.
