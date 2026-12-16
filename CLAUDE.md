# Working in this repository

Read [AGENTS.md](AGENTS.md) and the installed Next.js guides before changes. The starter storefront is preserved; feature work belongs in the existing chat, API and data helpers. Node 24 and pnpm 12.18.0 are pinned; do not upgrade dependencies as part of unrelated work.

## Map

- [Architecture](docs/ARCH-store-agents.md): current boundaries, recovery, Sandbox lifecycle and memory.
- [Setup](docs/SETUP.md): linking the existing project, server-only environment names, validation and release gates.
- [Assignment](docs/ASSIGNMENT.md): supplied certification requirements and evidence map.
- [Completion strategy](docs/2-planning/2026-12-16-certification-completion/PLAN-certification-completion.md): decisions and dated execution evidence.

Shopping uses `lib/agent.ts`, `lib/tools.ts`, `lib/shopping-*`, `lib/workflows/` and `components/agent-chat.tsx`. Admin uses `lib/admin-*`, `lib/workflows/admin-chat-flow.ts`, `components/admin-agent-chat.tsx`, and `/api/admin/chat/**`. Shared API helpers/types remain in `lib/api.ts` and `lib/types.ts`. Preserve actual response metadata, cents and currency.

## Boundaries

- Keep API, Gateway, Redis, admin-auth and Sandbox credentials server-only. No source defaults for the admin password; never log environment values.
- Keep shopping and admin tool registries separate. Reauthorize protected reads/effects inside durable steps. Admin store access is read-only.
- Model arithmetic runs in Vercel Sandbox, never application-server shell execution. Stage current-run validated artifacts; do not accept model-invented source records.
- Shared memory is a protected file in the same persistent workspace. Saved requires a verified checkpoint; unavailable does not mean empty. New chat does not erase it.
- Reconnect and GET status routes read existing work. Never launch/resume/repeat a command from a browser status read.
- Preserve canonical assistant/tool-call identities, frozen admitted history, bounded receipts and atomic updates when changing recovery.

## Checks

`pnpm test`, `pnpm typecheck`, `pnpm build`, `git diff --check`. Tests use Node's built-in runner; there is no lint script. Stop dev before build because both write `.next/`. Use targeted tests first; live `smoke:*` commands consume provider resources. `smoke:returns` changes only explicitly supplied demo orders; ordinary admin and Sandbox probes do not mutate store records.

Storefront reads use Server Components, cart actions use `updateTag('cart')`, and browser-only chat/cart state stays in Client Components. Keep the synchronous root layout and existing render modes; check production build output after route/layout changes.
