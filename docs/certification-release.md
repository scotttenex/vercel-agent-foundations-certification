# Certification release — 2026-12-18

Historical release record. See [current certification readiness](certification-readiness.md) for the latest implementation, source/deployment alignment and outstanding checks.

The application from [PR #7](https://github.com/scotttenex/vercel-agent-foundations-certification/pull/7) is merged and deployed. The repository is public. Certification submission and coursework completion are **not yet verified**.

The December 22 [recovery/interface follow-up](recovery-interface-evidence.md) implements and locally demonstrates recovery from the streamed failure described below, plus the full automated app keyboard/cart/viewport walkthrough. That follow-up was subsequently deployed to Production at `2272fec`; the observations below remain the historical December 18 results. Real-device, actual zoom and screen-reader qualification remain explicit manual checks.

## Reviewer entry points

- Source: [scotttenex/vercel-agent-foundations-certification](https://github.com/scotttenex/vercel-agent-foundations-certification).
- App: [Ship It Shop](https://vercel-agent-foundations-certificat-nu-roan.vercel.app/).
- Employee chat: [admin login](https://vercel-agent-foundations-certificat-nu-roan.vercel.app/admin).
- Architecture: [implementation boundaries](ARCH-store-agents.md).
- Setup: [environment names and validation commands](SETUP.md).

The admin credential was rotated in Development, Preview and Production before publication. Obtain it privately through the project's server-only `ADMIN_PASSWORD` configuration; the authorized local checkout has the updated `.env.local`. Do not include the value in public source, screenshots, notes or chat. Supply reviewer access through a private channel supported by the certification portal. The old starter credential is rejected by the deployed application.

## Source and deployment evidence

PR #7 was squash-merged as `ce5d80c353e9043203c7341485a85a3035b32c26`. Its Production deployment `dpl_6A2jZHirqUKm8WoH8yFA8nvSz8f8` reached READY and assigned the reviewer URL above. Vercel's deployment metadata matches that Git SHA. A documentation-only follow-up records this evidence; inspect the final connected deployment's SHA after merging that follow-up rather than treating this feature SHA as the latest documentation commit.

Anonymous HTTP requests returned 200 for the repository and primary storefront. The admin login was reachable without a Vercel account, while the admin API rejected unauthenticated requests. Other deployment aliases remain subject to Vercel protection; use the primary reviewer URL.

## Validation performed

| Check | Result |
| --- | --- |
| Clean checkout of the reviewed feature tree | Node 24.15.0, pnpm 12.18.0; frozen-lockfile install passed without copying environment secrets |
| Full automated suite | 688 passed; zero failures, skips or cancellations |
| TypeScript and production build | Passed; no lint command is configured |
| Browser result-component fixture | Both report versions passed keyboard disclosure, pagination, retry, focus, omitted-row continuation and polling/auth-loss scenarios |
| Production shopping | Two real products, prices and follow-up context passed |
| Production catalog | Category discovery, two distinct filtered pages and product details with stock passed on diagnostic rerun |
| Production recovery | Tool/text disconnect, authenticated same-run replay, duplicate/stale submissions and canonical reload passed |
| Production returns | Workshop demo order `71801`: background acknowledgment, a second chat turn, duplicate submission, reload, owner-only status and completed filing passed |
| Production admin | Real inventory, product follow-up, support, returns and sales tools passed; anonymous access denied |
| Production Sandbox | Both `@2` reports completed with verified current-turn artifacts; historical details read without recalculation |
| Production memory | Saved reporting preference at revision 1 and recalled it in a new conversation without another memory-write tool |
| Production login/logout and storefront | New credential accepted, old credential rejected, logout revoked the session; home, product and search pages returned 200 |
| Native browser walkthrough | Observed live product cards with prices and links, then a rich product-details follow-up with image, description, price, stock and option-data limitation |
| Credential scan | No available active credential value in 349 tracked source files before release. The only matching historical blob held the retired admin credential; no history rewrite was performed |

The Production memory entry `release-reporting` asks for date ranges and currency in operational summaries. It is useful shared employee context, not invented store data. No Production workspace or return ledger was reset.

### Observed failures and limits

The first catalog smoke failed after a successful category lookup. Inspection of its durable model step identified a streamed upstream `503 server_is_overloaded`. The application finalized a failed turn; a separate fresh four-turn catalog run passed. Automatic same-run recovery from that terminal streamed provider error was not observed. Do not describe the rerun as an automatic durable retry or claim that every midstream provider failure recovers automatically.

The existing intermediate Workflow `import.meta` build warning remains; the build completes. Initial browser-host and capture failures were partly bypassed with native Arc access. This release has desktop shopping observations and the existing automated keyboard/narrow-screen evidence; a fresh full mobile, cart and assistive-technology walkthrough remains unverified.

The [runtime evidence](sandbox-runtime-evidence.md) records the bounded complete-429 retry assumption, snapshot persistence limits, uncertain-operation holds and calculation coverage limits. Period return rates are returned units divided by sold units within the reporting window, not purchase-cohort return rates. Do not present partial API data as exhaustive.

## Assigned demo-backend evidence

The configured API base was compared privately with the API server published in the [store API reference](https://vercel-agentic-swag-store-api.vercel.app/); they match. The reference explicitly documents demo orders and returnable example records. The [assigned workshop's Workflow chapter](https://ship-sf-agent-foundations-docs.vercel.app/docs/workflow) calls orders ending in `01` a workshop stand-in for slow, failure-prone returns and recommends a different five-digit example number for each run. The selected `71801` record was read first and was fulfilled before the controlled demo. Existing notification is a simulation; refund pre-authorization is not an issued refund.

This establishes the assigned workshop-demo scope for this release. It does not authorize pointing the app at a real-order backend without an appropriate customer-authorization design. The prepopulated API configuration was preserved.

## Explanation preparation

- **Tools and UI:** the model requests validated application tools; server helpers fetch facts, and AI Elements render their results as cards in the conversation.
- **Agent separation:** shopping and employee conversations have distinct registries and owned sessions; employee routes recheck authorization before protected work.
- **Gateway and workflows:** Gateway provides model access; Workflow persists execution and stream history. Completed return actions have separate durable boundaries. An uncertain side effect is reconciled rather than blindly repeated.
- **Recovery:** saved conversation/run identities reconnect to existing work. Refresh does not itself submit another task.
- **Sandbox:** server-prepared artifacts contain fetched data. Isolated commands calculate results, with bounded output and explicit source windows and coverage.
- **Memory:** application code preloads a protected file from the same logical Sandbox environment before the first model call. Verified checkpoints support later-conversation recall; fresh store facts are still fetched.

## Submission status and next action

Public source, reviewer URL, rotated configuration, clean-checkout checks and deployed demonstrations are recorded above. No new public API, schema, dependency or migration was introduced by this release documentation.

The authenticated certification project page was not available through the connected browser inventory, and its exact URL has not been supplied. Scott has been asked for that URL and whether Builders Guide to the AI SDK, Workflow Foundations and Vercel Sandbox are complete. Their completion, any account-specific deadline and a submission receipt remain unknown. Do not mark training complete or claim a certification has been submitted or issued.

Once portal access is available: verify course status and reviewer-access instructions, address any remaining required walkthrough or resilience evidence, then submit the public repository and requested deployment details. Record the portal acknowledgment separately from Vercel's deployment status. Scott completes any unfinished learning or assessments personally.
