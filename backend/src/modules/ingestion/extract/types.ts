/**
 * The one shape every extractor produces.
 *
 * Extraction deliberately does not return a flat string. Chunking needs to
 * know what a heading is (to build the breadcrumb that gives a passage
 * context), what a table is (so it is never split mid-row), and which page a
 * passage came from (so a citation can say "page 12"). Flattening first and
 * trying to recover that later does not work.
 */

export type BlockType = "heading" | "paragraph" | "table" | "list";

export interface ExtractedBlock {
  type: BlockType;
  /**
   * Plain text for prose, GitHub-flavoured Markdown for tables. Markdown
   * because the model reads a pipe table reliably and a user recognises it.
   */
  text: string;
  /** 1-6 for headings, undefined otherwise. */
  level?: number;
  pageFrom: number;
  pageTo: number;
}

export interface ExtractedDocument {
  blocks: ExtractedBlock[];
  /** Null for formats without pagination (txt, md, docx). */
  pageCount: number | null;
  charCount: number;
  /** Non-fatal problems worth telling the user about. */
  warnings: string[];
}

export class ExtractionError extends Error {
  constructor(
    /** Shown to the user, so it must be plain and contain no document text. */
    readonly userMessage: string,
    options?: { cause?: unknown },
  ) {
    super(userMessage, options);
    this.name = "ExtractionError";
  }
}
