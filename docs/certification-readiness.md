# Current certification readiness

This is the current handoff for the Vercel Agent Foundations Store Agents assignment. The [assignment checklist](ASSIGNMENT.md) describes requirements; dated release documents preserve historical demonstrations. This document does not claim certification approval, course completion or portal submission.

## Current release

The prior Production release was commit `2272fec`, deployment `dpl_HewJ4bkpewu65CZEx5MMjcHghDyd`. Review remediation is in [PR #9](https://github.com/scotttenex/vercel-agent-foundations-certification/pull/9); its final reviewed merge SHA and matching Production deployment will be recorded after release. Until that verification, default-checkout alignment is pending.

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
| Public complete source and matching deploy | Merge PR #9, then verify main/Production SHA | Pending final release verification |

## Remediation verification

- All **730 tests passed** on the final remediation, including regressions for non-stop failures, ended/legacy failed prose, owned status transitions with no additional effects, cached-status precedence, sanitized support inputs and existing report compatibility.
- TypeScript, `pnpm install --frozen-lockfile`, Production build, script syntax and `git diff --check` passed. Seven actual admin-result Chromium fixture checks passed.
- Independent GPT-6.3 Astra code and architecture reviewers cleared the final implementation. Their three medium findings were fixed and re-reviewed: fresh-status precedence, owned Development probe lifecycle and completed-turn identity checks.
- The owned-server live Development probe passed six durable agent turns in a disposable namespace. Both verified report versions completed, historical report details remained read-only, memory saved revision 1, correction saved revision 2, and a fresh conversation applied the corrected prefix without saving again while fetching current support data.
- Actual Sandbox script output counted **20 fetched support tickets**: normal 3, high 8, low 8, urgent 1. This is exploratory output (`verified: false`) with integer counts summing to the full staged input; the model did not calculate from the preview.
- The normal app passed all 11 Chromium walkthrough checks: both chats at 320/375/768/1440px, effective 640×400 reflow, keyboard focus/close, real product/cart add/quantity/subtotal/refresh/removal, and employee sign-in/sign-out. Screenshots and results: `/tmp/shipshop-remediation-app-browser`.
- Final main/Production alignment and post-release browser walkthrough: pending release checks below.

The existing Workflow intermediate `import.meta` build warning remains; no lint command is configured.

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
