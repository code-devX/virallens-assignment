import { env } from "../../../env.js";
import { logger } from "../../../logger.js";
import { normalizeWhitespace } from "../../../util/text.js";
import {
  groupIntoLines,
  linesToBlocks,
  tableToMarkdown,
  type TextFragment,
} from "./layout.js";
import { ExtractionError, type ExtractedBlock, type ExtractedDocument } from "./types.js";

/**
 * PDF text extraction with layout and table reconstruction.
 *
 * pdf.js is used purely as a text-fragment source: it is the same engine
 * Firefox ships, so it handles the real-world encoding mess (CID fonts,
 * Identity-H, broken xref tables) that lighter parsers choke on. Everything
 * above the fragment level — lines, headings, tables, paragraphs — is our own
 * (see layout.ts), because `getTextContent()` alone returns a soup of runs
 * that loses exactly the structure a retrieval system needs.
 *
 * Running pdf.js in-process is safe here because we never render: no canvas,
 * `isEvalSupported: false` so no font-program evaluation, and the worker is
 * disabled so a malformed file surfaces as a rejected promise rather than a
 * dead worker thread.
 */

type PdfModule = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let pdfjsPromise: Promise<PdfModule> | null = null;

/** Loaded on first use: it is a large module and most requests never need it. */
async function loadPdfjs(): Promise<PdfModule> {
  pdfjsPromise ??= import("pdfjs-dist/legacy/build/pdf.mjs");
  return pdfjsPromise;
}

interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  fontName?: string;
  hasEOL?: boolean;
}

export async function extractPdf(bytes: Buffer): Promise<ExtractedDocument> {
  const pdfjs = await loadPdfjs();
  const warnings: string[] = [];

  // pdf.js takes ownership of the buffer, so hand it a copy — the original is
  // still needed to compute the checksum and write to storage.
  const data = new Uint8Array(bytes.subarray(0));

  let pdf: Awaited<ReturnType<PdfModule["getDocument"]>["promise"]>;
  try {
    pdf = await pdfjs.getDocument({
      data,
      isEvalSupported: false,
      useSystemFonts: false,
      // Our own layout code needs no fonts rendered; skipping the CMap and
      // font-data fetches keeps extraction offline and fast.
      disableFontFace: true,
      // Surface a password-protected file as an error instead of hanging on a
      // prompt callback that will never be answered.
      password: "",
    }).promise;
  } catch (error) {
    throw toExtractionError(error);
  }

  try {
    if (pdf.numPages === 0) throw new ExtractionError("That PDF has no pages.");
    if (pdf.numPages > env.MAX_PDF_PAGES) {
      throw new ExtractionError(
        `That PDF has ${pdf.numPages} pages, over the ${env.MAX_PDF_PAGES}-page limit.`,
      );
    }

    const blocks: ExtractedBlock[] = [];
    let charCount = 0;
    let pagesWithText = 0;

    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        const fragments = toFragments(content.items as unknown as PdfTextItem[]);
        if (fragments.length === 0) continue;
        pagesWithText += 1;

        const lines = groupIntoLines(fragments);
        const pageBlocks = linesToBlocks(dropRunningHeaders(lines, pageNumber, pdf.numPages));

        for (const block of pageBlocks) {
          if (block.type === "table") {
            const markdown = tableToMarkdown(block.rows);
            if (!markdown) continue;
            charCount += markdown.length;
            blocks.push({ type: "table", text: markdown, pageFrom: pageNumber, pageTo: pageNumber });
            continue;
          }

          const text = normalizeWhitespace(block.text);
          if (!text) continue;
          charCount += text.length;
          blocks.push(
            block.type === "heading"
              ? {
                  type: "heading",
                  text,
                  level: block.level,
                  pageFrom: pageNumber,
                  pageTo: pageNumber,
                }
              : { type: "paragraph", text, pageFrom: pageNumber, pageTo: pageNumber },
          );
        }
      } finally {
        // Without this, pdf.js holds every page's operator list for the life
        // of the document — a 500-page file will exhaust the heap.
        page.cleanup();
      }
    }

    if (charCount === 0) {
      throw new ExtractionError(
        "No text could be read from that PDF. It looks like a scan — run OCR on it first, " +
          "then upload the searchable version.",
      );
    }
    if (pagesWithText < pdf.numPages * 0.6) {
      warnings.push(
        `Only ${pagesWithText} of ${pdf.numPages} pages contained extractable text. ` +
          "Pages that are images will not be searchable.",
      );
    }

    const merged = mergeTablesAcrossPages(blocks);
    logger.debug(
      { pages: pdf.numPages, blocks: merged.length, charCount },
      "pdf extraction complete",
    );
    return { blocks: merged, pageCount: pdf.numPages, charCount, warnings };
  } finally {
    await pdf.destroy().catch(() => {});
  }
}

function toFragments(items: readonly PdfTextItem[]): TextFragment[] {
  const fragments: TextFragment[] = [];
  for (const item of items) {
    if (typeof item.str !== "string" || item.str.trim().length === 0) continue;
    const transform = item.transform;
    if (!Array.isArray(transform) || transform.length < 6) continue;

    const scaleY = Math.abs(transform[3] as number) || Math.abs(item.height) || 10;
    fragments.push({
      text: item.str,
      x: transform[4] as number,
      // pdf.js y grows upwards; negate so the layout code can treat y as
      // "distance down the page" like every other coordinate system here.
      y: -(transform[5] as number),
      width: Math.abs(item.width) || item.str.length * scaleY * 0.5,
      height: scaleY,
      bold: /bold|black|heavy|semibold/i.test(item.fontName ?? ""),
    });
  }
  return fragments;
}

/**
 * Drop repeated page furniture.
 *
 * Running headers, footers and page numbers are noise that otherwise lands in
 * every chunk and dilutes its embedding. We only remove the topmost/bottommost
 * line, and only when it looks like furniture (very short, or a bare number),
 * so a genuine first-line heading survives.
 */
function dropRunningHeaders(
  lines: ReturnType<typeof groupIntoLines>,
  pageNumber: number,
  totalPages: number,
): ReturnType<typeof groupIntoLines> {
  if (totalPages < 3 || lines.length < 4) return lines;

  const isFurniture = (text: string): boolean => {
    const trimmed = text.trim();
    if (trimmed.length === 0) return true;
    if (/^[-–—\s]*\d{1,4}[-–—\s]*$/.test(trimmed)) return true;
    if (new RegExp(`\\bpage\\s+${pageNumber}\\b`, "i").test(trimmed)) return true;
    return /^page\s+\d+\s*(of\s*\d+)?$/i.test(trimmed);
  };

  let start = 0;
  let end = lines.length;
  if (isFurniture((lines[start] as { text: string }).text)) start += 1;
  if (end > start && isFurniture((lines[end - 1] as { text: string }).text)) end -= 1;
  return lines.slice(start, end);
}

/**
 * Stitch a table that was split by a page break.
 *
 * A long table continuing onto the next page arrives as two table blocks with
 * the same column count and no prose between them. Joining them keeps the
 * header row attached to the continuation rows, which is what makes the second
 * half answerable at all.
 */
function mergeTablesAcrossPages(blocks: readonly ExtractedBlock[]): ExtractedBlock[] {
  const out: ExtractedBlock[] = [];
  for (const block of blocks) {
    const previous = out[out.length - 1];
    if (
      block.type === "table" &&
      previous?.type === "table" &&
      block.pageFrom === previous.pageTo + 1 &&
      columnCount(previous.text) === columnCount(block.text)
    ) {
      const continuation = stripMarkdownHeader(block.text);
      if (continuation) {
        previous.text = `${previous.text}\n${continuation}`;
        previous.pageTo = block.pageTo;
        continue;
      }
    }
    out.push({ ...block });
  }
  return out;
}

function columnCount(markdown: string): number {
  const firstLine = markdown.split("\n", 1)[0] ?? "";
  return firstLine.split("|").length;
}

/** Remove the header row and separator from a continuation fragment. */
function stripMarkdownHeader(markdown: string): string {
  const lines = markdown.split("\n");
  if (lines.length >= 2 && /^\|[\s:|-]+\|$/.test((lines[1] as string).trim())) {
    return lines.slice(2).join("\n");
  }
  return markdown;
}

function toExtractionError(error: unknown): ExtractionError {
  const name = (error as { name?: string } | null)?.name ?? "";
  const message = (error as { message?: string } | null)?.message ?? "";

  if (name === "PasswordException" || /password/i.test(message)) {
    return new ExtractionError(
      "That PDF is password protected. Remove the password and upload it again.",
      { cause: error },
    );
  }
  if (name === "InvalidPDFException" || /invalid pdf|corrupt/i.test(message)) {
    return new ExtractionError("That file is not a readable PDF — it may be corrupted.", {
      cause: error,
    });
  }
  return new ExtractionError("That PDF could not be opened.", { cause: error });
}
