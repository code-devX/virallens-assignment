import path from "node:path";
import { SUPPORTED_EXTENSIONS } from "../../contract/index.js";
import { AppError } from "../../errors.js";

/**
 * Decide what an uploaded file actually is.
 *
 * The browser-supplied MIME type and the filename extension are both
 * attacker-controlled, so neither decides anything on its own. We read the
 * magic bytes and require them to agree with the extension; for the formats
 * that have no signature (txt/md/csv) we verify the bytes decode as UTF-8
 * text instead.
 *
 * An allow-list of two signatures, not a general-purpose sniffing library.
 * A sniffer that recognises hundreds of formats runs a parser for each on
 * hostile bytes, and those parsers are attack surface we gain nothing from:
 * file-type's ASF parser could be driven into an infinite loop, and its DOCX
 * probe inflated an archive entry without a budget. Checking a fixed prefix
 * is O(1), parses nothing, and cannot be wrong about formats we never accept.
 * The DOCX container is opened later, by the extractor, under a byte budget.
 */

export type DetectedKind = "pdf" | "docx" | "text";

export interface DetectedFile {
  kind: DetectedKind;
  /** Canonical MIME type we record, not the one the browser claimed. */
  mimeType: string;
  extension: string;
}

const TEXT_EXTENSIONS = new Set([".txt", ".md", ".markdown", ".csv", ".tsv", ".log"]);
const TEXT_MIME: Record<string, string> = {
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
};

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/**
 * "%PDF-" at offset 0. Some readers tolerate leading junk, but searching a
 * window would misread a text file that merely mentions the marker.
 */
const PDF_MAGIC = Buffer.from("%PDF-", "latin1");

/** A local file header, the first record of any non-empty ZIP archive. */
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/**
 * Common formats people upload by mistake, named so the rejection can say
 * what the file is. Not a security boundary: anything unlisted that is not a
 * PDF, a ZIP or valid text is rejected anyway.
 */
const KNOWN_UNSUPPORTED: ReadonlyArray<{ label: string; magic: Buffer }> = [
  { label: "Image (PNG)", magic: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
  { label: "Image (JPEG)", magic: Buffer.from([0xff, 0xd8, 0xff]) },
  { label: "Image (GIF)", magic: Buffer.from("GIF8", "latin1") },
  { label: "Legacy Word (.doc)", magic: Buffer.from([0xd0, 0xcf, 0x11, 0xe0]) },
  { label: "Rich text (.rtf)", magic: Buffer.from("{\\rtf", "latin1") },
  { label: "Executable", magic: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) },
];

/** What the leading bytes say the file is: "pdf", "zip", a named format, or null. */
function sniff(bytes: Buffer): string | null {
  if (bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) return "pdf";
  if (bytes.subarray(0, ZIP_MAGIC.length).equals(ZIP_MAGIC)) return "zip";
  for (const { label, magic } of KNOWN_UNSUPPORTED) {
    if (bytes.subarray(0, magic.length).equals(magic)) return label;
  }
  return null;
}

function reject(message: string): never {
  throw new AppError("unsupported_media_type", message);
}

export async function detectFile(filename: string, bytes: Buffer): Promise<DetectedFile> {
  const extension = path.extname(filename).toLowerCase();
  if (bytes.length === 0) reject("That file is empty.");

  const signature = sniff(bytes);

  if (signature === "pdf") {
    if (extension && extension !== ".pdf") {
      reject(`That file is a PDF but is named "${extension}". Rename it to .pdf and try again.`);
    }
    return { kind: "pdf", mimeType: "application/pdf", extension: ".pdf" };
  }

  // .docx is a ZIP container. The signature says "an archive"; the extension
  // says which kind, and the extractor rejects one without a Word body.
  if (signature === "zip") {
    if (extension !== ".docx") {
      reject(`Archives are not supported. Upload one of: ${SUPPORTED_EXTENSIONS.join(", ")}.`);
    }
    return { kind: "docx", mimeType: DOCX_MIME, extension: ".docx" };
  }

  if (signature) {
    reject(
      `${signature} files are not supported. Upload one of: ${SUPPORTED_EXTENSIONS.join(", ")}.`,
    );
  }

  // No signature: accept only if it is genuinely text with a text extension.
  if (!TEXT_EXTENSIONS.has(extension)) {
    reject(
      `Could not recognise that file. Upload one of: ${SUPPORTED_EXTENSIONS.join(", ")}.`,
    );
  }
  if (!looksLikeUtf8Text(bytes)) {
    reject("That file is named as text but does not contain readable UTF-8 text.");
  }
  return { kind: "text", mimeType: TEXT_MIME[extension] ?? "text/plain", extension };
}

/**
 * A NUL byte or a decode error means binary. We only inspect the first 64 KB:
 * enough to catch binaries, cheap on a 25 MB file.
 */
function looksLikeUtf8Text(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 64 * 1024);
  if (head.includes(0)) return false;
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(head);
  // U+FFFD only appears where a byte sequence was invalid.
  const replacements = (decoded.match(/�/g) ?? []).length;
  return replacements / Math.max(1, decoded.length) < 0.01;
}
