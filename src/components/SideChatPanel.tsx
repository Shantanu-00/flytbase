"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  Loader2,
  SquarePen,
  Square,
  X,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { FrameDTO } from "./types";
import { formatShortSimTime } from "@/lib/video/telemetry";
import type { ZoomResult } from "@/lib/vision/sam";
import { ZoomPlayer } from "./ZoomPlayer";

const FRAME_CITATION = /\[Frame\s*#(\d+)[^\]]*\]/gi;

/** Frame citations become markdown links with a frame: scheme, rendered as chips. */
function linkifyCitations(text: string): string {
  return text.replace(FRAME_CITATION, (_m, id: string) => `[#${id}](frame:${id})`);
}

function citedFrameIds(text: string): number[] {
  return [...new Set([...text.matchAll(FRAME_CITATION)].map((m) => Number(m[1])))];
}

/** Present-tense (running) and past-tense (done) labels per tool. */
const TOOL_LABELS: Record<string, { running: string; done: string }> = {
  get_day_memory: { running: "Reading day memory", done: "Read day memory" },
  search_frames: { running: "Searching frames", done: "Searched frames" },
  correlate_entity: { running: "Looking up entity", done: "Looked up entity" },
  get_alerts: { running: "Checking alerts", done: "Checked alerts" },
  get_missions_and_logs: { running: "Reading patrol logs", done: "Read patrol logs" },
  zoom_on_object: { running: "Tracking object", done: "Tracked object" },
};

const SUGGESTED_QUESTIONS = [
  "What happened today?",
  "How many times did the blue Ford F150 enter today?",
  "Why was there an alert at midnight?",
  "Zoom in on the number plate of the truck at the main gate",
];

const MAX_CHARS = 2000;
const CHAR_HINT_THRESHOLD = 1800;
const NEAR_BOTTOM_PX = 80;
const MAX_TEXTAREA_ROWS = 5;
const TEXTAREA_LINE_PX = 20;

interface SideChatPanelProps {
  frames: FrameDTO[];
  onHighlightFrames: (frameIds: number[], label: string) => void;
  onSelectFrameById: (frameId: number) => void;
  onClose: () => void;
}

interface ToolPartShape {
  type: string;
  state?: string;
  input?: { target?: string; frameId?: number };
  output?: {
    totalMatches?: number;
    frames?: Array<{ frameId: number }>;
  };
  errorText?: string;
}

function TypingIndicator() {
  return (
    <div className="flex items-center gap-1 py-1" aria-label="Analyst is typing">
      {[0, 150, 300].map((delay) => (
        <span
          key={delay}
          className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-500"
          style={{ animationDelay: `${delay}ms`, animationDuration: "1s" }}
        />
      ))}
    </div>
  );
}

function AssistantAvatar() {
  return (
    <div className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-cyan-500/15 text-[10px] font-semibold text-cyan-300">
      A
    </div>
  );
}

export function SideChatPanel({
  frames,
  onHighlightFrames,
  onSelectFrameById,
  onClose,
}: SideChatPanelProps) {
  const [input, setInput] = useState("");
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [dismissedError, setDismissedError] = useState<Error | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const nearBottomRef = useRef(true);

  const transport = useMemo(() => new DefaultChatTransport({ api: "/api/chat" }), []);

  const { messages, sendMessage, status, setMessages, error, clearError, stop } = useChat({
    transport,
  });

  const isBusy = status === "submitted" || status === "streaming";

  const chatError = useMemo(() => {
    if (!error || error === dismissedError) return null;
    const raw = error.message?.trim() ?? "";
    let message = raw;
    try {
      const json = JSON.parse(raw) as { error?: string };
      message = json.error?.trim() || raw;
    } catch {
      // not JSON; use raw text
    }
    const isRateLimit = /\b429\b|rate.?limit|too many requests|quota/i.test(raw);
    return {
      isRateLimit,
      message:
        message ||
        (isRateLimit
          ? "Too many requests. Wait a moment and try again."
          : "The request could not be completed. Try again."),
    };
  }, [error, dismissedError]);

  const frameMap = useMemo(() => new Map(frames.map((f) => [f.id, f])), [frames]);

  // --- Scrolling ---------------------------------------------------------

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    nearBottomRef.current = near;
    setIsNearBottom(near);
  };

  // Follow the stream only when the user is already at the bottom.
  useEffect(() => {
    if (nearBottomRef.current) scrollToBottom("auto");
  }, [messages, status, chatError, scrollToBottom]);

  // --- Composer ----------------------------------------------------------

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const max = TEXTAREA_LINE_PX * MAX_TEXTAREA_ROWS + 16;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, [input]);

  const send = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || isBusy) return;
    clearError();
    setDismissedError(null);
    nearBottomRef.current = true;
    setIsNearBottom(true);
    void sendMessage({ text: trimmed });
    // Scroll after the user message renders.
    requestAnimationFrame(() => scrollToBottom("smooth"));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    send(input);
    setInput("");
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!input.trim() || isBusy) return;
      send(input);
      setInput("");
    }
  };

  const handleNewChat = () => {
    if (isBusy) void stop();
    clearError();
    setDismissedError(null);
    setMessages([]);
    setInput("");
    nearBottomRef.current = true;
    setIsNearBottom(true);
    textareaRef.current?.focus();
  };

  const dismissError = () => {
    setDismissedError(error ?? null);
    clearError();
  };

  // --- Rendering helpers -------------------------------------------------

  const renderAnswer = (text: string) => (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={(url) => url}
      components={{
        a: ({ href, children }) => {
          const frameId = href?.startsWith("frame:") ? Number(href.slice(6)) : null;
          if (frameId) {
            const matched = frameMap.get(frameId);
            return (
              <button
                type="button"
                onClick={() => onSelectFrameById(frameId)}
                className="mx-0.5 inline-flex items-center rounded bg-cyan-500/10 px-1.5 py-px align-baseline font-mono text-[11px] text-cyan-300 transition-colors hover:bg-cyan-500/20"
              >
                #{frameId}
                {matched ? ` ${formatShortSimTime(matched.simulatedTimestamp)}` : ""}
              </button>
            );
          }
          return (
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="text-cyan-300 underline underline-offset-2"
            >
              {children}
            </a>
          );
        },
        p: ({ children }) => <p className="my-2 first:mt-0 last:mb-0">{children}</p>,
        ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-4">{children}</ul>,
        ol: ({ children }) => <ol className="my-2 list-decimal space-y-1 pl-4">{children}</ol>,
        li: ({ children }) => <li className="pl-0.5 marker:text-slate-500">{children}</li>,
        strong: ({ children }) => <strong className="font-semibold text-slate-100">{children}</strong>,
        h1: ({ children }) => <div className="mb-1 mt-3 font-semibold text-slate-100">{children}</div>,
        h2: ({ children }) => <div className="mb-1 mt-3 font-semibold text-slate-100">{children}</div>,
        h3: ({ children }) => <div className="mb-1 mt-3 font-semibold text-slate-100">{children}</div>,
        code: ({ children }) => (
          <code className="rounded bg-[#151b24] px-1 py-px font-mono text-[12px] text-slate-200">
            {children}
          </code>
        ),
        table: ({ children }) => (
          <div className="my-2 overflow-x-auto rounded-lg border border-[#1a212c]">
            <table className="w-full border-collapse text-[12px]">{children}</table>
          </div>
        ),
        th: ({ children }) => (
          <th className="border-b border-[#1a212c] px-2 py-1 text-left font-medium text-slate-300">
            {children}
          </th>
        ),
        td: ({ children }) => (
          <td className="border-b border-[#1a212c] px-2 py-1 align-top last:border-b-0">{children}</td>
        ),
      }}
    >
      {linkifyCitations(text)}
    </ReactMarkdown>
  );

  /** Thumbnails of every frame an answer cites, so the evidence is visible in the chat itself. */
  const renderCitedFrames = (ids: number[]) => {
    const shown = ids.map((id) => frameMap.get(id)).filter((f): f is FrameDTO => Boolean(f));
    if (shown.length === 0) return null;
    return (
      <div className="mt-3">
        <div className="grid grid-cols-3 gap-2">
          {shown.slice(0, 6).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => onSelectFrameById(f.id)}
              className="group relative overflow-hidden rounded-lg border border-[#1a212c] transition-colors hover:border-cyan-500/50"
              title={f.sceneCaption}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={f.thumbnailDataUrl} alt="" className="aspect-video w-full object-cover" />
              <span className="absolute inset-x-0 bottom-0 bg-black/60 px-1.5 py-0.5 text-left font-mono text-[10px] text-slate-200">
                #{f.id} {formatShortSimTime(f.simulatedTimestamp)}
              </span>
            </button>
          ))}
        </div>
        {shown.length > 1 && (
          <button
            type="button"
            onClick={() =>
              onHighlightFrames(
                shown.map((f) => f.id),
                `Cited in chat: ${shown.length} frame(s)`,
              )
            }
            className="mt-2 text-[12px] text-slate-400 transition-colors hover:text-cyan-300"
          >
            Show {shown.length} cited frames in grid
          </button>
        )}
      </div>
    );
  };

  const renderToolRow = (part: ToolPartShape, key: string) => {
    const toolName = part.type.replace("tool-", "");
    const labels = TOOL_LABELS[toolName] ?? { running: `Running ${toolName}`, done: toolName };
    const done = part.state === "output-available";
    const failed = part.state === "output-error";
    const matchedIds = part.output?.frames?.map((f) => f.frameId) ?? [];
    const count = part.output?.totalMatches;

    return (
      <div key={key} className="flex min-w-0 items-center gap-2 text-[12px] text-slate-500">
        {failed ? (
          <AlertCircle className="h-3 w-3 shrink-0 text-slate-500" />
        ) : done ? (
          <Check className="h-3 w-3 shrink-0 text-slate-500" />
        ) : (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-cyan-400" />
        )}
        <span className="truncate">
          {failed ? `${labels.running} failed` : done ? labels.done : `${labels.running}…`}
          {done && typeof count === "number"
            ? ` · ${count} result${count === 1 ? "" : "s"}`
            : ""}
        </span>
        {done && matchedIds.length > 0 && (
          <button
            type="button"
            onClick={() =>
              onHighlightFrames(matchedIds, `${toolName}: ${matchedIds.length} frame(s)`)
            }
            className="ml-auto shrink-0 text-slate-400 transition-colors hover:text-cyan-300"
          >
            Show in grid
          </button>
        )}
      </div>
    );
  };

  const renderZoomPart = (part: ToolPartShape & { output?: unknown }, key: string) => {
    if (part.state === "output-available" && part.output) {
      return (
        <div key={key} className="overflow-hidden rounded-lg">
          <ZoomPlayer result={part.output as ZoomResult} />
        </div>
      );
    }
    if (part.state === "output-error") {
      return (
        <div key={key} className="flex items-center gap-2 text-[12px] text-slate-500">
          <AlertCircle className="h-3 w-3 shrink-0" />
          <span className="truncate">Zoom failed{part.errorText ? `: ${part.errorText}` : ""}</span>
        </div>
      );
    }
    return (
      <div key={key} className="flex min-w-0 items-center gap-2 text-[12px] text-slate-500">
        <Loader2 className="h-3 w-3 shrink-0 animate-spin text-cyan-400" />
        <span className="truncate">
          Tracking “{part.input?.target ?? "object"}”
          {part.input?.frameId ? ` in frame #${part.input.frameId}` : ""} with SAM 3.1…
        </span>
      </div>
    );
  };

  const lastMessage = messages[messages.length - 1];
  const lastAssistantHasContent =
    lastMessage?.role === "assistant" &&
    lastMessage.parts.some(
      (p) => (p.type === "text" && p.text.trim().length > 0) || p.type.startsWith("tool-"),
    );
  const showTyping = isBusy && !lastAssistantHasContent;
  const showCharHint = input.length >= CHAR_HINT_THRESHOLD;

  return (
    <aside className="flex h-full min-h-0 flex-col bg-[#0b0f15] text-slate-200">
      {/* Header */}
      <header className="flex shrink-0 items-center gap-3 border-b border-[#1a212c] px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-[13px] font-semibold text-slate-100">Analyst</h2>
          <p className="truncate text-[12px] text-slate-500">Ask about today&apos;s patrols</p>
        </div>
        <button
          type="button"
          onClick={handleNewChat}
          disabled={messages.length === 0 && !chatError}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-[#151b24] hover:text-slate-200 disabled:pointer-events-none disabled:opacity-40"
          title="New chat"
          aria-label="New chat"
        >
          <SquarePen className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={onClose}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-[#151b24] hover:text-slate-200"
          title="Close"
          aria-label="Close chat"
        >
          <X className="h-4 w-4" />
        </button>
      </header>

      {/* Message list */}
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="h-full overflow-y-auto overscroll-contain px-4 py-4"
        >
          {messages.length === 0 ? (
            <div className="flex flex-col gap-3 pt-2">
              <p className="text-[13px] leading-relaxed text-slate-400">
                I can search indexed frames, correlate vehicles and people, explain alerts, and zoom
                in on objects. Try one of these:
              </p>
              <div className="flex flex-col gap-2">
                {SUGGESTED_QUESTIONS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    disabled={isBusy}
                    onClick={() => send(q)}
                    className="rounded-lg border border-[#1a212c] px-3 py-2 text-left text-[13px] text-slate-300 transition-colors hover:border-[#263040] hover:bg-[#0f141b] hover:text-slate-100 disabled:opacity-50"
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {messages.map((message) => {
                if (message.role === "user") {
                  const text = message.parts
                    .map((p) => (p.type === "text" ? p.text : ""))
                    .join("");
                  return (
                    <div key={message.id} className="flex justify-end">
                      <div className="max-w-[90%] whitespace-pre-wrap break-words rounded-lg bg-[#161d27] px-3 py-2 text-[13px] leading-relaxed text-slate-100">
                        {text}
                      </div>
                    </div>
                  );
                }

                const fullText = message.parts
                  .map((p) => (p.type === "text" ? p.text : ""))
                  .join(" ");
                const toolParts = message.parts
                  .map((p, idx) => ({ p, idx }))
                  .filter(({ p }) => p.type.startsWith("tool-") && p.type !== "tool-zoom_on_object");
                const isLast = message.id === lastMessage?.id;
                const isEmpty =
                  !message.parts.some(
                    (p) =>
                      (p.type === "text" && p.text.trim().length > 0) || p.type.startsWith("tool-"),
                  );

                return (
                  <div key={message.id} className="flex max-w-[90%] gap-3">
                    <AssistantAvatar />
                    <div className="min-w-0 flex-1">
                      {toolParts.length > 0 && (
                        <div className="mb-2 flex flex-col gap-1">
                          {toolParts.map(({ p, idx }) =>
                            renderToolRow(p as unknown as ToolPartShape, `${message.id}-${idx}`),
                          )}
                        </div>
                      )}
                      <div className="flex flex-col gap-3 text-[13px] leading-relaxed text-slate-300">
                        {message.parts.map((part, idx) => {
                          const key = `${message.id}-${idx}`;
                          if (part.type === "text") {
                            return part.text.trim() ? <div key={key}>{renderAnswer(part.text)}</div> : null;
                          }
                          if (part.type === "tool-zoom_on_object") {
                            return renderZoomPart(part as unknown as ToolPartShape, key);
                          }
                          return null;
                        })}
                      </div>
                      {renderCitedFrames(citedFrameIds(fullText))}
                      {isEmpty && !(isBusy && isLast) && (
                        <p className="text-[13px] text-slate-500">No response was returned.</p>
                      )}
                    </div>
                  </div>
                );
              })}

              {showTyping && (
                <div className="flex gap-3">
                  <AssistantAvatar />
                  <TypingIndicator />
                </div>
              )}

              {chatError && (
                <div
                  role="alert"
                  className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-[12px] leading-relaxed ${
                    chatError.isRateLimit
                      ? "border-amber-500/30 bg-amber-500/5 text-amber-200"
                      : "border-[#1a212c] bg-[#0f141b] text-slate-400"
                  }`}
                >
                  <AlertCircle
                    className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                      chatError.isRateLimit ? "text-amber-400" : "text-slate-500"
                    }`}
                  />
                  <p className="min-w-0 flex-1 break-words">
                    {chatError.isRateLimit && (
                      <span className="font-medium text-amber-300">Rate limited. </span>
                    )}
                    {chatError.message}
                  </p>
                  <button
                    type="button"
                    onClick={dismissError}
                    className="shrink-0 rounded text-slate-500 transition-colors hover:text-slate-200"
                    aria-label="Dismiss error"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {!isNearBottom && messages.length > 0 && (
          <button
            type="button"
            onClick={() => scrollToBottom("smooth")}
            className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-[#1a212c] bg-[#0f141b] px-3 py-1 text-[12px] text-slate-300 shadow-lg shadow-black/40 transition-colors hover:text-slate-100"
          >
            <ArrowDown className="h-3 w-3" />
            Jump to latest
          </button>
        )}
      </div>

      {/* Composer */}
      <form onSubmit={handleSubmit} className="shrink-0 px-4 pb-4 pt-2">
        <div className="flex items-end gap-2 rounded-lg border border-[#1a212c] bg-[#0f141b] py-1 pl-3 pr-1 transition-colors focus-within:border-[#2a3546]">
          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            rows={1}
            maxLength={MAX_CHARS}
            placeholder="Ask about patrols, vehicles, alerts…"
            aria-label="Message the analyst"
            className="min-w-0 flex-1 resize-none bg-transparent py-1.5 text-[13px] leading-5 text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />
          {isBusy ? (
            <button
              type="button"
              onClick={() => void stop()}
              className="mb-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[#1a212c] text-slate-200 transition-colors hover:bg-[#232c3a]"
              title="Stop generating"
              aria-label="Stop generating"
            >
              <Square className="h-3 w-3 fill-current" />
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim()}
              className="mb-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-cyan-500 text-[#0b0f15] transition-colors hover:bg-cyan-400 disabled:bg-[#1a212c] disabled:text-slate-500"
              title="Send"
              aria-label="Send message"
            >
              <ArrowUp className="h-4 w-4" />
            </button>
          )}
        </div>
        <div className="mt-1.5 flex h-4 items-center justify-between px-1 text-[11px] text-slate-600">
          <span>Enter to send, Shift+Enter for a new line</span>
          {showCharHint && (
            <span className={input.length >= MAX_CHARS ? "text-amber-400" : "text-slate-500"}>
              {input.length}/{MAX_CHARS}
            </span>
          )}
        </div>
      </form>
    </aside>
  );
}
