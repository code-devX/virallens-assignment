/**
 * Layout reconstruction from positioned text fragments.
 *
 * A PDF has no paragraphs and no tables — it has glyph runs at coordinates.
 * `pdf.js` hands us those runs; everything structural has to be inferred from
 * geometry. This module is the inference, kept free of any pdf.js types so it
 * can be unit-tested with hand-written fragments (see tests/unit/layout.test.ts).
 *
 * The approach:
 *   1. group fragments into lines by their baseline y,
 *   2. find the body font size (the mode of the line heights) and call lines
 *      meaningfully larger than it headings,
 *   3. detect runs of lines that share vertical whitespace gutters and emit
 *      those as tables,
 *   4. join the rest into paragraphs, breaking on blank-line gaps.
 *
 * What it does not do: multi-column page detection, rotated text, or ruled
 * borderless tables with wrapped cells. Those are called out in the README.
 */

import { DisjointSet } from "../../../lib/disjoint-set.js";

export interface TextFragment {
  text: string;
  /** Left edge, PDF user space. */
  x: number;
  /** Baseline, in a top-down coordinate system (larger = further down). */
  y: number;
  width: number;
  /** Glyph height, used as a proxy for font size. */
  height: number;
  bold?: boolean;
}

export interface Line {
  text: string;
  /** Fragments in reading order, left to right. */
  fragments: TextFragment[];
  y: number;
  height: number;
  x: number;
  endX: number;
  bold: boolean;
}

export type LayoutBlock =
  | { type: "heading"; text: string; level: number }
  | { type: "paragraph"; text: string }
  | { type: "table"; rows: string[][] };

/** Fragments whose baselines differ by less than this share a line. */
const LINE_TOLERANCE_RATIO = 0.55;
/** A gap this many times the median font size means a new paragraph. */
const PARAGRAPH_GAP_RATIO = 1.45;
/** A heading must be at least this much taller than body text. */
const HEADING_SIZE_RATIO = 1.14;
const HEADING_MAX_CHARS = 160;

export function groupIntoLines(fragments: readonly TextFragment[]): Line[] {
  const usable = fragments.filter((f) => f.text.trim().length > 0);
  if (usable.length === 0) return [];

  const medianHeight = median(usable.map((f) => f.height)) || 10;
  const tolerance = Math.max(1, medianHeight * LINE_TOLERANCE_RATIO);

  const sorted = [...usable].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: Line[] = [];
  let bucket: TextFragment[] = [];
  let bucketY = sorted[0]?.y ?? 0;

  const flush = () => {
    if (bucket.length === 0) return;
    bucket.sort((a, b) => a.x - b.x);
    lines.push(buildLine(bucket));
    bucket = [];
  };

  for (const fragment of sorted) {
    if (bucket.length > 0 && Math.abs(fragment.y - bucketY) > tolerance) {
      flush();
      bucketY = fragment.y;
    } else if (bucket.length === 0) {
      bucketY = fragment.y;
    }
    bucket.push(fragment);
  }
  flush();

  return lines;
}

function buildLine(fragments: TextFragment[]): Line {
  const heights = fragments.map((f) => f.height);
  const spaceWidth = Math.max(1.2, (median(heights) || 10) * 0.25);

  let text = "";
  let previousEnd: number | null = null;
  for (const fragment of fragments) {
    if (previousEnd !== null) {
      const gap = fragment.x - previousEnd;
      // pdf.js emits runs without explicit spaces; infer one from the gap.
      if (gap > spaceWidth && !/\s$/.test(text) && !/^\s/.test(fragment.text)) text += " ";
    }
    text += fragment.text;
    previousEnd = fragment.x + fragment.width;
  }

  const first = fragments[0] as TextFragment;
  const last = fragments[fragments.length - 1] as TextFragment;
  return {
    text: text.replace(/\s+/g, " ").trim(),
    fragments,
    y: median(fragments.map((f) => f.y)),
    height: Math.max(...heights),
    x: first.x,
    endX: last.x + last.width,
    bold: fragments.every((f) => f.bold === true),
  };
}

/**
 * A line's "cells": runs of fragments separated by a gutter wide enough to be
 * a column break rather than a word space.
 */
interface Cell {
  text: string;
  x: number;
  endX: number;
}

function splitIntoCells(line: Line, bodySize: number): Cell[] {
  const gutter = Math.max(bodySize * 1.6, 9);
  const cells: Cell[] = [];
  let current: TextFragment[] = [];

  const push = () => {
    if (current.length === 0) return;
    const first = current[0] as TextFragment;
    const last = current[current.length - 1] as TextFragment;
    const text = current
      .map((f) => f.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (text) cells.push({ text, x: first.x, endX: last.x + last.width });
    current = [];
  };

  let previousEnd: number | null = null;
  for (const fragment of line.fragments) {
    if (previousEnd !== null && fragment.x - previousEnd > gutter) push();
    current.push(fragment);
    previousEnd = fragment.x + fragment.width;
  }
  push();
  return cells;
}

/**
 * Turn a page's lines into blocks.
 *
 * Tables are found first, because a table row looks like a short paragraph to
 * every other heuristic. A run of two or more consecutive lines that each
 * split into the same number of cells (>= 2) at roughly the same x positions
 * is a table.
 */
export function linesToBlocks(lines: readonly Line[]): LayoutBlock[] {
  if (lines.length === 0) return [];

  const bodySize = modeOf(lines.map((l) => round(l.height, 1))) ?? median(lines.map((l) => l.height));
  const gapThreshold = bodySize * PARAGRAPH_GAP_RATIO;

  const cellRows = lines.map((line) => splitIntoCells(line, bodySize));
  const blocks: LayoutBlock[] = [];

  let index = 0;
  let paragraph: string[] = [];
  let paragraphEnd: number | null = null;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const text = joinWrappedLines(paragraph);
    if (text) blocks.push({ type: "paragraph", text });
    paragraph = [];
  };

  while (index < lines.length) {
    const run = findTableRun(lines, cellRows, index, bodySize);
    if (run) {
      flushParagraph();
      blocks.push({ type: "table", rows: run.rows });
      index = run.endExclusive;
      paragraphEnd = lines[index - 1]?.y ?? paragraphEnd;
      continue;
    }

    const line = lines[index] as Line;
    const gap = paragraphEnd === null ? 0 : line.y - paragraphEnd;

    if (isHeading(line, bodySize)) {
      flushParagraph();
      blocks.push({
        type: "heading",
        text: line.text,
        level: headingLevel(line, bodySize),
      });
    } else {
      if (gap > gapThreshold) flushParagraph();
      paragraph.push(line.text);
    }

    paragraphEnd = line.y;
    index += 1;
  }
  flushParagraph();

  return blocks;
}

function isHeading(line: Line, bodySize: number): boolean {
  if (line.text.length === 0 || line.text.length > HEADING_MAX_CHARS) return false;
  // Sentence-ending punctuation is a strong signal it is prose.
  if (/[.;,]$/.test(line.text)) return false;
  if (line.height >= bodySize * HEADING_SIZE_RATIO) return true;
  // Same size but bold and short: a run-in heading.
  if (line.bold && line.text.length <= 80) return true;
  // Numbered section headings: "3.", "3.1", "Appendix B".
  return /^(?:\d+(?:\.\d+)*\.?\s+\S|appendix\s+[a-z0-9]+\b)/i.test(line.text)
    ? line.text.length <= 90
    : false;
}

function headingLevel(line: Line, bodySize: number): number {
  const ratio = line.height / bodySize;
  if (ratio >= 1.8) return 1;
  if (ratio >= 1.45) return 2;
  if (ratio >= 1.2) return 3;
  const numbered = /^(\d+(?:\.\d+)*)/.exec(line.text);
  if (numbered) return Math.min(6, (numbered[1] as string).split(".").length + 1);
  return 4;
}

interface TableRun {
  rows: string[][];
  endExclusive: number;
}

/**
 * Find a table starting at `start`, or null.
 *
 * The hard part is deciding which cells belong to the same column, and the
 * reason it is hard is that **column membership is transitive while cell
 * alignment is not**. Consider three rows of right-aligned numbers under a
 * centred header:
 *
 *     Category        Limit      Approver        <- header, centred per column
 *       Travel         2000   Line manager
 *    Equipment         1200  Department head
 *
 * The header cell "Limit" starts well left of "2000", which starts left of
 * "1200" — no two of the three need be within tolerance of each other, yet all
 * three are one column, linked through the cells between them. The previous
 * implementation took its column anchors from the *first row alone*, which is
 * exactly the row most likely to be laid out differently from the rest, and so
 * either broke the run early or dropped later cells into the wrong column. A
 * cited figure under the wrong heading is the worst failure this extractor has:
 * the number is real and the label beside it is not.
 *
 * So: gather every cell position in the candidate run, union the ones close
 * enough to be the same column, and let transitivity do the rest. That is a
 * disjoint-set problem, and `DisjointSet` solves it in near-linear time with no
 * label-reconciliation pass — see `src/lib/disjoint-set.ts`.
 *
 * Steps:
 *   1. Extend the run over consecutive lines that each split into >= 2 cells.
 *   2. Union cell positions within `tolerance`. Sorting first means only
 *      adjacent pairs need comparing — O(n log n), not O(n^2).
 *   3. Treat each resulting cluster as a column, ordered left to right.
 *   4. Verify it is really a table, and end the run where it stops being one.
 */
function findTableRun(
  lines: readonly Line[],
  cellRows: readonly Cell[][],
  start: number,
  bodySize: number,
): TableRun | null {
  const firstCells = cellRows[start];
  if (!firstCells || firstCells.length < 2) return null;

  // ── 1. Candidate run: consecutive lines that could be rows ───────────────
  let endExclusive = start;
  while (endExclusive < lines.length) {
    const cells = cellRows[endExclusive];
    if (!cells || cells.length < 2) break;
    endExclusive += 1;
  }
  if (endExclusive - start < 2) return null;

  const tolerance = Math.max(bodySize * 2.2, 14);

  // ── 2. Cluster cell positions into columns with union-find ───────────────
  // Every cell of every candidate row as one flat list, so a single
  // DisjointSet spans the whole run rather than one row at a time.
  const positions: Array<{ x: number }> = [];
  const rowOffsets: number[] = [];
  for (let row = start; row < endExclusive; row++) {
    rowOffsets.push(positions.length);
    for (const cell of cellRows[row] as Cell[]) positions.push({ x: cell.x });
  }

  const dsu = new DisjointSet(positions.length);
  // Sorting by position first means transitive chains are built by comparing
  // neighbours only: if two sorted entries are within tolerance then so is
  // every adjacent pair between them, so the chain is already covered.
  const order = positions
    .map((_, index) => index)
    .sort((a, b) => (positions[a] as { x: number }).x - (positions[b] as { x: number }).x);

  for (let i = 1; i < order.length; i++) {
    const left = order[i - 1] as number;
    const right = order[i] as number;
    if ((positions[right] as { x: number }).x - (positions[left] as { x: number }).x <= tolerance) {
      dsu.union(left, right);
    }
  }

  // ── 3. Columns, left to right ────────────────────────────────────────────
  // groupsAsArrays() is deterministic regardless of union order, so the same
  // PDF reprocessed yields byte-identical chunks.
  const columns = dsu
    .groupsAsArrays()
    .map((members) => ({
      members,
      left: Math.min(...members.map((i) => (positions[i] as { x: number }).x)),
    }))
    .sort((a, b) => a.left - b.left);

  if (columns.length < 2) return null;

  // A table has about as many columns as its widest row has cells. Many more
  // than that means the positions did not really align and each stray cell
  // opened a column of its own — the signature of prose that the gutter
  // detector happened to split, or of a layout too ragged to read. Emitting it
  // as a sparse table would invent a header row over mostly empty cells, which
  // is precisely the kind of confident-looking wrong structure this extractor
  // must not produce. One spare column is allowed for a genuinely empty cell.
  const widestRow = Math.max(...Array.from({ length: endExclusive - start }, (_, i) =>
    (cellRows[start + i] as Cell[]).length));
  if (columns.length > widestRow + 1) return null;

  /** Flat position index -> column index. */
  const columnOf = new Map<number, number>();
  columns.forEach((column, columnIndex) => {
    for (const member of column.members) columnOf.set(member, columnIndex);
  });

  // ── 4. Is it actually a table, and where does it end? ────────────────────
  // A row qualifies when its cells land in distinct columns. Two cells sharing
  // a column means the gutter detector split prose, not a table.
  const rows: string[][] = [];
  let wellFormedRows = 0;

  for (let row = start; row < endExclusive; row++) {
    const cells = cellRows[row] as Cell[];
    const offset = rowOffsets[row - start] as number;
    const assembled = new Array<string>(columns.length).fill("");
    let wellFormed = true;

    for (let cellIndex = 0; cellIndex < cells.length; cellIndex++) {
      const cell = cells[cellIndex] as Cell;
      const columnIndex = columnOf.get(offset + cellIndex) ?? 0;
      const existing = assembled[columnIndex] as string;
      if (existing) {
        // Keep the text — document content is never dropped — but this row is
        // not evidence of a table.
        assembled[columnIndex] = `${existing} ${cell.text}`;
        wellFormed = false;
      } else {
        assembled[columnIndex] = cell.text;
      }
    }

    if (!wellFormed && wellFormedRows >= 2) {
      // The table ended here. Leave this line to the paragraph path.
      endExclusive = row;
      break;
    }
    rows.push(assembled);
    if (wellFormed) wellFormedRows += 1;
  }

  if (wellFormedRows < 2) return null;
  // A two-row, two-column "table" is almost always a key/value pair in prose
  // ("Date: 4 March"). Demand more rows or more columns before committing: an
  // invented header row is worse than a missed table, because a reader trusts
  // the header when checking a cited figure.
  if (rows.length === 2 && columns.length === 2) return null;

  return { rows: normalizeRowWidths(rows), endExclusive };
}

function normalizeRowWidths(rows: readonly string[][]): string[][] {
  const width = Math.max(...rows.map((r) => r.length));
  return rows.map((row) => {
    const padded = [...row];
    while (padded.length < width) padded.push("");
    return padded;
  });
}

/** GitHub-flavoured Markdown, with the first row treated as the header. */
export function tableToMarkdown(rows: readonly string[][]): string {
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const escapeCell = (cell: string) => cell.replace(/\|/g, "\\|").replace(/\n/g, " ").trim();
  const render = (row: readonly string[]) => {
    const cells = Array.from({ length: width }, (_, i) => escapeCell(row[i] ?? ""));
    return `| ${cells.join(" | ")} |`;
  };

  const header = rows[0] as string[];
  const separator = `| ${Array.from({ length: width }, () => "---").join(" | ")} |`;
  const body = rows.slice(1).map(render);
  return [render(header), separator, ...body].join("\n");
}

/**
 * Join lines of one paragraph, undoing hyphenation at line ends. Called per
 * paragraph rather than on the whole document so a hyphen at the end of a
 * heading is never merged into the next sentence.
 */
export function joinWrappedLines(lines: readonly string[]): string {
  let out = "";
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (!out) {
      out = line;
      continue;
    }
    if (/\p{Ll}-$/u.test(out) && /^\p{Ll}/u.test(line)) {
      out = `${out.slice(0, -1)}${line}`;
    } else {
      out = `${out} ${line}`;
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

/* ── small numeric helpers ─────────────────────────────────────────────────── */

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2
    : (sorted[middle] as number);
}

function modeOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const counts = new Map<number, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: number | null = null;
  let bestCount = 0;
  for (const [value, count] of counts) {
    // Ties break towards the smaller size: body text is the most common and
    // the smallest of the common sizes.
    if (count > bestCount || (count === bestCount && best !== null && value < best)) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
