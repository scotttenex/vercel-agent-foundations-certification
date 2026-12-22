# Streamed model retries

`@ai-sdk/workflow` is pinned to **2.0.123**. Its streamed model step normally returns provider stream errors as terminal data. The tracked pnpm patch promotes a narrowly classified transient failure to a Workflow `RetryableError` before the agent commits that attempt or executes its requested tools.

The compiled step allows three total attempts, with one-second and two-second delays. Only retryable `APICallError`, normalized `StreamProviderError`, or branded Gateway errors with HTTP 408, 429, 500, 502, 503 or 504 qualify. Gateway branding uses the SDK's cross-realm symbol marker, covered by tests against the real installed Gateway provider; no dependency is added. The AI SDK converts JSON wire error payloads into `StreamProviderError` before this classifier runs. Abort/deadline, authorization, invalid input, unknown errors and exhausted attempts retain terminal handling. Compiled model steps disable the SDK's nested request retries; direct SDK calls outside Workflow retain their ordinary behavior. The same patch is applied to published JavaScript and package source so the compiler and direct imports agree.

Existing attempt IDs, reset-step chunks and committed-attempt replay replace the failed step's partial output. The patch does not retry the entire agent, tools or return actions. Completed tools remain durable. Admin authorization is read afresh inside every model dispatch, including retries.

Run `pnpm install --frozen-lockfile`, `pnpm test`, `pnpm typecheck` and `pnpm build` after touching this patch. `tests/streamed-model-retry.test.mjs` exercises the installed SDK with a simulated step scheduler; the live smoke described in [setup](../docs/SETUP.md#stream-recovery-and-interface-demonstration) exercises the compiled runtime.

On a future SDK upgrade, inspect its streamed-error handling and attempt framing first. Remove this patch and its `patchedDependencies` entry only when the regression suite and compiled local/Preview demonstrations pass against upstream behavior. Do not silently widen the version range or regenerate the patch against another release.
