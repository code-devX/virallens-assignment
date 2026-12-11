"use client";

import type { DocumentMatchDto, SourceDto } from "@/lib/contract";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { cx, formatLocation, Icon, IconButton, refNumber } from "./ui";

/**
 * The passages behind the current answer.
 *
 * This panel is the product's whole argument, so on wide screens it is a
 * permanent column rather than something you expand. Each card shows the
 * verbatim passage, where it sits, and how strongly it matched: everything
 * needed to decide whether to trust the sentence that cited it, without
 * opening the file.
 *
 * Three decisions about its shape, each answering a problem the flat list had:
 *
 * **Grouped by document.** Up to four passages can come from one file, and
 * repeating its title above each of them was the panel's loudest noise — four
 * identical lines of the most prominent text on screen. The title now appears
 * once, as the heading its passages sit under, which also makes "which file
 * is this from" answerable at a glance instead of by comparison.
 *
 * **"Also found in" at the foot.** The evidence set is deliberately narrow,
 * so the documents it leaves out are invisible in it. That is exactly the
 * information somebody asking "which of my files covers this?" needs, so the
 * documents that matched without being quoted are listed, with how much each
 * holds. Quiet, and not clickable: it reports what the search found, and a
 * control here would imply an action the panel does not take.
 *
 * **Long passages are clamped.** A chunk runs to a few hundred words, and
 * three of them unclamped push everything else off the screen — including the
 * passage the reader was sent here to check.
 */

interface EvidencePanelProps {
  sources: readonly SourceDto[];
  /** Documents the search matched, including those not quoted below. */
  matches: readonly DocumentMatchDto[];
  /** The ref of the citation just clicked; that card scrolls into view. */
  activeRef: string | null;
  /** Bumps on every click, so clicking the same citation twice replays the highlight. */
  pulse: number;
  onClose?: () => void;
}

/** One document and the passages quoted from it, in the order the answer cites them. */
interface Group {
  documentId: string;
  title: string;
  versionNo: number;
  sources: SourceDto[];
}

export function EvidencePanel({
  sources,
  matches,
  activeRef,
  pulse,
  onClose,
}: EvidencePanelProps) {
  // Grouped in one pass. A Map keeps first-seen order, which is the order the
  // passages were ranked in, so the strongest document stays at the top.
  const groups = useMemo<Group[]>(() => {
    const byDocument = new Map<string, Group>();
    for (const source of sources) {
      const existing = byDocument.get(source.documentId);
      if (existing) existing.sources.push(source);
      else
        byDocument.set(source.documentId, {
          documentId: source.documentId,
          title: source.documentTitle,
          versionNo: source.versionNo,
          sources: [source],
        });
    }
    return [...byDocument.values()];
  }, [sources]);

  // Matched but not quoted: the part of the answer's reach that the evidence
  // list cannot show.
  const elsewhere = useMemo(() => {
    const quoted = new Set(sources.map((source) => source.documentId));
    return matches.filter((match) => !quoted.has(match.documentId));
  }, [matches, sources]);

  return (
    <section aria-label="Sources" className="flex h-full min-h-0 flex-col bg-canvas">
      <div className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-line px-5">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
            Sources
            {sources.length > 0 ? (
              <span className="tabular rounded-full bg-sunken px-1.5 text-2xs font-medium text-ink-2">
                {sources.length}
              </span>
            ) : null}
          </h2>
          {sources.length > 0 ? (
            <p className="tabular mt-px truncate text-2xs text-ink-3">
              {describeReach(groups.length, elsewhere.length)}
            </p>
          ) : null}
        </div>
        {onClose ? <IconButton icon="close" label="Close sources" onClick={onClose} /> : null}
      </div>

      <div className="scroll-quiet min-h-0 flex-1 overflow-y-auto">
        {sources.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-8 text-center">
            <span className="mb-3 grid size-10 place-items-center rounded-lg border border-line bg-surface text-ink-3">
              <Icon name="quote" />
            </span>
            <p className="text-sm font-medium text-ink">Sources appear here</p>
            <p className="mt-1 max-w-[30ch] text-xs text-ink-3">
              Ask a question and this shows the exact passages the answer came from.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-5 p-3">
            {groups.map((group, index) => (
              <DocumentGroup
                key={group.documentId}
                group={group}
                index={index}
                activeRef={activeRef}
                pulse={pulse}
              />
            ))}
            {elsewhere.length > 0 ? <Elsewhere matches={elsewhere} /> : null}
          </div>
        )}
      </div>
    </section>
  );
}

/**
 * The one-line summary under the heading.
 *
 * Says the thing the list below cannot: how wide the search's reach was. When
 * everything relevant is already quoted there is nothing extra to report, so
 * it says only how many documents the evidence spans.
 */
function describeReach(quoted: number, elsewhere: number): string {
  const documents = `${quoted} ${quoted === 1 ? "document" : "documents"}`;
  if (elsewhere === 0) return `From ${documents}`;
  return `From ${documents}, also found in ${elsewhere} more`;
}

function DocumentGroup({
  group,
  index,
  activeRef,
  pulse,
}: {
  group: Group;
  index: number;
  activeRef: string | null;
  pulse: number;
}) {
  return (
    <section
      // The groups cascade in once, when an answer's sources arrive.
      style={{ animationDelay: `${Math.min(index, 5) * 60}ms` }}
      className="animate-rise"
    >
      <header className="mb-1.5 flex items-baseline gap-2 px-1.5">
        <h3 className="min-w-0 flex-1 truncate text-xs font-semibold text-ink" title={group.title}>
          {group.title}
        </h3>
        <p className="tabular shrink-0 text-2xs text-ink-3">
          v{group.versionNo} · {group.sources.length}{" "}
          {group.sources.length === 1 ? "passage" : "passages"}
        </p>
      </header>

      <ol className="flex flex-col gap-2">
        {group.sources.map((source) => (
          <EvidenceCard
            key={source.chunkId}
            source={source}
            active={activeRef === source.ref.toUpperCase()}
            pulse={pulse}
          />
        ))}
      </ol>
    </section>
  );
}

/**
 * Above this many characters a passage is clamped.
 *
 * Chosen from the chunk size rather than by eye: passages run to roughly 700
 * tokens, so most are longer than this and most would otherwise fill the
 * column on their own. Short ones get no control, because a "Show more" that
 * reveals one extra line is worse than no control.
 */
const CLAMP_CHARS = 420;

const EvidenceCard = memo(function EvidenceCard({
  source,
  active,
  pulse,
}: {
  source: SourceDto;
  active: boolean;
  pulse: number;
}) {
  const element = useRef<HTMLLIElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const location = formatLocation(source.pageFrom, source.pageTo);
  const match = Math.round(source.score * 100);
  const excerpt = stripBreadcrumb(source.excerpt, source.headingPath);
  const table = isTable(excerpt);
  const clampable = excerpt.length > CLAMP_CHARS;

  useEffect(() => {
    if (active) element.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [active, pulse]);

  // A clicked citation opens the passage it points at: the reader was sent
  // here to read that text, and making them click twice for it is a step the
  // click already asked for.
  useEffect(() => {
    if (active) setExpanded(true);
  }, [active, pulse]);

  // The confirmation clears itself. Without the cleanup a card unmounted
  // while the timer is pending — the next answer replaces the whole list —
  // sets state on a gone component.
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = () => {
    void navigator.clipboard
      .writeText(excerpt)
      .then(() => setCopied(true))
      // Clipboard access can be refused; saying nothing is better than an
      // error for something the reader can still do by selecting the text.
      .catch(() => {});
  };

  return (
    <li ref={element} id={`source-${source.ref}`}>
      <article
        // A new key restarts the highlight animation on a repeat click.
        key={active ? pulse : "idle"}
        className={cx(
          "group relative overflow-hidden rounded-md border bg-surface py-3 pr-3 pl-4 transition-colors duration-200",
          active ? "located border-lapis-line" : "border-line",
        )}
      >
        <span
          aria-hidden="true"
          className={cx(
            "evidence-rule absolute inset-y-0 left-0 w-[3px]",
            active ? "bg-lapis" : "bg-lapis-line/70",
          )}
        />

        <header className="flex items-start gap-2">
          <span
            className={cx(
              "tabular mt-px grid h-[18px] min-w-[18px] place-items-center rounded-[5px] px-1 text-[10.5px] font-semibold",
              active ? "bg-lapis text-surface" : "bg-lapis-soft text-lapis",
            )}
          >
            {refNumber(source.ref)}
          </span>

          <div className="min-w-0 flex-1">
            {source.headingPath ? (
              <p
                className="truncate text-2xs font-medium text-ink-2"
                title={source.headingPath}
              >
                {source.headingPath}
              </p>
            ) : null}
            {location ? <p className="tabular text-2xs text-ink-3">{location}</p> : null}
          </div>

          <Match value={match} />
        </header>

        <blockquote
          className={cx(
            "mt-2 text-ink-2 break-anywhere",
            table
              ? "scroll-quiet overflow-x-auto font-mono text-[11.5px] leading-[1.55] whitespace-pre"
              : "text-[13.5px] leading-[1.65] whitespace-pre-line",
            clampable && !expanded && "line-clamp-6",
          )}
        >
          {excerpt}
        </blockquote>

        <div className="mt-1.5 flex items-center justify-between gap-2">
          {clampable ? (
            <button
              type="button"
              onClick={() => setExpanded((open) => !open)}
              className="text-2xs font-medium text-ink-3 transition-colors hover:text-ink"
            >
              {expanded ? "Show less" : "Show the full passage"}
            </button>
          ) : (
            <span />
          )}

          <button
            type="button"
            onClick={copy}
            // Always reachable by keyboard; only visible on hover or focus,
            // so eight cards do not carry eight buttons at rest.
            className="flex items-center gap-1 rounded-sm px-1 py-0.5 text-2xs text-ink-3 opacity-0 transition-[opacity,color] group-hover:opacity-100 hover:text-ink focus-visible:opacity-100"
          >
            <Icon name={copied ? "check" : "copy"} className="size-3.5" />
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </article>
    </li>
  );
});

/**
 * Documents that matched but were not quoted.
 *
 * The count is the useful part — it is the difference between "mentioned in
 * passing" and "this is the file you want" — so it is stated in words rather
 * than as a bare number.
 */
function Elsewhere({ matches }: { matches: readonly DocumentMatchDto[] }) {
  return (
    <section className="border-t border-line pt-4">
      <h3 className="mb-1.5 px-1.5 text-2xs font-semibold text-ink-2">
        Also found in, but not quoted
      </h3>
      <ul className="flex flex-col">
        {matches.map((match) => (
          <li
            key={match.documentId}
            className="flex items-baseline gap-2 px-1.5 py-1 text-xs text-ink-2"
          >
            <span className="min-w-0 flex-1 truncate" title={match.documentTitle}>
              {match.documentTitle}
            </span>
            <span className="tabular shrink-0 text-2xs text-ink-3">
              {match.passages} {match.passages === 1 ? "passage" : "passages"}
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-2 px-1.5 text-2xs text-ink-3">
        Narrow the search to one of these with the document picker, next to the question box.
      </p>
    </section>
  );
}

/**
 * Cosine similarity, shown as the number the user can interpret and a short
 * meter. Never the fused ranking score, which means nothing outside ranking.
 */
/**
 * The similarity score, as a number and nothing else.
 *
 * This used to draw a bar filled to `value%`, which was wrong in a way that
 * mattered: the score is a cosine similarity between the question and the
 * passage, and on an asymmetric embedding model a *strong* match sits around
 * 0.35–0.55 rather than near 1. Filling 34% of a bar made a good passage look
 * like a failing grade, and a bar that runs to 100 states a scale the number
 * does not use.
 *
 * So there is no bar. Every passage shown here has already cleared the
 * server's admissibility floor — the panel never displays one that did not —
 * which makes the number useful for ranking passages against each other and
 * meaningless as a percentage of anything.
 */
function Match({ value }: { value: number }) {
  return (
    <span
      className="tabular mt-px shrink-0 text-2xs font-medium text-ink-3"
      title="Similarity between your question and this passage. Lower numbers than you might expect are normal: every passage listed here already passed the relevance check, and this only ranks them against each other."
    >
      {value}% match
    </span>
  );
}

const isTable = (text: string): boolean => /^\s*\|.*\|/m.test(text);

/**
 * The breadcrumb is prepended to a chunk before embedding so retrieval can
 * match on it. It is shown separately above the quote, so remove it there,
 * or the heading would appear twice in every card.
 */
function stripBreadcrumb(excerpt: string, headingPath: string | null): string {
  if (!headingPath) return excerpt;
  const prefix = `${headingPath}\n\n`;
  return excerpt.startsWith(prefix) ? excerpt.slice(prefix.length) : excerpt;
}
