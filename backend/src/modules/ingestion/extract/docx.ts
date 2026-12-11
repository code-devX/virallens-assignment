import { htmlToMarkdown } from "./html-to-markdown.js";
import { extractText } from "./text.js";
import { ExtractionError, type ExtractedDocument } from "./types.js";
import { assertZipWithinLimits, DOCX_ZIP_LIMITS } from "./zip-guard.js";

/**
 * Word documents.
 *
 * `mammoth` is the reliable part: it reads the OOXML and maps Word's styles to
 * semantic HTML, including real heading levels and table grids. We convert
 * that HTML to Markdown (see html-to-markdown.ts) and hand it to the Markdown
 * extractor, so .docx and .md share one structure parser rather than having
 * two that can disagree.
 *
 * .docx has no fixed pagination — page breaks are decided by whatever renders
 * the file — so `pageCount` is null and citations fall back to the heading
 * breadcrumb. Reporting a page number Word only computes at layout time would
 * make the citation unverifiable, which is worse than not having one.
 */
export async function extractDocx(bytes: Buffer): Promise<ExtractedDocument> {
  // Before mammoth sees the file: it inflates every part into memory, with no
  // limit of its own.
  await assertZipWithinLimits(bytes, DOCX_ZIP_LIMITS);

  const mammoth = (await import("mammoth")).default;

  let html: string;
  let messages: Array<{ type: string; message: string }>;
  try {
    const result = await mammoth.convertToHtml(
      { buffer: bytes },
      {
        // Map Word's built-in heading styles explicitly: a document that uses
        // "Title" or "Subtitle" otherwise comes through as plain paragraphs
        // and loses its whole outline.
        styleMap: [
          "p[style-name='Title'] => h1:fresh",
          "p[style-name='Subtitle'] => h2:fresh",
          "p[style-name='Heading 1'] => h1:fresh",
          "p[style-name='Heading 2'] => h2:fresh",
          "p[style-name='Heading 3'] => h3:fresh",
          "p[style-name='Heading 4'] => h4:fresh",
          "p[style-name='Heading 5'] => h5:fresh",
          "p[style-name='Heading 6'] => h6:fresh",
        ],
        ignoreEmptyParagraphs: true,
        // Never resolve external references out of an uploaded file.
        externalFileAccess: false,
      },
    );
    html = result.value;
    messages = result.messages;
  } catch (error) {
    throw new ExtractionError(
      "That Word document could not be read. Re-save it as .docx and try again.",
      { cause: error },
    );
  }

  const markdown = htmlToMarkdown(html);
  if (!markdown.trim()) {
    throw new ExtractionError(
      "That Word document contains no text. If its content is images, run OCR first.",
    );
  }

  const extracted = extractText(Buffer.from(markdown, "utf8"), "text/markdown");

  // mammoth reports content it could not convert (embedded objects, exotic
  // styles). Surface it: the user should know part of the file is missing.
  const warnings = messages
    .filter((message) => message.type === "warning" || message.type === "error")
    .map((message) => message.message)
    .slice(0, 5);

  return { ...extracted, pageCount: null, warnings: [...extracted.warnings, ...warnings] };
}
