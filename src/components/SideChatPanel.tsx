"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Filter,
  Loader2,
  Search,
  Send,
  Wrench,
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

const TOOL_LABELS: Record<string, string> = {
  get_day_memory: "day memory",
  search_frames: "frame search",
  correlate_entity: "entity lookup",
  get_alerts: "alerts",
  get_missions_and_logs: "patrol logs",
  zoom_on_object: "SAM 3.1 zoom",
};

interface SideChatPanelProps {
  frames: FrameDTO[];
  activeSearchQuery: string;
  onDirectSearch: (query: string) => void;
  onClearFilter: () => void;
  onHighlightFrames: (frameIds: number[], label: string) => void;
  onSelectFrameById: (frameId: number) => void;
}

const SUGGESTED_QUESTIONS = [
  "What happened today?",
  "How many times did the blue Ford F150 enter today?",
  "Why was there an alert at midnight?",
  "Zoom in on the number plate of the truck at the main gate",
];

const QUICK_FILTERS = ["truck", "person", "MAIN_GATE", "GARAGE", "00:01"];

export function SideChatPanel({
  frames,
  activeSearchQuery,
  onDirectSearch,
  onClearFilter,
  onHighlightFrames,
  onSelectFrameById,
}: SideChatPanelProps) {
  const [input, setInput] = useState("");
  const [searchInput, setSearchInput] = useState(activeSearchQuery);

  const transport = useMemo(
    () => new DefaultChatTransport({ api: "/api/chat" }),
    [],
  );

  const { messages, sendMessage, status, setMessages, error, clearError } =
    useChat({
      transport,
    });

  const isStreaming = status === "submitted" || status === "streaming";

  const parsedChatError = useMemo(() => {
    if (!error) return null;
    const raw = error.message?.trim();
    if (!raw) {
      return "Chat request could not be completed. Try again shortly.";
    }
    try {
      const json = JSON.parse(raw) as { error?: string };
      return json.error?.trim() || raw;
    } catch {
      return raw;
    }
  }, [error]);

  const frameMap = useMemo(
    () => new Map(frames.map((f) => [f.id, f])),
    [frames],
  );

  const handleChatSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || isStreaming) return;
    clearError();
    sendMessage({ text: trimmed });
    setInput("");
  };

  const handleDirectSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onDirectSearch(searchInput.trim());
  };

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
                className="mx-0.5 inline-flex items-center rounded border border-cyan-500/40 bg-cyan-500/10 px-1 py-px font-mono text-[10px] text-cyan-300 hover:bg-cyan-500/20"
              >
                #{frameId}
                {matched ? ` ${formatShortSimTime(matched.simulatedTimestamp)}` : ""}
              </button>
            );
          }
          return (
            <a href={href} target="_blank" rel="noreferrer" className="text-cyan-300 underline">
              {children}
            </a>
          );
        },
        p: ({ children }) => <p className="my-1">{children}</p>,
        ul: ({ children }) => <ul className="my-1 list-disc space-y-0.5 pl-4">{children}</ul>,
        ol: ({ children }) => <ol className="my-1 list-decimal space-y-0.5 pl-4">{children}</ol>,
        strong: ({ children }) => <strong className="font-semibold text-slate-50">{children}</strong>,
        h1: ({ children }) => <div className="mt-1 font-semibold text-slate-100">{children}</div>,
        h2: ({ children }) => <div className="mt-1 font-semibold text-slate-100">{children}</div>,
        h3: ({ children }) => <div className="mt-1 font-semibold text-slate-100">{children}</div>,
        code: ({ children }) => <code className="rounded bg-[#0a0e14] px-1 font-mono text-[10px]">{children}</code>,
        table: ({ children }) => (
          <div className="my-1 overflow-x-auto">
            <table className="w-full border-collapse text-[10px]">{children}</table>
          </div>
        ),
        th: ({ children }) => <th className="border-b border-[#232c3b] px-1 py-0.5 text-left text-slate-300">{children}</th>,
        td: ({ children }) => <td className="border-b border-[#1c2330] px-1 py-0.5 align-top">{children}</td>,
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
      <div className="mt-1.5">
        <div className="grid grid-cols-3 gap-1">
          {shown.slice(0, 6).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => onSelectFrameById(f.id)}
              className="group relative overflow-hidden rounded-sm border border-[#1c2330] hover:border-cyan-500/60"
              title={f.sceneCaption}
            >
              <img src={f.thumbnailDataUrl} alt="" className="aspect-video w-full object-cover" />
              <span className="absolute inset-x-0 bottom-0 bg-black/70 px-1 font-mono text-[9px] text-slate-200">
                #{f.id} {formatShortSimTime(f.simulatedTimestamp)}
              </span>
            </button>
          ))}
        </div>
        {shown.length > 1 && (
          <button
            type="button"
            onClick={() => onHighlightFrames(shown.map((f) => f.id), `Cited in chat: ${shown.length} frame(s)`)}
            className="mt-1 font-mono text-[10px] text-cyan-300 hover:underline"
          >
            Show {shown.length} cited frame{shown.length === 1 ? "" : "s"} in grid
          </button>
        )}
      </div>
    );
  };

  return (
    <aside className="flex h-full flex-col border-l border-[#1c2330] bg-[#0d1219]">
      {/* Frame Filter Bar */}
      <div className="border-b border-[#1c2330] p-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
            Search and query
          </h2>
          {messages.length > 0 && (
            <button
              type="button"
              onClick={() => {
                clearError();
                setMessages([]);
              }}
              className="text-[11px] text-slate-400 hover:text-slate-200"
            >
              Clear
            </button>
          )}
        </div>

        <form onSubmit={handleDirectSearchSubmit} className="mt-2 flex gap-1.5">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search frames (truck, MAIN_GATE, 00:01)"
              className="w-full rounded border border-[#232c3b] bg-[#0a0e14] py-1.5 pl-8 pr-7 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-500 focus:outline-none"
            />
            {(searchInput || activeSearchQuery) && (
              <button
                type="button"
                onClick={() => {
                  setSearchInput("");
                  onClearFilter();
                }}
                className="absolute right-2 top-1.5 text-slate-500 hover:text-slate-200"
                title="Clear filter"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <button
            type="submit"
            className="rounded border border-[#232c3b] bg-[#141b26] px-2.5 py-1.5 text-xs text-slate-300 hover:bg-[#1b2433]"
            title="Filter frame index"
          >
            <Filter className="h-3.5 w-3.5" />
          </button>
        </form>

        <div className="mt-2 flex flex-wrap gap-1">
          {QUICK_FILTERS.map((tag) => (
            <button
              key={tag}
              type="button"
              onClick={() => {
                setSearchInput(tag);
                onDirectSearch(tag);
              }}
              className={`rounded border px-2 py-0.5 font-mono text-[10px] ${
                activeSearchQuery === tag
                  ? "border-cyan-500/60 bg-cyan-500/15 text-cyan-200"
                  : "border-[#232c3b] bg-[#0a0e14] text-slate-400 hover:text-slate-200"
              }`}
            >
              {tag}
            </button>
          ))}
        </div>
      </div>

      {/* Conversation Thread */}
      <div className="flex-1 space-y-2.5 overflow-y-auto p-3">
        {messages.length === 0 && (
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-slate-400">
              Sample queries
            </div>
            {SUGGESTED_QUESTIONS.map((q) => (
              <button
                key={q}
                type="button"
                disabled={isStreaming}
                onClick={() => {
                  clearError();
                  sendMessage({ text: q });
                }}
                className="block w-full rounded border border-[#1c2330] bg-[#111722] px-2.5 py-1.5 text-left text-xs text-slate-300 hover:border-cyan-500/50 hover:text-slate-100"
              >
                {q}
              </button>
            ))}
          </div>
        )}

        {messages.map((message) => (
          <div
            key={message.id}
            className={`rounded border p-2.5 text-xs leading-relaxed ${
              message.role === "user"
                ? "ml-6 border-cyan-500/30 bg-cyan-950/25 text-slate-100"
                : "border-[#1c2330] bg-[#111722] text-slate-200"
            }`}
          >
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              {message.role === "user" ? "Operator" : "Analyst"}
            </div>
            <div className="space-y-2">
              {message.parts.map((part, idx) => {
                if (part.type === "text") {
                  return message.role === "user" ? (
                    <div key={`${message.id}-${idx}`} className="whitespace-pre-wrap">
                      {part.text}
                    </div>
                  ) : (
                    <div key={`${message.id}-${idx}`}>{renderAnswer(part.text)}</div>
                  );
                }

                if (part.type === "tool-zoom_on_object") {
                  const zoomPart = part as {
                    state?: string;
                    input?: { target?: string; frameId?: number };
                    output?: ZoomResult;
                    errorText?: string;
                  };
                  if (zoomPart.state === "output-available" && zoomPart.output) {
                    return <ZoomPlayer key={`${message.id}-${idx}`} result={zoomPart.output} />;
                  }
                  return (
                    <div
                      key={`${message.id}-${idx}`}
                      className="flex items-center gap-1.5 rounded border border-[#1c2330] bg-[#0a0e14] px-2 py-1 font-mono text-[10px] text-slate-400"
                    >
                      {zoomPart.state === "output-error" ? (
                        <span className="text-amber-300">SAM 3.1 zoom failed: {zoomPart.errorText}</span>
                      ) : (
                        <>
                          <Loader2 className="h-3 w-3 animate-spin text-cyan-400" />
                          SAM 3.1 tracking “{zoomPart.input?.target ?? "object"}” through the clip
                          {zoomPart.input?.frameId ? ` of frame #${zoomPart.input.frameId}` : ""}…
                        </>
                      )}
                    </div>
                  );
                }

                if (part.type.startsWith("tool-")) {
                  const toolName = part.type.replace("tool-", "");
                  const toolPart = part as {
                    type: string;
                    state?: string;
                    output?: {
                      totalMatches?: number;
                      frames?: Array<{ frameId: number }>;
                    };
                  };
                  const matchedIds =
                    toolPart.output?.frames?.map((f) => f.frameId) ?? [];

                  return (
                    <div
                      key={`${message.id}-${idx}`}
                      className="flex items-center justify-between gap-2 rounded border border-[#1c2330] bg-[#0a0e14] px-2 py-1 font-mono text-[10px] text-slate-400"
                    >
                      <span className="inline-flex items-center gap-1 text-amber-300">
                        <Wrench className="h-3 w-3" />
                        {TOOL_LABELS[toolName] ?? toolName}
                        {toolPart.state === "output-available" &&
                        typeof toolPart.output?.totalMatches === "number"
                          ? ` (${toolPart.output.totalMatches})`
                          : ""}
                      </span>
                      {matchedIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            onHighlightFrames(
                              matchedIds,
                              `${toolName}: ${matchedIds.length} frame(s)`,
                            )
                          }
                          className="text-cyan-300 hover:underline"
                        >
                          Show {matchedIds.length} in grid
                        </button>
                      )}
                    </div>
                  );
                }

                return null;
              })}
              {message.role === "assistant" &&
                renderCitedFrames(
                  citedFrameIds(
                    message.parts
                      .map((p) => (p.type === "text" ? p.text : ""))
                      .join(" "),
                  ),
                )}
              {message.role === "assistant" &&
                message.parts.length === 0 &&
                !isStreaming && (
                  <p className="text-slate-400">
                    No text returned. Use the frame search bar above to inspect
                    indexed frames directly.
                  </p>
                )}
            </div>
          </div>
        ))}

        {parsedChatError && (
          <div className="rounded border border-amber-500/40 bg-amber-950/35 p-2.5 text-xs text-amber-100">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                <div>
                  <div className="font-medium text-amber-300">Rate limit</div>
                  <p className="mt-0.5 text-amber-100/90">{parsedChatError}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => clearError()}
                className="text-amber-300 hover:text-white"
                aria-label="Dismiss"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {isStreaming && (
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-400" />
            Analyst is checking the index...
          </div>
        )}
      </div>

      {/* Input */}
      <form
        onSubmit={handleChatSubmit}
        className="border-t border-[#1c2330] p-3"
      >
        <div className="flex gap-2">
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={isStreaming}
            placeholder="Ask about indexed patrols or alerts..."
            className="flex-1 rounded border border-[#232c3b] bg-[#0a0e14] px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-500 focus:outline-none disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={isStreaming || !input.trim()}
            className="inline-flex items-center justify-center rounded bg-cyan-600 px-3 py-1.5 text-white hover:bg-cyan-500 disabled:opacity-40"
          >
            <Send className="h-3.5 w-3.5" />
          </button>
        </div>
      </form>
    </aside>
  );
}
