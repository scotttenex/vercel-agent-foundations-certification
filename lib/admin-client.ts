import { Chat } from "@ai-sdk/react";
import { WorkflowChatTransport } from "@ai-sdk/workflow/client";
import type { AdminUIMessage } from "./admin-agent";

type Session = {
  id: string; revision: number; messages: AdminUIMessage[];
  activeTurn?: { runId?: string }; lastTurnState?: "completed" | "failed";
  interruptedAssistantIds?: string[];
};
export type AdminView = {
  chat?: Chat<AdminUIMessage>;
  phase: "restoring" | "ready" | "sending" | "reconnecting" | "disconnected" | "failed" | "expired" | "unauthorized" | "full" | "invalid";
  interruptedAssistantIds?: string[];
};
const storageKey = "shipshop:admin:conversation";
const api = "/api/admin/chat";
class AdminHttpError extends Error {
  status: number;
  constructor(status: number) { super("Admin chat request failed."); this.status = status; }
}
async function request(url: RequestInfo | URL, init?: RequestInit) {
  const response = await fetch(url, { ...init, cache: "no-store" });
  if (!response.ok) throw new AdminHttpError(response.status);
  return response;
}

class AdminTransport extends WorkflowChatTransport<AdminUIMessage> {
  readonly resumeStreamIsReplay = true;
  revision = 0;
  runId?: string;
  constructor() {
    super({
      api,
      prepareSendMessagesRequest: ({ id, messages }) => ({
        headers: { "Content-Type": "application/json" },
        body: { id, expectedRevision: this.revision, message: messages.at(-1) },
      }),
      onChatSendMessage: response => {
        this.runId = response.headers.get("x-workflow-run-id") ?? undefined;
        const revision = response.headers.get("x-admin-revision");
        if (revision !== null) this.revision = Number(revision);
      },
      prepareReconnectToStreamRequest: ({ id }) => {
        if (!this.runId) throw new Error("Missing admin response.");
        return { api: `${api}/${encodeURIComponent(this.runId)}/stream?id=${encodeURIComponent(id)}` };
      },
      // Installed transport appends a second question mark to prepared URLs.
      fetch: (url, init) => request(typeof url === "string" ? url.replace("?startIndex=", "&startIndex=") : url, init),
    });
  }
}

export function createAdminClient(publish: (view: AdminView) => void) {
  let chat: AdminView["chat"];
  let conversationId: string | undefined;
  let transport: AdminTransport;
  let phase: AdminView["phase"] = "restoring";
  let interruptedAssistantIds: string[] = [];
  let pending: { id: string; text: string } | undefined;
  let lifetime = new AbortController();
  let busy = false;
  const show = (next: AdminView["phase"]) => {
    phase = next;
    publish({ chat, phase, interruptedAssistantIds });
  };
  const forget = () => { try { sessionStorage.removeItem(storageKey); } catch { /* ID storage is optional. */ } };
  const stop = () => { lifetime.abort(); void chat?.stop(); };

  async function load(signal: AbortSignal, id?: string): Promise<Session> {
    if (id) conversationId = id;
    const response = await request(id ? `${api}/session?id=${encodeURIComponent(id)}` : `${api}/session`, id ? { signal } : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal,
    });
    const session: Session = await response.json();
    signal.throwIfAborted();
    if (id && session.id !== id) throw new AdminHttpError(404);
    conversationId = session.id;
    if (!chat || chat.id !== session.id) {
      transport = new AdminTransport();
      chat = new Chat<AdminUIMessage>({ id: session.id, transport });
    }
    transport.revision = session.revision;
    transport.runId = session.activeTurn?.runId;
    chat.clearError();
    chat.messages = session.messages;
    interruptedAssistantIds = session.interruptedAssistantIds ?? [];
    if (pending && session.messages.some(message => message.id === pending?.id)) pending = undefined;
    try { sessionStorage.setItem(storageKey, session.id); } catch { /* Conversation still works in this tab. */ }
    return session;
  }

  async function recover(signal: AbortSignal, id: string) {
    let session = await load(signal, id);
    if (session.activeTurn) {
      show("reconnecting");
      if (!session.activeTurn.runId) session = await load(signal, id);
      if (session.activeTurn?.runId) {
        await chat!.resumeStream();
        signal.throwIfAborted();
        if (chat!.error instanceof AdminHttpError && chat!.error.status === 401) throw chat!.error;
        session = await load(signal, id);
      }
    }
    return session;
  }

  async function run(action: "restore" | "reset" | "retry" | "send", text?: string) {
    if (busy && action !== "reset") return;
    if (action === "send" && (!chat || pending || !text || (phase !== "ready" && phase !== "failed"))) return;
    if (action === "reset" || action === "restore") {
      stop(); lifetime = new AbortController();
      pending = undefined;
      if (action === "reset") { chat = undefined; conversationId = undefined; forget(); }
    }
    const { signal } = lifetime;
    busy = true;
    try {
      let session: Session | undefined;
      if (action === "restore" || action === "reset") {
        show("restoring");
        let saved: string | undefined;
        try { saved = action === "restore" ? sessionStorage.getItem(storageKey) ?? undefined : undefined; } catch { /* Optional. */ }
        if (saved && !/^[a-f0-9-]{36}$/.test(saved)) { forget(); saved = undefined; }
        session = saved ? await recover(signal, saved) : await load(signal);
      } else if (action === "retry") {
        show("reconnecting");
        const id = chat?.id ?? conversationId;
        if (id) session = await recover(signal, id);
        else session = await load(signal);
      }
      signal.throwIfAborted();
      if (!chat) return;
      if (session?.activeTurn) return show("disconnected");
      if (action === "send") pending = { id: chat.generateId(), text: text! };
      if (pending && (action === "send" || action === "retry")) {
        show("sending");
        const submittedId = pending.id;
        await chat.sendMessage({ id: submittedId, role: "user", parts: [{ type: "text", text: pending.text }] });
        signal.throwIfAborted();
        const error = chat.error;
        if (error instanceof AdminHttpError && (error.status === 400 || error.status === 413)) {
          pending = undefined;
          chat.messages = chat.messages.filter(message => message.id !== submittedId);
          return show(error.status === 413 ? "full" : "invalid");
        }
        if (error instanceof AdminHttpError && error.status !== 409) throw error;
        if (error instanceof TypeError) throw error;
        session = await recover(signal, chat.id);
      }
      signal.throwIfAborted();
      show(session?.activeTurn || pending ? "disconnected" : session?.lastTurnState === "failed" ? "failed" : "ready");
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof AdminHttpError && error.status === 401) {
        void chat?.stop(); chat = undefined; conversationId = undefined; pending = undefined; interruptedAssistantIds = []; forget();
        return show("unauthorized");
      }
      show(error instanceof AdminHttpError && error.status === 404 ? "expired" : "disconnected");
    } finally { if (!signal.aborted) busy = false; }
  }
  return { restore: () => run("restore"), reset: () => run("reset"), retry: () => run("retry"), send: (text: string) => run("send", text.trim()), stop };
}
