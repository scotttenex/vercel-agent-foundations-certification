import { useState } from "react";
import { useChat } from "@ai-sdk/react";
import type { ShoppingView } from "@/lib/shopping-client";
import { ShoppingToolResult } from "@/components/shopping-tool-result";
import { ReturnCard } from "@/components/shopping-return-result";
import { returnTaskSchema } from "@/lib/return-contract";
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
  type PromptInputMessage,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";

type NoticeProps = Pick<ShoppingView, "phase" | "pendingText"> & { onRetry: () => void };

const notices = {
  restoring: "Restoring your chat…",
  resetting: "Starting a new chat…",
  reconnecting: "Reconnecting to your chat…",
  sending: "Finding an answer…",
  pending: "This message hasn’t been confirmed. Retry to check and send it if needed.",
  disconnected: "We lost the connection. Retry to check your chat.",
  failed: "We couldn’t finish that response. You can send another message.",
  expired: "This chat has expired. Start a new chat to continue.",
  invalid: "This chat can’t continue. Start a new chat to send your message.",
  full: "This chat is full. Start a new chat to continue.",
  unsupported: "To use shopping chat, open this site over HTTPS in a modern browser that supports Web Locks.",
  "storage-error": "We couldn’t save your message. Enable browser storage and retry.",
  "reset-error": "We couldn’t start a new chat. Select New chat to try again.",
};

export function ShoppingNotice({ phase, pendingText, onRetry }: NoticeProps) {
  if (phase === "ready") return null;
  if (phase === "restoring" || phase === "resetting" || phase === "reconnecting" || phase === "sending") {
    return <p role="status" className="text-sm text-muted-foreground">{notices[phase]}</p>;
  }
  return (
    <div role="alert" className="space-y-2 text-sm">
      <p className="text-destructive">{notices[phase]}</p>
      {pendingText && <p className="whitespace-pre-wrap wrap-anywhere">{pendingText}</p>}
      {(phase === "pending" || phase === "disconnected" || phase === "storage-error") && (
        <button type="button" className="underline underline-offset-4" onClick={onRetry}>Retry</button>
      )}
    </div>
  );
}

type AgentChatProps = NoticeProps & Pick<ShoppingView, "interruptedAssistantIds" | "returnReferences"> & {
  chat: NonNullable<ShoppingView["chat"]>;
  onSend: (text: string) => Promise<void>;
  onProductNavigate: () => void;
};

export function AgentChat({ chat, phase, pendingText, interruptedAssistantIds = [], returnReferences = [], onSend, onRetry, onProductNavigate }: AgentChatProps) {
  const [input, setInput] = useState("");
  const { messages, status } = useChat({ chat });
  const busy = status === "submitted" || status === "streaming";
  const disabled = busy || (phase !== "ready" && phase !== "failed");
  const receivedActions = new Set(messages.flatMap(message => message.parts.flatMap(part => {
    if ((part.type === "tool-returnOrder" || (part.type === "dynamic-tool" && part.toolName === "returnOrder")) && part.state === "output-available") {
      const result = returnTaskSchema.safeParse(part.output);
      if (result.success) return [result.data.actionId];
    }
    return [];
  })));

  const handleSubmit = async (message: PromptInputMessage) => {
    const text = message.text.trim();
    if (!text || disabled) return;
    setInput("");
    await onSend(text);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <Conversation className="flex-1" aria-label="Shopping conversation">
        <ConversationContent>
          {messages.length === 0 && phase === "ready" && (
            <ConversationEmptyState
              title="Find something you’ll love"
              description="Ask about products or start a return with your order number and reason."
            />
          )}
          {messages.map(message => (
            <Message key={message.id} from={message.role}>
              <MessageContent>
                <span className="sr-only">{message.role === "user" ? "You" : "Shop assistant"}</span>
                {message.parts.map((part, index) => {
                  if (part.type === "text") {
                    return <MessageResponse key={`${message.id}-${index}`}>{part.text}</MessageResponse>;
                  }
                  if (part.type === "tool-returnOrder" || part.type === "tool-searchProducts" || part.type === "tool-getAllCategories" || part.type === "tool-getProductDetails" || part.type === "dynamic-tool") {
                    return <ShoppingToolResult key={part.toolCallId} part={part} active={busy && message.id === messages.at(-1)?.id} onProductNavigate={onProductNavigate} />;
                  }
                  return null;
                })}
                {message.role === "assistant" && interruptedAssistantIds.includes(message.id) && (
                  <p role="status" className="text-sm text-muted-foreground">This response was interrupted.</p>
                )}
              </MessageContent>
            </Message>
          ))}
          {returnReferences.filter(reference => !receivedActions.has(reference.actionId)).map(reference => (
            <ReturnCard key={reference.actionId} referenceOnly initial={{ ...reference, status: "queued", message: "Restoring return status." }} />
          ))}
          {status === "streaming" ? (
            <p role="status" className="text-sm text-muted-foreground">Replying…</p>
          ) : (
            <ShoppingNotice phase={phase} pendingText={pendingText} onRetry={onRetry} />
          )}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      <div className="border-t p-3">
        <PromptInput onSubmit={handleSubmit}>
          <PromptInputBody>
            <PromptInputTextarea
              aria-label="Message the shopping assistant"
              value={input}
              onChange={event => setInput(event.currentTarget.value)}
              placeholder="Ask about products or returns"
              disabled={disabled}
              maxLength={4000}
            />
          </PromptInputBody>
          <PromptInputFooter>
            <PromptInputTools />
            <PromptInputSubmit
              aria-label="Send message"
              status={status}
              disabled={disabled || !input.trim()}
            />
          </PromptInputFooter>
        </PromptInput>
      </div>
    </div>
  );
}
