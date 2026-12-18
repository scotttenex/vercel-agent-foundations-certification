import { createHash } from "node:crypto";

const rawLogLimit = 64 * 1024;
const responseLimit = 256 * 1024;

export class SandboxOutputLimit extends Error {
  constructor() { super("Sandbox log limit reached."); }
}

function effectful(url: URL, method: string) {
  return method !== "GET" && method !== "HEAD" || url.searchParams.get("resume") === "true";
}

function boundedBody(body: ReadableStream<Uint8Array>, count: (bytes: number) => void) {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      try {
        count(value.byteLength);
        controller.enqueue(value);
      } catch (error) {
        controller.error(error);
        await reader.cancel().catch(() => {});
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  }, { highWaterMark: 0 });
}

function responseWithBody(response: Response, body: BodyInit | null) {
  const copy = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  Object.defineProperty(copy, "url", { value: response.url });
  return copy;
}

// The durable claim grants one invocation of effect(). The SDK may retry
// within it, but all retries see this attempt's original response or error.
export function createSandboxTransport(send: typeof fetch = globalThis.fetch) {
  type Effect = { beforeSend: () => Promise<void>; onRateLimited?: (seconds?: number) => Promise<void>; dispatched?: boolean; closed?: boolean; identity?: string; response?: Promise<{ original: Response; body: ArrayBuffer | null }> };
  let current: Effect | undefined;
  let rawBytes = 0;
  let limited = false;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const timeout = AbortSignal.timeout(65_000);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    // The SDK supplies an Undici dispatcher for its own fetch version.
    const { dispatcher: _dispatcher, ...options } = (init ?? {}) as RequestInit & { dispatcher?: unknown };
    const dispatch = () => send(input, { ...options, redirect: "error", cache: "no-store", signal });
    if (effectful(url, method)) {
      if (!current) throw new Error("Sandbox effect lacks dispatch permission.");
      const effect = current;
      const body = options.body;
      if (body != null && typeof body !== "string" && !ArrayBuffer.isView(body)) {
        throw new Error("Sandbox effect body is unsupported.");
      }
      const bodyHash = body == null ? null : createHash("sha256").update(typeof body === "string" ? body :
        Buffer.from(body.buffer, body.byteOffset, body.byteLength)).digest("hex");
      const fingerprint = JSON.stringify([method, url.href, bodyHash]);
      if (effect.identity && effect.identity !== fingerprint) throw new Error("Sandbox effect changed across retries.");
      effect.identity = fingerprint;
      effect.response ??= (async () => {
        await effect.beforeSend();
        if (effect.closed) throw new Error("Sandbox effect is no longer active.");
        effect.dispatched = true;
        const original = await dispatch();
        let bytes = 0;
        const bounded = original.body && boundedBody(original.body, size => {
          bytes += size;
          if (bytes > responseLimit) throw new Error("Sandbox effect response exceeded its limit.");
        });
        const responseBody = bounded && await responseWithBody(original, bounded).arrayBuffer();
        // This is a retry assumption matching the SDK, not proof of no effect.
        // Only a complete response to the actual named request can record it.
        if (original.status === 429 && url.origin === "https://api.vercel.com" &&
            (method === "POST" && url.pathname === "/v3/sandboxes" ||
             method === "GET" && /^\/v2\/sandboxes\/[^/]+$/.test(url.pathname) && url.searchParams.get("resume") === "true")) {
          const header = original.headers.get("Retry-After");
          const seconds = header?.trim() ? Number(header) : NaN;
          await effect.onRateLimited?.(Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined);
        }
        return { original, body: responseBody };
      })();
      const response = await effect.response;
      return responseWithBody(response.original, response.body);
    }
    const response = await dispatch();
    if (!response.body) return response;
    if (!response.ok || !url.pathname.endsWith("/logs")) {
      let bytes = 0;
      return responseWithBody(response, boundedBody(response.body, size => {
        bytes += size;
        if (bytes > responseLimit) throw new Error("Sandbox response exceeded its limit.");
      }));
    }
    return responseWithBody(response, boundedBody(response.body, size => {
      rawBytes += size;
      if (rawBytes > rawLogLimit) {
        limited = true;
        throw new SandboxOutputLimit();
      }
    }));
  };

  return {
    fetch,
    get limited() { return limited; },
    async effect<T>(apply: () => Promise<T>, beforeSend = async () => {}, onUnsent = async () => {}, onRateLimited?: (seconds?: number) => Promise<void>): Promise<T> {
      if (current) throw new Error("Concurrent sandbox effects are forbidden.");
      const effect: Effect = { beforeSend, onRateLimited };
      current = effect;
      try { return await apply(); }
      catch (error) {
        // Only this live transport can prove no invocation reached fetch. A
        // crash or lost acknowledgement without this evidence stays uncertain.
        effect.closed = true;
        if (!effect.dispatched) await onUnsent().catch(() => {});
        throw error;
      }
      finally { effect.closed = true; current = undefined; }
    },
  };
}
