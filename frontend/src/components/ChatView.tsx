"use client";

import type {
  DocumentDto,
  DocumentMatchDto,
  MessageDto,
  NoAnswerReason,
  SourceDto,
} from "@/lib/contract";
import type { ReactNode } from "react";
import { useRouter } from "next/navigation";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { askQuestion } from "@/lib/ask";
import { isConversationDetailDto } from "@/lib/contract";
import { useWorkspace } from "@/lib/workspace";
import { Answer } from "./Answer";
import { EvidencePanel } from "./EvidencePanel";
import { Button, cx, EmptyState, Icon, Notice, Spinner, useDismiss } from "./ui";

/**
 * The conversation.
 *
 * The streaming answer is kept in its own state rather than appended to the
 * message list as it arrives, so a partial answer is visibly in progress and
 * a failure mid-stream stays attached to it instead of leaving a truncated
 * message that looks finished.
 *
 * Rendering cost is bounded on purpose:
 *  - Tokens arrive far faster than the screen refreshes. They are buffered and
 *    committed at most once per animation frame, so a long answer costs about
 *    one render per frame instead of one per token.
 *  - Finished turns are memoised with stable callbacks, so while an answer
 *    streams only the streaming turn re-renders, not the whole transcript.
 */

interface PendingAnswer {
  question: string;
  text: string;
  sources: SourceDto[];
  matches: DocumentMatchDto[];
  rewrittenQuestion: string | null;
  done: boolean;
  error: string | null;
}

/** A clicked citation: which turn it was in, which of that turn's refs, and a counter. */
interface CitationSelection {
  turn: string;
  ref: string;
  pulse: number;
}

/** Turn key of the answer still streaming, which has no message id yet. */
const PENDING_TURN = "pending";

/** Matches Tailwind's `lg`: at and above it, sources are a column, not a drawer. */
const WIDE = "(min-width: 64rem)";

export function ChatView() {
  const {
    documents,
    documentsLoading,
    scope,
    generationAvailable,
    conversations,
    reloadConversations,
    activeConversationId,
    setActiveConversationId,
    conversationRequest,
  } = useWorkspace();

  const [messages, setMessages] = useState<MessageDto[]>([]);
  const [opening, setOpening] = useState(false);
  const [pending, setPending] = useState<PendingAnswer | null>(null);
  const [selection, setSelection] = useState<CitationSelection | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sourcesOpen, setSourcesOpen] = useState(false);

  const abort = useRef<AbortController | null>(null);
  const loadToken = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  /* ── per-frame token batching ──────────────────────────────────────────── */

  const buffer = useRef("");
  const frame = useRef(0);

  const flush = useCallback(() => {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = 0;
    const text = buffer.current;
    buffer.current = "";
    if (text) setPending((current) => (current ? { ...current, text: current.text + text } : current));
  }, []);

  const discardBuffer = useCallback(() => {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = 0;
    buffer.current = "";
  }, []);

  useEffect(() => discardBuffer, [discardBuffer]);

  /* ── opening conversations ─────────────────────────────────────────────── */

  const show = useCallback(
    async (id: string | null) => {
      abort.current?.abort();
      abort.current = null;
      discardBuffer();
      setPending(null);
      setSelection(null);
      setLoadError(null);
      setSourcesOpen(false);
      stickToBottom.current = true;

      // Last request wins: a slow response for a conversation the user has
      // already moved away from is dropped, not rendered over the new one.
      const token = ++loadToken.current;
      if (!id) {
        setMessages([]);
        setOpening(false);
        return;
      }
      setOpening(true);
      try {
        const detail = await api.get(`/api/chat/conversations/${id}`, isConversationDetailDto);
        if (token === loadToken.current) setMessages(detail.messages);
      } catch (error) {
        if (token !== loadToken.current) return;
        setMessages([]);
        setLoadError(error instanceof ApiError ? error.message : "This conversation could not be opened.");
      } finally {
        if (token === loadToken.current) setOpening(false);
      }
    },
    [discardBuffer],
  );

  // On mount, reopen whatever was active (the sidebar may have just asked for it).
  const initialId = useRef(activeConversationId);
  useEffect(() => {
    void show(initialId.current);
  }, [show]);

  // Later requests from the sidebar. The nonce makes "open the same one again"
  // (or "new question" twice) fire, which comparing ids alone would not.
  const handledNonce = useRef(conversationRequest.nonce);
  useEffect(() => {
    if (conversationRequest.nonce === handledNonce.current) return;
    handledNonce.current = conversationRequest.nonce;
    void show(conversationRequest.id);
  }, [conversationRequest, show]);

  /* ── scrolling ─────────────────────────────────────────────────────────── */

  // Follow the answer as it grows, unless the reader has scrolled up to read.
  useEffect(() => {
    const node = scroller.current;
    if (node && stickToBottom.current) node.scrollTop = node.scrollHeight;
  }, [messages, pending?.text, pending?.sources.length]);

  const onScroll = useCallback(() => {
    const node = scroller.current;
    if (!node) return;
    stickToBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 96;
  }, []);

  /* ── asking ────────────────────────────────────────────────────────────── */

  const submit = useCallback(
    async (question: string) => {
      abort.current?.abort();
      discardBuffer();
      const controller = new AbortController();
      abort.current = controller;
      stickToBottom.current = true;

      setSelection(null);
      setLoadError(null);
      setPending({
        question,
        text: "",
        sources: [],
        matches: [],
        rewrittenQuestion: null,
        done: false,
        error: null,
      });

      const priorId = activeConversationId;
      let createdId: string | null = null;
      let finished = false;

      await askQuestion(
        {
          question,
          conversationId: priorId ?? undefined,
          documentIds: scope.length ? [...scope] : undefined,
          signal: controller.signal,
        },
        {
          onMeta: (event) => {
            createdId = event.conversationId;
            setActiveConversationId(event.conversationId);
            setPending((current) =>
              current
                ? {
                    ...current,
                    sources: event.sources,
                    matches: event.matches,
                    rewrittenQuestion: event.rewrittenQuestion,
                  }
                : current,
            );
          },
          onDelta: (text) => {
            buffer.current += text;
            if (!frame.current) frame.current = requestAnimationFrame(flush);
          },
          onDone: () => {
            finished = true;
            flush();
            setPending((current) => (current ? { ...current, done: true } : current));
          },
          onError: (event) => {
            flush();
            setPending((current) => (current ? { ...current, done: true, error: event.message } : current));
          },
        },
      );

      // The user has since opened another conversation or started a new one;
      // this turn's outcome no longer belongs on screen.
      if (abort.current !== controller) return;

      if (!finished) {
        // The server discards an unfinished turn whole (error or Stop),
        // including a conversation the turn had just created. Point back at
        // the one we were in, or the next question would go to one that no
        // longer exists. The error stays on screen: it is not in the stored
        // transcript, so a reload would erase it.
        if (createdId) {
          setActiveConversationId(priorId);
          void reloadConversations();
        }
        return;
      }

      // Read the stored turn back once it is over: the stored message is the
      // record of what was answered and what it cited, and reading it back
      // means the transcript cannot drift from it.
      const id = createdId ?? priorId;
      if (!id) return;
      try {
        const detail = await api.get(`/api/chat/conversations/${id}`, isConversationDetailDto);
        if (abort.current !== controller) return;
        setMessages(detail.messages);
        setPending(null);
        // A citation clicked mid-stream now belongs to the stored message.
        const last = detail.messages.at(-1);
        setSelection((current) =>
          current && current.turn === PENDING_TURN && last ? { ...current, turn: last.id } : current,
        );
        void reloadConversations();
      } catch {
        // Keep the streamed answer on screen; it is what the user saw.
      }
    },
    [activeConversationId, scope, setActiveConversationId, reloadConversations, flush, discardBuffer],
  );

  const stop = useCallback(() => {
    abort.current?.abort();
    flush();
    setPending((current) =>
      current && !current.done
        ? { ...current, done: true, error: "Stopped. This question was not saved." }
        : current,
    );
  }, [flush]);

  /* ── citations and sources ─────────────────────────────────────────────── */

  const cite = useCallback((turn: string, ref: string) => {
    setSelection((current) => ({ turn, ref, pulse: (current?.pulse ?? 0) + 1 }));
    if (!window.matchMedia(WIDE).matches) setSourcesOpen(true);
  }, []);

  const citePending = useCallback((ref: string) => cite(PENDING_TURN, ref), [cite]);

  /**
   * The sources shown: those of the turn whose citation was last clicked,
   * else the newest answer's. Refs restart at S1 in every turn, so a ref alone
   * is ambiguous; showing an older turn's [S2] against the newest turn's
   * sources would put the wrong passage under the reader's eye.
   */
  const evidence = useMemo<{ sources: SourceDto[]; matches: DocumentMatchDto[] }>(() => {
    // Chosen as a pair: the match list says how far *this* turn's search
    // reached, so pairing it with another turn's passages would misreport it.
    if (selection) {
      if (selection.turn === PENDING_TURN && pending) return pending;
      const chosen = messages.find((m) => m.id === selection.turn);
      if (chosen) return chosen;
    }
    if (pending) return pending;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.role === "assistant" && message.sources.length > 0) return message;
    }
    return NO_EVIDENCE;
  }, [messages, pending, selection]);
  const sources = evidence.sources;

  const turns = useMemo(() => pairTurns(messages), [messages]);
  const activeRef = selection?.ref ?? null;
  const busy = pending !== null && !pending.done;
  const readyCount = useMemo(
    () => documents.reduce((n, d) => (d.activeVersion?.status === "ready" ? n + 1 : n), 0),
    [documents],
  );
  const title =
    conversations.find((c) => c.id === activeConversationId)?.title ?? pending?.question ?? null;
  const empty = messages.length === 0 && !pending && !opening;

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-w-0 flex-1 flex-col bg-surface">
        <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-line px-5">
          <h1 className="min-w-0 truncate text-sm font-semibold text-ink">
            {title ?? "New question"}
          </h1>
          {sources.length > 0 ? (
            <Button
              variant="ghost"
              icon="quote"
              className="lg:hidden"
              onClick={() => setSourcesOpen(true)}
            >
              Sources
              <span className="tabular text-ink-3">{sources.length}</span>
            </Button>
          ) : null}
        </header>

        <div
          ref={scroller}
          onScroll={onScroll}
          className="scroll-quiet min-h-0 flex-1 overflow-y-auto"
        >
          <div className="mx-auto flex min-h-full max-w-[46rem] flex-col px-5 py-8 sm:px-8">
            {generationAvailable === false ? (
              <Notice tone="wait" title="Written answers are off" className="mb-6">
                Search still works: every question returns the passages that match it, with their
                sources. Written answers need an answer-model API key on the server.
              </Notice>
            ) : null}

            {loadError ? (
              <Notice className="mb-6" title="Couldn't open this conversation">
                {loadError}
              </Notice>
            ) : null}

            {opening ? (
              <p className="flex items-center gap-2 text-sm text-ink-3">
                <Spinner />
                Opening conversation
              </p>
            ) : null}

            {empty ? (
              <Opening
                loading={documentsLoading}
                readyCount={readyCount}
                onPick={(question) => void submit(question)}
              />
            ) : null}

            <div className="flex flex-col">
              {turns.map(({ question, answer }) => (
                <Turn key={question?.id ?? answer?.id} question={question?.content ?? null}>
                  {answer ? (
                    <AssistantTurn
                      message={answer}
                      activeRef={selection?.turn === answer.id ? activeRef : null}
                      onCite={cite}
                    />
                  ) : null}
                </Turn>
              ))}

              {pending ? (
                <Turn question={pending.question} live>
                  {pending.rewrittenQuestion ? (
                    <p className="mb-3 flex items-center gap-1.5 text-xs text-ink-3">
                      <Icon name="refresh" className="size-3.5" />
                      Searched for “{pending.rewrittenQuestion}”
                    </p>
                  ) : null}

                  {pending.text ? (
                    <Answer
                      content={pending.text}
                      sources={pending.sources}
                      citations={NO_CITATIONS}
                      streaming={!pending.done}
                      onCite={citePending}
                      activeRef={selection?.turn === PENDING_TURN ? activeRef : null}
                    />
                  ) : !pending.done ? (
                    <p className="sheen text-sm font-medium" role="status">
                      {pending.sources.length > 0
                        ? describeReading(pending.sources)
                        : "Searching your documents"}
                    </p>
                  ) : null}

                  {pending.error ? (
                    <Notice className="mt-4" title="This answer didn't finish">
                      {pending.error}
                    </Notice>
                  ) : null}
                </Turn>
              ) : null}
            </div>
          </div>
        </div>

        <Composer
          onSubmit={submit}
          onStop={stop}
          busy={busy}
          disabled={documentsLoading}
          readyCount={readyCount}
        />
      </div>

      <aside className="hidden w-[22rem] shrink-0 border-l border-line lg:block xl:w-[26rem]">
        <EvidencePanel
          sources={sources}
          matches={evidence.matches}
          activeRef={activeRef}
          pulse={selection?.pulse ?? 0}
        />
      </aside>

      {sourcesOpen ? (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div
            className="absolute inset-0 animate-fade bg-ink/25 backdrop-blur-[2px]"
            onClick={() => setSourcesOpen(false)}
            aria-hidden="true"
          />
          <div className="absolute inset-y-0 right-0 w-full max-w-[26rem] animate-slide-in shadow-pop">
            <EvidencePanel
              sources={sources}
              matches={evidence.matches}
              activeRef={activeRef}
              pulse={selection?.pulse ?? 0}
              onClose={() => setSourcesOpen(false)}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * What the reader sees while the answer is still forming.
 *
 * Counts the documents the passages actually came from rather than the
 * documents that matched: more can match than are quoted, and naming the
 * larger number here would claim a spread this evidence does not have.
 */
function describeReading(sources: readonly SourceDto[]): string {
  const passages = `${sources.length} ${sources.length === 1 ? "passage" : "passages"}`;
  const documents = new Set(sources.map((source) => source.documentId)).size;
  if (documents <= 1) return `Reading ${passages}`;
  return `Reading ${passages} from ${documents} documents`;
}

/** Shared empty list, so the streaming answer's props stay referentially stable. */
const NO_CITATIONS: never[] = [];
/** Same reason: a fresh object here would re-render the panel on every keystroke. */
const NO_EVIDENCE: { sources: SourceDto[]; matches: DocumentMatchDto[] } = {
  sources: [],
  matches: [],
};

/**
 * Pair each question with the answer that follows it, in one linear pass, so
 * a turn renders as a unit and a hairline can separate turns.
 */
function pairTurns(messages: readonly MessageDto[]) {
  const turns: Array<{ question: MessageDto | null; answer: MessageDto | null }> = [];
  for (const message of messages) {
    if (message.role === "user") turns.push({ question: message, answer: null });
    else {
      const last = turns.at(-1);
      if (last && last.answer === null) last.answer = message;
      else turns.push({ question: null, answer: message });
    }
  }
  return turns;
}

/* ── turns ─────────────────────────────────────────────────────────────────── */

function Turn({
  question,
  live = false,
  children,
}: {
  question: string | null;
  live?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      className={cx("border-b border-line py-8 first:pt-0 last:border-b-0", live && "animate-rise")}
    >
      {question ? (
        <h2 className="mb-4 text-lg font-semibold tracking-[-0.01em] text-ink break-anywhere">
          {question}
        </h2>
      ) : null}
      {children}
    </section>
  );
}

// No note for generation_unavailable: the answer text and the banner above
// the transcript already say it, and three copies of one fact is noise.
const NO_ANSWER_NOTE: Partial<Record<NoAnswerReason, string>> = {
  no_documents: "Add a document to your library, then ask again.",
  no_relevant_passages: "Nothing in your documents matched closely enough to answer without guessing.",
  model_declined: "The model declined this request.",
  source_deleted: "Removed because the document it quoted was deleted.",
};

const AssistantTurn = memo(function AssistantTurn({
  message,
  activeRef,
  onCite,
}: {
  message: MessageDto;
  activeRef: string | null;
  onCite: (turn: string, ref: string) => void;
}) {
  const citeHere = useCallback((ref: string) => onCite(message.id, ref), [onCite, message.id]);

  return (
    <div>
      <Answer
        content={message.content}
        sources={message.sources}
        citations={message.citations}
        onCite={citeHere}
        activeRef={activeRef}
      />

      {message.noAnswerReason ? (
        NO_ANSWER_NOTE[message.noAnswerReason] ? (
          <p className="mt-3 flex items-center gap-1.5 text-xs text-ink-3">
            <Icon name="shield" className="size-3.5" />
            {NO_ANSWER_NOTE[message.noAnswerReason]}
          </p>
        ) : null
      ) : message.citations.length === 0 && message.content.length > 80 ? (
        // Worth flagging: the answer reads as factual but nothing in it points
        // at a passage, so there is nothing to check it against.
        <Notice tone="wait" className="mt-4" title="No sources cited">
          Check this against the document before relying on it.
        </Notice>
      ) : null}
    </div>
  );
});

/* ── opening state ─────────────────────────────────────────────────────────── */

/**
 * Opening prompts.
 *
 * Deliberately not tailored to a document type: the library could be
 * contracts or lab notes, and a question about "obligations" reads as someone
 * else's example against the wrong one. The third asks *where* something is,
 * because that question is answerable and nothing else on this screen
 * suggests it.
 */
const STARTERS = [
  "Summarise the main points",
  "What are the key dates and deadlines?",
  "Which document covers payments?",
];

function Opening({
  loading,
  readyCount,
  onPick,
}: {
  loading: boolean;
  readyCount: number;
  onPick: (question: string) => void;
}) {
  const router = useRouter();

  if (loading) {
    return (
      <p className="flex items-center gap-2 text-sm text-ink-3">
        <Spinner />
        Loading your library
      </p>
    );
  }

  if (readyCount === 0) {
    return (
      <div className="my-auto">
        <EmptyState
          icon="library"
          title="Add your first document"
          action={
            <Button variant="primary" size="md" icon="upload" onClick={() => router.push("/documents")}>
              Upload a document
            </Button>
          }
        >
          Contracts, policies, manuals or reports. Once it&apos;s read, ask anything and every
          answer links back to its source.
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="my-auto animate-rise pb-6">
      <h2 className="text-2xl font-semibold tracking-[-0.025em] text-ink">What do you want to know?</h2>
      <p className="mt-2.5 max-w-[46ch] text-base text-ink-2">
        Answers draw only on {readyCount === 1 ? "your document" : `your ${readyCount} documents`},
        and every claim links to the passage behind it.
      </p>
      <ul className="mt-7 grid gap-2 sm:grid-cols-3">
        {STARTERS.map((starter, index) => (
          <li key={starter} className="animate-rise" style={{ animationDelay: `${80 + index * 50}ms` }}>
            <button
              type="button"
              onClick={() => onPick(starter)}
              className="group flex h-full w-full flex-col justify-between gap-4 rounded-md border border-line bg-surface p-3.5 text-left text-sm text-ink-2 transition-[border-color,color,transform] duration-150 hover:border-line-strong hover:text-ink active:scale-[0.99]"
            >
              {starter}
              <Icon
                name="send"
                className="size-4 rotate-45 text-ink-3 transition-colors group-hover:text-ink"
              />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ── composer ──────────────────────────────────────────────────────────────── */

function Composer({
  onSubmit,
  onStop,
  busy,
  disabled,
  readyCount,
}: {
  onSubmit: (question: string) => Promise<void>;
  onStop: () => void;
  busy: boolean;
  disabled: boolean;
  readyCount: number;
}) {
  const [value, setValue] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);

  const send = () => {
    const question = value.trim();
    if (!question || busy) return;
    setValue("");
    void onSubmit(question);
  };

  // "/" focuses the question field from anywhere outside another field.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.key !== "/" || target?.closest("input, textarea, select, [contenteditable]")) return;
      event.preventDefault();
      field.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="shrink-0 px-4 pt-2 pb-4 sm:px-8">
      <form
        className="relative mx-auto max-w-[46rem] rounded-lg border border-line-strong/70 bg-surface shadow-float transition-[border-color,box-shadow] duration-150 focus-within:border-ink-3"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <textarea
          ref={field}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            // Enter sends; Shift+Enter is a newline. IME composition is left alone.
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send();
            }
          }}
          rows={1}
          maxLength={4000}
          disabled={disabled}
          placeholder={
            readyCount > 0 ? "Ask anything about your documents" : "Add a document to start asking"
          }
          aria-label="Your question"
          className="block max-h-48 min-h-[3.25rem] w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-base text-ink outline-none placeholder:text-ink-3 focus-visible:outline-none disabled:cursor-not-allowed"
        />
        <div className="flex items-center justify-between gap-2 px-2 pb-2">
          <ScopePicker />
          <div className="flex items-center gap-2">
            <span className="hidden text-2xs text-ink-3 sm:inline">Shift+Enter for a new line</span>
            {busy ? (
              <button
                type="button"
                onClick={onStop}
                aria-label="Stop"
                title="Stop"
                className="grid size-8 place-items-center rounded-full border border-line-strong bg-surface text-ink transition-colors hover:bg-sunken"
              >
                <Icon name="stop" className="size-3.5 fill-current" />
              </button>
            ) : (
              <button
                type="submit"
                aria-label="Ask"
                title="Ask"
                disabled={!value.trim() || disabled}
                className="grid size-8 place-items-center rounded-full bg-ink text-surface transition-[background-color,transform] duration-150 hover:bg-[#1c2539] active:scale-95 disabled:bg-sunken disabled:text-ink-3"
              >
                <Icon name="send" className="size-4" />
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}

/**
 * Which documents a question searches. Empty scope means all of them, the
 * default; a narrowed scope is always visible on the button, so an answer is
 * never silently limited.
 */
function ScopePicker() {
  const { documents, scope, toggleScope, clearScope } = useWorkspace();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, root, close);

  const ready = useMemo<DocumentDto[]>(
    () => documents.filter((d) => d.activeVersion?.status === "ready"),
    [documents],
  );
  const chosen = useMemo(() => new Set(scope), [scope]);

  const label =
    scope.length === 0
      ? "All documents"
      : scope.length === 1
        ? (ready.find((d) => d.id === scope[0])?.title ?? "1 document")
        : `${scope.length} documents`;

  return (
    // Not positioned itself: the menu anchors to the composer, so it opens
    // above the whole field rather than over the text being typed.
    <div ref={root} className="min-w-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="true"
        aria-expanded={open}
        disabled={ready.length === 0}
        className={cx(
          "flex h-8 max-w-[15rem] items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors disabled:opacity-50",
          scope.length > 0
            ? "bg-lapis-soft text-lapis hover:bg-lapis-soft/70"
            : "text-ink-2 hover:bg-sunken hover:text-ink",
        )}
      >
        <Icon name="layers" className="size-4" />
        <span className="truncate">{label}</span>
        <Icon name="chevron" className={cx("size-3.5 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div className="absolute bottom-full left-0 z-30 mb-2 w-72 max-w-full animate-pop rounded-md border border-line bg-surface p-1 shadow-pop">
          <p className="px-2.5 pt-2 pb-1.5 text-2xs font-medium text-ink-3">Search in</p>
          <button
            type="button"
            onClick={clearScope}
            className="flex h-9 w-full items-center gap-2.5 rounded-sm px-2.5 text-left text-sm text-ink hover:bg-sunken"
          >
            <Check on={scope.length === 0} />
            All documents
          </button>
          <div className="my-1 h-px bg-line" />
          <ul className="scroll-quiet max-h-64 overflow-y-auto">
            {ready.map((document) => (
              <li key={document.id}>
                <button
                  type="button"
                  aria-pressed={chosen.has(document.id)}
                  onClick={() => toggleScope(document.id)}
                  className="flex h-9 w-full items-center gap-2.5 rounded-sm px-2.5 text-left text-sm text-ink-2 hover:bg-sunken hover:text-ink"
                >
                  <Check on={chosen.has(document.id)} />
                  <span className="truncate">{document.title}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function Check({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        "grid size-4 shrink-0 place-items-center rounded-[4px] border transition-colors",
        on ? "border-ink bg-ink text-surface" : "border-line-strong bg-surface",
      )}
    >
      {on ? <Icon name="check" className="size-3" strokeWidth={2.2} /> : null}
    </span>
  );
}
