import type { DetectedKind } from "../../documents/upload-validation.js";
import { extractDocx } from "./docx.js";
import { extractPdf } from "./pdf.js";
import { extractText } from "./text.js";
import type { ExtractedDocument } from "./types.js";

export async function extractDocument(
  kind: DetectedKind,
  mimeType: string,
  bytes: Buffer,
): Promise<ExtractedDocument> {
  switch (kind) {
    case "pdf":
      return extractPdf(bytes);
    case "docx":
      return extractDocx(bytes);
    case "text":
      return extractText(bytes, mimeType);
  }
}

export { ExtractionError } from "./types.js";
export type { ExtractedBlock, ExtractedDocument } from "./types.js";
