import { Chat } from "@ai-sdk/react";
import { WorkflowChatTransport } from "@ai-sdk/workflow/client";
import type { ShoppingUIMessage } from "./agent";
import type { publicSession } from "./shopping-session";

type Session = ReturnType<typeof publicSession>;
type Pending = { id: string; text: string };
type Terminal = "invalid" | "full";
type Stored = Pending | { terminal: Terminal };
type Phase = "restoring" | "ready" | "sending" | "reconnecting" | "resetting"
  | "pending" | "disconnected" | "failed" | "expired" | Terminal | "storage-error" | "reset-error" | "unsupported";

export type ShoppingView = {
  chat?: Chat<ShoppingUIMessage>;
  phase: Phase;
  pendingText?: string;
  interruptedAssistantIds?: string[];
  returnReferences?: Session["returnReferences"];
  returnSessionId?: string;
};

const submissionApi = "/api/chat";
const sessionApi = "/api/chat/session";
const jsonHeaders = { "Content-Type": "application/json" };
const pendingKey = (id: string) => `shopping:pending:${id}`;

function readPending(id: string): Stored | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(pendingKey(id)) ?? "null");
    if (saved?.terminal === "invalid" || saved?.terminal === "full") return { terminal: saved.terminal };
    if (typeof saved?.id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(saved.id)
      && typeof saved.text === "string" && saved.text.trim() && saved.text.length <= 4000) {
      return { id: saved.id, text: saved.text };
    }
  } catch {
    // A blocked or malformed storage entry must not prevent reading history.
  }
}

function forgetPending(id: string) {
  try {
    sessionStorage.removeItem(pendingKey(id));
  } catch {
    // A later restore checks the saved ID against history again.
  }
}

class ShoppingHttpError extends Error {
  status: number;
  submission: boolean;
  constructor(status: number, submission = false) {
    super(`Shopping chat returned HTTP ${status}`);
    this.status = status;
    this.submission = submission;
  }
}

async function request(url: RequestInfo | URL, init?: RequestInit) {
  const response = await fetch(url, { ...init, cache: "no-store" });
  if (!response.ok) throw new ShoppingHttpError(response.status, url === submissionApi && init?.method === "POST");
  return response;
}

class ShoppingTransport extends WorkflowChatTransport<ShoppingUIMessage> {
  // Chat retains partial text/tool state after a disconnect. An explicit
  // resume replays the whole assistant message, even when its ID is unchanged.
  readonly resumeStreamIsReplay = true;
  revision = 0;
  runId?: string;

  constructor() {
    super({
      api: submissionApi,
      prepareSendMessagesRequest: ({ id, messages }) => ({
        headers: jsonHeaders,
        body: { id, expectedRevision: this.revision, message: messages.at(-1) },
      }),
      onChatSendMessage: response => {
        this.runId = response.headers.get("x-workflow-run-id") ?? undefined;
        const revision = response.headers.get("x-shopping-revision");
        if (revision !== null) this.revision = Number(revision);
      },
      prepareReconnectToStreamRequest: ({ id }) => {
        if (!this.runId) throw new Error("Missing shopping run");
        return { api: `/api/chat/${encodeURIComponent(this.runId)}/stream?id=${encodeURIComponent(id)}` };
      },
      // WorkflowChatTransport 2.0.123 unconditionally appends "?startIndex="
      // to the prepared URL, including when it already has a query string.
      fetch: (url, init) => request(
        typeof url === "string" ? url.replace("?startIndex=", "&startIndex=") : url,
        init,
      ),
    });
  }
}

export function createShoppingClient(publish: (view: ShoppingView) => void) {
  let chat: ShoppingView["chat"];
  let transport: ShoppingTransport;
  let pending: Pending | undefined;
  let terminal: Terminal | undefined;
  let interruptedAssistantIds: string[] = [];
  let returnReferences: Session["returnReferences"] = [];
  let returnSessionId: string | undefined;
  let phase: Phase = "restoring";
  let lastTurnState: Session["lastTurnState"];
  let lifetime = new AbortController();

  function show(next: Phase) {
    phase = next;
    const visible = pending && chat?.messages.some(message => message.id === pending?.id);
    publish({ chat, phase, interruptedAssistantIds, returnReferences, returnSessionId, pendingText: visible ? undefined : pending?.text });
  }

  function stop() {
    lifetime.abort();
    void chat?.stop();
  }

  async function load(signal: AbortSignal, id?: string, reset = false) {
    let session: Session;
    if (id) {
      let response: Response;
      const url = `${sessionApi}?id=${encodeURIComponent(id)}`;
      try {
        response = await request(url, { signal });
      } catch (error) {
        if (!(error instanceof ShoppingHttpError && error.status === 409)) throw error;
        response = await request(url, { signal });
      }
      session = await response.json();
    } else {
      // Every tab shares the session cookie. Hold the same lock for restore
      // and reset until the full session response has been consumed.
      session = await navigator.locks.request("shopping:session", { signal }, async () => {
        signal.throwIfAborted();
        const response = await request(sessionApi, {
          method: "POST", headers: jsonHeaders, body: JSON.stringify(reset ? { reset: true } : {}), signal,
        });
        return response.json();
      });
    }
    signal.throwIfAborted();
    if (id && id !== session.id) throw new ShoppingHttpError(404);
    if (!id || !chat) {
      if (reset && chat) forgetPending(chat.id);
      transport = new ShoppingTransport();
      chat = new Chat<ShoppingUIMessage>({ id: session.id, transport });
      const saved = readPending(session.id);
      pending = saved && "id" in saved ? saved : undefined;
      terminal = saved && "terminal" in saved ? saved.terminal : undefined;
    }
    transport.revision = session.revision;
    lastTurnState = session.lastTurnState;
    interruptedAssistantIds = session.interruptedAssistantIds ?? [];
    returnReferences = session.returnReferences ?? [];
    returnSessionId = session.id;
    transport.runId = session.activeTurn?.runId;
    chat.clearError();
    chat.messages = session.messages;
    if (pending && session.messages.some(message => message.role === "user" && message.id === pending?.id)) {
      forgetPending(session.id);
      pending = undefined;
    }
    return session.activeTurn;
  }

  async function afterStream(owner: Chat<ShoppingUIMessage>, signal: AbortSignal) {
    signal.throwIfAborted();
    // SDK stream errors settle the promise and are reported on Chat.error.
    // A conflict needs canonical history, not another submission.
    const error = owner.error;
    if (error instanceof ShoppingHttpError && error.status !== 409) throw error;
    if (error instanceof TypeError) throw error;
    const active = await load(signal, owner.id);
    return { active, failed: !!error && !(error instanceof ShoppingHttpError) };
  }

  async function handleParentError(signal: AbortSignal, error: unknown, fallback: "disconnected" | Terminal = "disconnected") {
    const missing = error instanceof ShoppingHttpError && error.status === 404;
    const transient = error instanceof TypeError || (error instanceof ShoppingHttpError && error.status >= 500);
    if (!missing && !transient) return show(fallback);

    // Discover saved returns even when the parent cannot be reconciled.
    // This read never starts, resumes or replaces a chat or return run.
    try {
      const id = chat?.id ?? returnSessionId;
      const response = await request(`/api/chat/returns${id ? `?id=${encodeURIComponent(id)}` : ""}`, { signal });
      const saved: Pick<Session, "id" | "returnReferences"> = await response.json();
      signal.throwIfAborted();
      if (id && saved.id !== id) throw new ShoppingHttpError(404);
      returnSessionId = saved.id;
      returnReferences = saved.returnReferences;
    } catch (discoveryError) {
      if (signal.aborted) return;
      if (!(discoveryError instanceof ShoppingHttpError && discoveryError.status === 404)) {
        return show(missing ? "disconnected" : fallback);
      }
      returnReferences = [];
      // A retry must still check the original session if the cookie changed.
      if (missing) returnSessionId = undefined;
    }
    show(missing ? "expired" : fallback);
  }

  async function run(action: "restore" | "retry" | "reset" | "send", text?: string) {
    // Retrying a failed initial restore must not submit a message first
    // discovered in storage by that restore.
    const retryPending = action === "retry" && pending !== undefined;
    if (action === "reset" || action === "restore") {
      if (phase === "resetting") return;
      stop();
      lifetime = new AbortController();
      if (action === "reset") {
        returnReferences = [];
        returnSessionId = undefined;
      }
      show(action === "reset" ? "resetting" : "restoring");
    } else if (action === "retry") {
      if (phase !== "pending" && phase !== "disconnected" && phase !== "storage-error") return;
      show(chat ? "reconnecting" : "restoring");
    } else {
      if (!chat || !text || pending || (phase !== "ready" && phase !== "failed")) return;
      pending = { id: chat.generateId(), text };
    }

    const { signal } = lifetime;
    try {
      let active: Session["activeTurn"];
      let failed = false;
      if (action !== "send") {
        const id = action === "retry" ? chat?.id ?? returnSessionId : undefined;
        if (!id && typeof globalThis.navigator?.locks?.request !== "function") return show("unsupported");
        active = await load(signal, id, action === "reset");
      }
      signal.throwIfAborted();
      if (!chat) return;
      if (terminal) return show(terminal);

      // Only an explicit retry may submit a saved, still-unacknowledged ID.
      if (!active && pending && (retryPending || action === "send")) {
        try {
          sessionStorage.setItem(pendingKey(chat.id), JSON.stringify(pending));
        } catch {
          return show("storage-error");
        }
        show("sending");
        await chat.sendMessage({ id: pending.id, role: "user", parts: [{ type: "text", text: pending.text }] });
        ({ active, failed } = await afterStream(chat, signal));
        signal.throwIfAborted();
      }

      if (active) {
        show("reconnecting");
        if (!active.runId) active = await load(signal, chat.id);
        signal.throwIfAborted();
        if (active?.runId) {
          await chat.resumeStream();
          ({ active, failed } = await afterStream(chat, signal));
          signal.throwIfAborted();
        }
        if (active) return show("disconnected");
      }
      // A stream may exhaust its reconnects after the workflow has finished.
      if (lastTurnState) failed = lastTurnState === "failed";
      show(pending ? "pending" : failed ? "failed" : "ready");
    } catch (error) {
      if (signal.aborted) return;
      if (action === "reset") return show("reset-error");
      if (error instanceof ShoppingHttpError && error.submission && (error.status === 400 || error.status === 413) && chat && pending) {
        // Retire the rejected ID before any further I/O, even if history is offline.
        const rejectedId = pending.id;
        pending = undefined;
        terminal = error.status === 400 ? "invalid" : "full";
        try {
          sessionStorage.setItem(pendingKey(chat.id), JSON.stringify({ terminal }));
        } catch {
          forgetPending(chat.id);
        }
        chat.clearError();
        chat.messages = chat.messages.filter(message => message.role !== "user" || message.id !== rejectedId);
        show(terminal);
        try {
          await load(signal, chat.id);
        } catch (historyError) {
          if (signal.aborted) return;
          return handleParentError(signal, historyError, terminal);
        }
        if (!signal.aborted) show(terminal);
        return;
      }
      return handleParentError(signal, error);
    }
  }

  return {
    restore: () => run("restore"),
    retry: () => run("retry"),
    reset: () => run("reset"),
    send: (text: string) => run("send", text.trim()),
    stop,
  };
}
