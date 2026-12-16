"use client";

import { useCallback, useEffect, useState } from "react";
import { useChat } from "@ai-sdk/react";
import { isToolUIPart } from "ai";
import { ArrowUpRight, ChartColumn, Headset, LockKeyhole, Package, Plus } from "lucide-react";
import { createAdminClient, type AdminView } from "@/lib/admin-client";
import { AdminToolResult } from "@/components/admin-tool-result";
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
} from "@/components/ai-elements/prompt-input";
import { Suggestion } from "@/components/ai-elements/suggestion";
import { Button } from "@/components/ui/button";

const suggestions = [
  { text: "Show me low-stock items", Icon: Package },
  { text: "What were yesterday's top sellers?", Icon: ChartColumn },
  { text: "Show me open urgent tickets", Icon: Headset },
];

// Operational record text must not cause network requests through Markdown.
// Product images are rendered separately from validated catalog tool results.
const adminMarkdownComponents = { img: () => null };

const notices = {
  restoring: "Restoring your conversation…",
  sending: "Waiting for a response…",
  reconnecting: "Reconnecting to your conversation…",
  disconnected: "Connection lost. Reconnect to check your last message.",
  failed: "We couldn’t finish the last answer. You can ask another question.",
  expired: "This conversation has expired. Start a new conversation to continue.",
  unauthorized: "Your session has ended. Redirecting to sign in…",
  full: "This conversation is full. Start a new conversation to continue.",
  invalid: "We couldn’t send that message. Start a new conversation to try again.",
};

type AdminClient = ReturnType<typeof createAdminClient>;

function AdminNotice({ phase, retry }: { phase: AdminView["phase"]; retry: AdminClient["retry"] }) {
  if (phase === "ready") return null;
  if (phase === "restoring" || phase === "sending" || phase === "reconnecting" || phase === "unauthorized") {
    return <p role="status" className="text-sm text-muted-foreground">{notices[phase]}</p>;
  }
  return (
    <div role="alert" className="space-y-2 text-sm">
      <p>{notices[phase]}</p>
      {phase === "disconnected" && (
        <Button type="button" variant="outline" className="min-h-11" onClick={retry}>Reconnect</Button>
      )}
    </div>
  );
}

type ConversationProps = AdminView & {
  chat: NonNullable<AdminView["chat"]>;
  client: Pick<AdminClient, "send" | "retry">;
  onSessionEnded?: () => void;
};

export function AdminConversation({ chat, phase, interruptedAssistantIds = [], client, onSessionEnded }: ConversationProps) {
  const [input, setInput] = useState("");
  const [operationAccess, setOperationAccess] = useState(true);
  const { messages, status } = useChat({ chat });
  const busy = status === "submitted" || status === "streaming";
  const disabled = busy || (phase !== "ready" && phase !== "failed");
  const onAccessLost = useCallback(() => {
    setOperationAccess(false);
    onSessionEnded?.();
  }, [onSessionEnded]);

  function submit(value: string) {
    const text = value.trim();
    if (disabled || !text || text.length > 4000) return;
    setInput("");
    return client.send(text);
  }

  return (
    <>
      <Conversation className="min-h-0 min-w-0" aria-label="Admin conversation">
        <ConversationContent className="min-w-0 gap-5 p-3 sm:p-5">
          {messages.length === 0 && (
            <ConversationEmptyState className="mx-auto h-auto max-w-md items-stretch p-0 text-left sm:py-8">
              <h2 className="text-lg font-semibold tracking-tight">What would you like to check?</h2>
              {suggestions.map(({ text, Icon }) => (
                <Suggestion
                  key={text}
                  suggestion={text}
                  onClick={submit}
                  disabled={disabled}
                  className="h-auto min-h-11 w-full min-w-0 justify-start gap-3 rounded-lg px-3 py-3 text-left whitespace-normal"
                >
                  <Icon aria-hidden="true" />
                  <span className="min-w-0 flex-1">{text}</span>
                  <ArrowUpRight aria-hidden="true" className="text-muted-foreground" />
                </Suggestion>
              ))}
            </ConversationEmptyState>
          )}
          {messages.map(message => {
            const interrupted = interruptedAssistantIds.includes(message.id);
            const active = busy && message.id === messages.at(-1)?.id && !interrupted;
            return (
              <Message key={message.id} from={message.role} className="min-w-0 [&.is-assistant]:max-w-full">
                <MessageContent className="min-w-0 max-w-full wrap-anywhere group-[.is-assistant]:w-full">
                  <span className="sr-only">{message.role === "user" ? "You" : "Admin assistant"}</span>
                  {message.parts.map((part, index) => {
                    if (part.type === "text") {
                      return message.role === "user"
                        ? <p key={index} className="whitespace-pre-wrap">{part.text}</p>
                        : <MessageResponse key={index} isAnimating={active} components={adminMarkdownComponents} className="min-w-0 overflow-x-auto">{part.text}</MessageResponse>;
                    }
                    if (message.role === "assistant" && isToolUIPart(part)) {
                      return <AdminToolResult key={part.toolCallId} part={part} active={active} scope={{
                        conversationId: chat.id, assistantId: message.id, toolCallId: part.toolCallId,
                        access: operationAccess && phase !== "expired" && phase !== "unauthorized",
                        reconnecting: phase === "reconnecting" && message.id === messages.at(-1)?.id,
                        onAccessLost,
                      }} />;
                    }
                    return null;
                  })}
                  {interrupted && <p role="status" className="text-sm text-muted-foreground">This response was interrupted.</p>}
                </MessageContent>
              </Message>
            );
          })}
          {status === "streaming" ? (
            <p role="status" className="text-sm text-muted-foreground">Replying…</p>
          ) : (
            <AdminNotice phase={phase} retry={client.retry} />
          )}
        </ConversationContent>
        <ConversationScrollButton aria-label="Scroll to latest message" className="size-11" />
      </Conversation>

      <div className="shrink-0 border-t p-3">
        <PromptInput onSubmit={({ text }) => submit(text)}>
          <PromptInputBody>
            <PromptInputTextarea
              aria-label="Message the admin assistant"
              aria-describedby="admin-message-help"
              placeholder="Ask about the store…"
              value={input}
              onChange={event => setInput(event.currentTarget.value)}
              disabled={disabled}
              maxLength={4000}
              className="max-h-32 min-h-12"
            />
          </PromptInputBody>
          <PromptInputFooter>
            <span id="admin-message-help" className="text-sm font-normal">
              Enter to send <span className="hidden sm:inline">· </span>
              <span className="block sm:inline">Shift+Enter for a new line</span>
            </span>
            <PromptInputSubmit
              aria-label="Send message"
              className="size-11"
              disabled={disabled || !input.trim()}
              status={busy ? "submitted" : "ready"}
            />
          </PromptInputFooter>
        </PromptInput>
      </div>
    </>
  );
}

export function AdminAgentChat() {
  const [view, setView] = useState<AdminView>({ phase: "restoring" });
  const [client] = useState(() => createAdminClient(setView));
  const signIn = useCallback(() => window.location.replace("/admin/login"), []);

  useEffect(() => {
    // Skip Strict Mode’s discarded mount before creating a session.
    let mounted = true;
    queueMicrotask(() => { if (mounted) void client.restore(); });
    return () => {
      mounted = false;
      client.stop();
    };
  }, [client]);

  useEffect(() => {
    if (view.phase === "unauthorized") signIn();
  }, [view.phase, signIn]);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b px-3 py-1 sm:px-5">
        <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <LockKeyhole className="size-4" aria-hidden="true" /> Store data read-only
        </span>
        <Button
          type="button"
          variant="ghost"
          className="min-h-11 has-[>svg]:px-2"
          disabled={view.phase === "restoring" || view.phase === "unauthorized"}
          onClick={client.reset}
        >
          <Plus aria-hidden="true" /> New conversation
        </Button>
      </div>
      {view.chat && view.phase !== "unauthorized" && view.phase !== "expired" ? (
        <AdminConversation key={view.chat.id} {...view} chat={view.chat} client={client} onSessionEnded={signIn} />
      ) : (
        <div className="overflow-y-auto p-4">
          <AdminNotice phase={view.phase} retry={client.retry} />
        </div>
      )}
    </div>
  );
}
