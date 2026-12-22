# Stream recovery and interface qualification — 2026-12-22

This follow-up addresses the streamed model failure observed during the December 18 release. Its original implementation was deployed to Production at `2272fec` as `dpl_HewJ4bkpewu65CZEx5MMjcHghDyd`, before the branch was merged. The subsequent review remediation and current source/deployment alignment are tracked in [certification readiness](certification-readiness.md). No certification submission or coursework completion is claimed.

## Behavior and evidence

The pinned SDK patch retries the failed model step within its existing Workflow run. It permits three total dispatches with one-second and two-second delays for recognized transient provider errors. Partial prose is replaced through the SDK's existing reset/commit mechanism. Completed tool calls are retained. Exhaustion produces one terminal error. New admin dispatches recheck authorization. The [patch notes](../patches/README.md) describe the classification and upgrade/removal requirements.

| Check | Observed result |
| --- | --- |
| Automated suite | 708 passed, zero failures/skips/cancellations |
| Focused SDK regressions | Pre-output and partial-output failures for both agents, including normalized Gateway JSON wire errors and real Gateway HTTP 503/401 classes; request failure; three-attempt exhaustion; permanent/unknown errors; cancellation; logout between attempts; completed return/bash/memory tool retention |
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
| Before output | `wrun_01MAF59NX4SAEDPW1NY3XPBXXE` | `wrun_01MAF59PVWGAJG3SR70YRYPMXP` |
| Partial output + connection resume | `wrun_01MAF58GRS3KNXD18GBVKW2DP1` | `wrun_01MAF58HJJ4Q22NPF8409PYRBF` |
| Exhaustion | `wrun_01MAF5ATCDPF01C0NY24XWC650` | `wrun_01MAF5AV0JG1BWN9BCPVZWRPS1` |

These local runs use the JSON-shaped Gateway wire error, normalized by the real AI SDK. The stream smoke checks stable assistant/run identity, one completed lookup, final canonical history and duplicate-submission reuse. It compares a cursor replay with the exact suffix of replay from zero. In the partial failure case it disconnects after the injected draft, restores the active run and continues at the guarded UI cursor. Both the live and fresh-page streams reduce to the saved successful answer with no failed draft. Exhaustion logs show attempts 1, 2 and 3 and a final `exhausted` outcome.

The browser walkthrough uses the actual application with real store services in a fresh headless Chrome profile. The result-component fixture remains a separate deterministic check. Commands, required variables and protected Preview access are in [setup](SETUP.md#stream-recovery-and-interface-demonstration).

## Remaining manual qualification

Automated keyboard events, viewport emulation and DOM assertions do not establish screen-reader usability or physical-device behavior. Before calling the full accessibility walkthrough complete:

- On a real phone, open/close both chats and the cart, type with the on-screen keyboard, scroll a long answer and verify the composer stays reachable through keyboard appearance and orientation changes.
- At actual 200% browser zoom and with enlarged text, check the storefront, product cards, both chats, command disclosure and cart for overlap or clipped controls.
- With VoiceOver or another screen reader, verify dialog name, customer/assistant roles, progress/failure announcements, command disclosure and focus return. Inspect visible keyboard focus throughout those paths.

The disabled starter checkout stays disabled. The original Production deployment passed eleven automated browser checks. Current remediation qualification is recorded in [certification readiness](certification-readiness.md).

## Vercel Preview demonstration

The isolated [fault demonstration Preview](https://vercel-agent-foundations-certification-6q91l5syt-tenex.vercel.app) reached READY as deployment `dpl_EbvZvmUTW5Lhp7auFkv9nnboTbwk`. Vercel metadata matches implementation commit `1236bc73ac31c31acc08675e395b0f57c64ee7bd`. It uses the JSON-shaped `server_is_overloaded` payload and has deployment-scoped `after-text` and after-tool fixtures and a separate Redis namespace; it does not change project-wide or Production environment values. Access uses the same project's short-lived Development OIDC token, scoped to the app origin. Application admin login remains required.

Both stream smokes passed on Preview, including disconnection after partial text, active-run restore, cursor continuation, fresh replay, canonical history, one completed lookup and duplicate POST reuse. The actual app browser suite also passed every viewport/cart/access check and both page-refresh recovery demonstrations:

| Preview check | Run |
| --- | --- |
| Shopping stream disconnect/cursor | `wrun_41MAF5C6B90GMXFX64ZPK756D5` |
| Admin stream disconnect/cursor | `wrun_41MAF5C6XE0GV57TPGHQJ6TG1S` |
| Shopping real page reload | `wrun_41MAF5C9ZJ0GHRB5PR049WADSA` |
| Admin real page reload | `wrun_41MAF5CJYW0GNCMYJ7BJVQW6Q1` |

The [sanitized results](evidence/recovery-interface-2026-12-22/results.json) record the exact checks. Screenshots show the [320 px shopping dialog](evidence/recovery-interface-2026-12-22/shopping-320.png), [320 px admin chat](evidence/recovery-interface-2026-12-22/admin-320.png), [375 px cart](evidence/recovery-interface-2026-12-22/cart-375.png), and recovered [shopping](evidence/recovery-interface-2026-12-22/shopping-retry-recovered.png) / [admin](evidence/recovery-interface-2026-12-22/admin-retry-recovered.png) responses. These are real Preview app captures; they contain no credentials.

The [normal connected Preview](https://vercel-agent-foundations-certification-9lxzbx1j1-tenex.vercel.app), deployment `dpl_Ft8RXJGmxXJFY73mM2ZZhVmRoip2`, was the normal Preview for [PR #9](https://github.com/scotttenex/vercel-agent-foundations-certification/pull/9). It is READY at the same code SHA and passed the full browser walkthrough, including settled cart quantity-button focus. Later evidence-only commits do not change this implementation. The fault deployment remains a clearly labeled demonstration, not the Production application.

Cart pending controls use the existing report-pager pattern: `aria-disabled` plus guarded activation retains the tab stop and blocks pending mutations. The browser regression asserts focus remains on both quantity controls after settlement; it reproduced the original focus loss and now passes. The final classifier covers `APICallError`, SDK-normalized `StreamProviderError` and branded Gateway HTTP errors. The wire-format regressions reproduced the missing classification before the fix and pass against the final code. The deployed demonstrations above exercise that wire format through the real compiled SDK runtime.
