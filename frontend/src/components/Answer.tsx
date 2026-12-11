"use client";

import type { CitationDto, SourceDto } from "@/lib/contract";
import type { Components } from "react-markdown";
import { memo, useMemo } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { cx, formatLocation, refNumber } from "./ui";

/**
 * A generated answer, with its citations as live links into the sources.
 *
 * How the inline citations work: the model writes `[S1]` in its text. Before
 * rendering, those markers are rewritten as Markdown links to `#cite-S1`, and
 * the `a` renderer below turns any such link into a citation chip. That keeps
 * the chips *inside* the Markdown flow (mid sentence, in a table cell, in a
 * list item) without hand-rolling an inline parser or allowing raw HTML from
 * the model.
 *
 * A marker for a passage that was not supplied stays plain text: the API
 * already drops unknown refs from the citation list, and a chip that leads
 * nowhere would imply a check the user cannot make.
 *
 * Cost: the ref lookup is a Map built once per source list (O(s)), and the
 * rewrite is one linear regex pass over the text. Both are memoised, so a
 * finished answer re-renders nothing when another turn streams.
 */

const MARKER = /\[\s*(S\d{1,3}(?:\s*,\s*S\d{1,3})*)\s*\]/g;
const PLUGINS = [remarkGfm];

function linkifyCitations(text: string, known: ReadonlyMap<string, SourceDto>): string {
  return text.replace(MARKER, (whole, group: string) => {
    const refs = group.split(",").map((ref) => ref.trim().toUpperCase());
    if (!refs.every((ref) => known.has(ref))) return whole;
    return refs.map((ref) => `[${ref}](#cite-${ref})`).join("");
  });
}

interface AnswerProps {
  content: string;
  sources: readonly SourceDto[];
  citations: readonly CitationDto[];
  /** Shows the caret while tokens are still arriving. */
  streaming?: boolean;
  onCite: (ref: string) => void;
  activeRef?: string | null;
}

export const Answer = memo(function Answer({
  content,
  sources,
  citations,
  streaming = false,
  onCite,
  activeRef = null,
}: AnswerProps) {
  const byRef = useMemo(
    () => new Map(sources.map((source) => [source.ref.toUpperCase(), source])),
    [sources],
  );
  const prepared = useMemo(() => linkifyCitations(content, byRef), [content, byRef]);

  const components = useMemo<Components>(
    () => ({
      a({ href, children }) {
        const ref =
          typeof href === "string" && href.startsWith("#cite-") ? href.slice(6).toUpperCase() : null;

        if (!ref) {
          // A real link in document text. Never follow it inside our origin.
          return (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="underline decoration-line-strong underline-offset-2 hover:decoration-ink"
            >
              {children}
            </a>
          );
        }

        const source = byRef.get(ref);
        const location = source ? formatLocation(source.pageFrom, source.pageTo) : null;
        const label = source
          ? `${source.documentTitle}${location ? `, ${location}` : ""}`
          : `Source ${refNumber(ref)}`;

        return (
          <CitationChip
            number={refNumber(ref)}
            active={activeRef === ref}
            label={`Show source: ${label}`}
            title={label}
            onClick={() => onCite(ref)}
          />
        );
      },
      // The model is told to answer, not to title its answer. If it emits a
      // heading anyway, render it at a size that does not shout.
      h1: ({ children }) => <p className="font-semibold">{children}</p>,
      h2: ({ children }) => <p className="font-semibold">{children}</p>,
      h3: ({ children }) => <p className="font-semibold">{children}</p>,
      table: ({ children }) => (
        <div className="scroll-quiet overflow-x-auto">
          <table>{children}</table>
        </div>
      ),
      img: () => null,
    }),
    [byRef, activeRef, onCite],
  );

  return (
    <div className={cx("prose-answer", streaming && "streaming-caret")}>
      <Markdown remarkPlugins={PLUGINS} components={components}>
        {prepared}
      </Markdown>
      {citations.length > 0 && !streaming ? (
        <SourceLine citations={citations} activeRef={activeRef} onCite={onCite} />
      ) : null}
    </div>
  );
});

/** The inline mark. Lapis means "this links to evidence", everywhere. */
export function CitationChip({
  number,
  active,
  label,
  title,
  onClick,
}: {
  number: string;
  active: boolean;
  label: string;
  title?: string;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-pressed={active}
      title={title}
      className={cx(
        "tabular mx-[2px] inline-grid h-[18px] min-w-[18px] -translate-y-[1.5px] place-items-center rounded-[5px] px-1",
        "align-baseline font-sans text-[10.5px] leading-none font-semibold",
        "transition-[background-color,color,box-shadow] duration-150",
        active
          ? "bg-lapis text-surface shadow-[0_0_0_3px_var(--color-lapis-soft)]"
          : "bg-lapis-soft text-lapis hover:bg-lapis hover:text-surface",
      )}
    >
      {number}
    </button>
  );
}

/**
 * The documents this answer rests on, listed once beneath it. The chips say
 * *which* claim came from where; this says *what was used at all*, which is
 * the first thing a reviewer checks.
 */
function SourceLine({
  citations,
  activeRef,
  onCite,
}: {
  citations: readonly CitationDto[];
  activeRef: string | null;
  onCite: (ref: string) => void;
}) {
  // Group by document version in one pass; Map keeps first-seen order, which
  // is the order the answer cites them in.
  const groups = useMemo(() => {
    const byDocument = new Map<string, { title: string; versionNo: number; refs: CitationDto[] }>();
    for (const citation of citations) {
      const key = `${citation.documentId}:${citation.versionNo}`;
      const entry = byDocument.get(key);
      if (entry) entry.refs.push(citation);
      else
        byDocument.set(key, {
          title: citation.documentTitle,
          versionNo: citation.versionNo,
          refs: [citation],
        });
    }
    return [...byDocument.entries()];
  }, [citations]);

  return (
    <div className="mt-5 flex flex-wrap gap-2 font-sans">
      {groups.map(([key, entry]) => (
        <div
          key={key}
          className="flex max-w-full items-center gap-2 rounded-md border border-line bg-surface py-1 pr-1.5 pl-2.5 text-xs"
        >
          <span className="max-w-[22ch] truncate font-medium text-ink" title={entry.title}>
            {entry.title}
          </span>
          <span className="tabular text-ink-3">v{entry.versionNo}</span>
          <span className="flex gap-0.5">
            {entry.refs.map((citation) => {
              const ref = citation.ref.toUpperCase();
              const location = formatLocation(citation.pageFrom, citation.pageTo);
              return (
                <CitationChip
                  key={citation.ref}
                  number={refNumber(ref)}
                  active={activeRef === ref}
                  label={`Show source ${refNumber(ref)}${location ? `, ${location}` : ""}`}
                  title={location ?? undefined}
                  onClick={() => onCite(ref)}
                />
              );
            })}
          </span>
        </div>
      ))}
    </div>
  );
}
