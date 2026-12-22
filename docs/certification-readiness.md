# Current certification readiness

This is the current handoff for the Vercel Agent Foundations Store Agents assignment. The [assignment checklist](ASSIGNMENT.md) describes requirements; dated release documents preserve historical demonstrations. This document does not claim certification approval, course completion or portal submission.

## Current release

The application was released from `main` commit `03fcd52184e555010bc7017bf69c721455348d4c` after [PR #9](https://github.com/scotttenex/vercel-agent-foundations-certification/pull/9) merged on 2026-12-22. Production deployment `dpl_39YWC2c18Npw6DaC6EVwb63uwBav` was READY with that exact Git SHA and the public alias pointed to it. The complete Production browser walkthrough passed. The following release-evidence change updates documentation and evidence only; it does not change application code. See the [recorded results](evidence/certification-review-2026-12-22/results.json).

- Public source: [GitHub repository](https://github.com/scotttenex/vercel-agent-foundations-certification).
- App: [Ship It Shop](https://vercel-agent-foundations-certificat-nu-roan.vercel.app/).
- Employees: [admin login](https://vercel-agent-foundations-certificat-nu-roan.vercel.app/admin).
- Setup: [configuration and commands](SETUP.md).
- Decisions: [architecture](ARCH-store-agents.md).

The current employee credential is configured server-side and differs from the retired starter credential. The project owner must provide reviewer access privately through an accepted portal channel. Never put it in Git, chat output, screenshots or public submission notes.

## Requirement and evidence checklist

| Requirement | Implementation | Evidence |
| --- | --- | --- |
| Separate streamed chats, AI SDK, AI Elements, Gateway | Separate server registries and owned conversation histories | Existing live shopping/admin demonstrations; fresh regressions recorded below |
| Shopping catalog and generated UI | Search/category/details, cards, prices, links, stock and truthful option-data limits | Catalog contracts, real product walkthrough and browser evidence |
| Durable model/tools and recovery | Workflow checkpoints, bounded transient retries, stable run identity and reconnect | Compiled local/Preview recovery proof in [recovery evidence](recovery-interface-evidence.md) |
| Background returns | Separate workflow, immediate admission acknowledgment, reliable completed effects | Historical assigned-demo return and regression fixtures; no new Production return needed |
| Current return follow-ups | Fresh owned read-only lookup; admission receipts stay historical | New status-transition and no-additional-effect regressions |
| Shopping unsuccessful completion | Non-stop finishes fail once; failed prose never becomes later facts | New termination, ended-text and legacy-history regressions |
| Read-only back-office tools | All helper filters, metadata and inventory paging | Tool contracts and live operational reads |
| Sandbox calculation | Two versioned joins plus support script inputs | Deterministic fixtures and isolated paid Sandbox demonstration |
| Persistent memory | File in the same computation workspace; app preload and later recall | Lifecycle tests and isolated preference correction/new-conversation demonstration |
| Responsive/accessibility and starter behavior | Accessible names, mobile dialogs, focus, composer, cart and login | Four viewport widths and keyboard checks; human qualification below |
| Public complete source and matching deploy | PR #9 merged; Production Git SHA and public alias verified | Exact source/deployment identifiers and passing post-release walkthrough in recorded results |

## Remediation verification

- All **730 tests passed** on the final remediation, including regressions for non-stop failures, ended/legacy failed prose, owned status transitions with no additional effects, cached-status precedence, sanitized support inputs and existing report compatibility.
- TypeScript, `pnpm install --frozen-lockfile`, Production build, script syntax and `git diff --check` passed. Seven actual admin-result Chromium fixture checks passed.
- Independent GPT-6.3 Astra code and architecture reviewers cleared the final implementation. Their three medium findings were fixed and re-reviewed: fresh-status precedence, owned Development probe lifecycle and completed-turn identity checks.
- The owned-server live Development probe passed six durable agent turns in a disposable namespace. Both verified report versions completed, historical report details remained read-only, memory saved revision 1, correction saved revision 2, and a fresh conversation applied the corrected prefix without saving again while fetching current support data.
- Actual Sandbox script output reported **20 fetched support tickets**: normal 3, high 8, low 8, urgent 1. The probe checked successful exploratory execution (`verified: false`) with the fresh artifact ID, valid integer counts, a total matching the staged row count and consistency with preview rows. It did not independently verify every priority count or prove that the script calculated from the full file rather than the preview.
- The normal app passed all 11 Chromium walkthrough checks: both chats at 320/375/768/1440px, effective 640×400 reflow, keyboard focus/close, real product/cart add/quantity/subtotal/refresh/removal, and employee sign-in/sign-out. Screenshots and results: `/tmp/shipshop-remediation-app-browser`.
- Production Git SHA matched merged `main`, the canonical public alias matched the READY deployment, and all 11 post-release browser checks passed. [Shopping at 320px](evidence/certification-review-2026-12-22/shopping-320.png), [admin at 320px](evidence/certification-review-2026-12-22/admin-320.png), [cart at 375px](evidence/certification-review-2026-12-22/cart-375.png) and [sanitized results](evidence/certification-review-2026-12-22/results.json) are committed for review.

The existing Workflow intermediate `import.meta` build warning remains; no lint command is configured.

The return-recovery follow-up passed all **750 tests**, typecheck, Production build and diff checks, with independent code and architecture review. Its mounted React regressions cover saved-reference recovery into older static/dynamic lookup receipts during refresh failures, confirmed side effects, receipt-local warnings, owner isolation and successful resolution of uncertainty. These are local automated checks; the Production walkthrough evidence above describes the earlier deployed release.

## Human completion checklist

- [ ] Real phone: soft keyboard, orientation changes, long-chat scrolling, composer reachability, both chats and cart.
- [ ] Actual 200% browser zoom and enlarged text: no clipped/overlapping storefront, product, chat, command or cart controls.
- [ ] Screen reader: dialog names, speaker labels, progress/failure announcements, disclosure controls and focus return.
- [ ] Confirm the Builders Guide to the AI SDK, Workflow Foundations and Vercel Sandbox courses are complete.
- [ ] Supply the current employee login through a private reviewer channel.
- [ ] Submit the public repository and requested deployment information; retain the portal receipt.

These unchecked items are unverified, not evidence of a functional failure. Do not submit the certification automatically or mark them complete without observation.

## Isolated live run references

Observed on 2026-12-22. These identifiers contain no employee credential, Sandbox identifier or customer content.

- `wrun_01MAF9X0VSS1K7FXEJRGB2EXKY`
- `wrun_01MAF9XTNZVZ98R73JGQ36ABGS`
- `wrun_01MAF9YEMM2GA1B31179Z3T265`
- `wrun_01MAF9YVMNX9WPB1QNB39KH5YM`
- `wrun_01MAF9Z0RCXFF9F321BNQCG5J9`
- `wrun_01MAF9ZBWT3JNP73R8PPR903PN`
