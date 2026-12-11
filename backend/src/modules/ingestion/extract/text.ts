import { dehyphenate, normalizeWhitespace } from "../../../util/text.js";
import { joinWrappedLines, tableToMarkdown } from "./layout.js";
import { ExtractionError, type ExtractedBlock, type ExtractedDocument } from "./types.js";

/**
 * Plain text, Markdown and delimited data.
 *
 * Markdown already carries the structure we spend effort inferring from PDFs,
 * so we read it rather than re-derive it: ATX headings become headings, pipe
 * tables and fenced blocks stay intact, blank lines separate paragraphs.
 */

export function extractText(bytes: Buffer, mimeType: string): ExtractedDocument {
  const raw = decodeUtf8(bytes);
  if (!raw.trim()) throw new ExtractionError("That file contains no text.");

  const blocks =
    mimeType === "text/csv" || mimeType === "text/tab-separated-values"
      ? delimitedToBlocks(raw, mimeType === "text/csv" ? "," : "\t")
      : markdownToBlocks(raw);

  if (blocks.length === 0) throw new ExtractionError("That file contains no readable text.");

  return {
    blocks,
    pageCount: null,
    charCount: blocks.reduce((sum, block) => sum + block.text.length, 0),
    warnings: [],
  };
}

function decodeUtf8(bytes: Buffer): string {
  // Strip a UTF-8 BOM, which otherwise becomes a stray character in the first
  // heading and breaks the ATX match.
  const body =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? bytes.subarray(3)
      : bytes;
  return new TextDecoder("utf-8", { fatal: false }).decode(body).replace(/\r\n?/g, "\n");
}

function markdownToBlocks(raw: string): ExtractedBlock[] {
  const lines = raw.split("\n");
  const blocks: ExtractedBlock[] = [];
  let paragraph: string[] = [];
  let tableRows: string[][] = [];
  let fence: string | null = null;
  let fenced: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    // A single newline inside a Markdown paragraph is a soft wrap, not a
    // break: join the lines (undoing hyphenation) so the chunk reads as prose.
    const text = normalizeWhitespace(dehyphenate(joinWrappedLines(paragraph)));
    if (text) blocks.push({ type: "paragraph", text, pageFrom: 1, pageTo: 1 });
    paragraph = [];
  };

  const flushTable = () => {
    if (tableRows.length === 0) return;
    const markdown = tableToMarkdown(tableRows);
    if (markdown) blocks.push({ type: "table", text: markdown, pageFrom: 1, pageTo: 1 });
    tableRows = [];
  };

  for (const line of lines) {
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] as string;
      if (fence === null) {
        flushParagraph();
        flushTable();
        fence = marker[0] as string;
        fenced = [line];
      } else if (line.trimStart().startsWith(fence)) {
        fenced.push(line);
        // A code block is kept verbatim: reflowing it destroys its meaning.
        blocks.push({ type: "paragraph", text: fenced.join("\n"), pageFrom: 1, pageTo: 1 });
        fence = null;
        fenced = [];
      } else {
        fenced.push(line);
      }
      continue;
    }
    if (fence !== null) {
      fenced.push(line);
      continue;
    }

    const heading = /^(#{1,6})\s+(.*\S)\s*$/.exec(line);
    if (heading) {
      flushParagraph();
      flushTable();
      blocks.push({
        type: "heading",
        text: normalizeWhitespace((heading[2] as string).replace(/\s*#+\s*$/, "")),
        level: (heading[1] as string).length,
        pageFrom: 1,
        pageTo: 1,
      });
      continue;
    }

    // Setext heading: a line of = or - directly under text.
    const setext = /^\s*(=+|-{3,})\s*$/.exec(line);
    if (setext && paragraph.length === 1) {
      const text = normalizeWhitespace(paragraph[0] as string);
      paragraph = [];
      if (text) {
        blocks.push({
          type: "heading",
          text,
          level: (setext[1] as string).startsWith("=") ? 1 : 2,
          pageFrom: 1,
          pageTo: 1,
        });
        continue;
      }
    }

    if (isPipeTableRow(line)) {
      flushParagraph();
      if (!isPipeSeparator(line)) tableRows.push(splitPipeRow(line));
      continue;
    }
    flushTable();

    if (line.trim() === "") {
      flushParagraph();
      continue;
    }
    paragraph.push(line);
  }

  if (fence !== null && fenced.length > 0) {
    blocks.push({ type: "paragraph", text: fenced.join("\n"), pageFrom: 1, pageTo: 1 });
  }
  flushParagraph();
  flushTable();
  return blocks;
}

const isPipeTableRow = (line: string): boolean => /^\s*\|.*\|\s*$/.test(line);
const isPipeSeparator = (line: string): boolean => /^\s*\|[\s:|-]+\|\s*$/.test(line);

function splitPipeRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.replace(/\\\|/g, "|").trim());
}

/**
 * CSV/TSV.
 *
 * Rows are emitted as Markdown tables in blocks of a bounded size, so a
 * 50,000-row export becomes many retrievable tables that each keep the header
 * row rather than one table nothing can cite.
 */
const CSV_ROWS_PER_BLOCK = 40;

function delimitedToBlocks(raw: string, delimiter: string): ExtractedBlock[] {
  const rows = parseDelimited(raw, delimiter);
  if (rows.length === 0) return [];

  const header = rows[0] as string[];
  const dataRows = rows.slice(1);
  if (dataRows.length === 0) {
    return [{ type: "table", text: tableToMarkdown([header]), pageFrom: 1, pageTo: 1 }];
  }

  const blocks: ExtractedBlock[] = [];
  for (let i = 0; i < dataRows.length; i += CSV_ROWS_PER_BLOCK) {
    const slice = dataRows.slice(i, i + CSV_ROWS_PER_BLOCK);
    blocks.push({
      type: "table",
      text: tableToMarkdown([header, ...slice]),
      pageFrom: 1,
      pageTo: 1,
    });
  }
  return blocks;
}

/** RFC 4180: quoted fields, doubled quotes, embedded newlines. */
function parseDelimited(raw: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const char = raw[i] as string;
    if (inQuotes) {
      if (char === '"') {
        if (raw[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field === "") {
      inQuotes = true;
    } else if (char === delimiter) {
      row.push(field.trim());
      field = "";
    } else if (char === "\n") {
      row.push(field.trim());
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell !== "")) rows.push(row);
  return rows;
}
