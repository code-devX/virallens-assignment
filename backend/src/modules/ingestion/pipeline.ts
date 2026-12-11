import { env } from "../../env.js";
import { logger } from "../../logger.js";
import { embedTexts, embeddingIdentity } from "../../ai/embeddings/index.js";
import * as documents from "../documents/document.repo.js";
import { getObject } from "../documents/storage.js";
import { detectFile } from "../documents/upload-validation.js";
import { writeAudit } from "../auth/auth.repo.js";
import { chunkDocument, type ChunkDraft } from "./chunk.js";
import { extractDocument, ExtractionError } from "./extract/index.js";

/**
 * Turn an uploaded file into retrievable, cited passages.
 *
 *   read bytes → identify format → extract structure → chunk → embed → publish
 *
 * Publishing is the only step that writes to the searchable index, and it is
 * one transaction (see `publishVersion`). Until it commits, the previous
 * version keeps answering questions; after it commits, only the new one does.
 * There is no moment where a user's question hits a half-indexed document.
 */

export interface IngestOutcome {
  versionId: string;
  /**
   * False when the work finished but must not go live: the document was
   * deleted meanwhile, or a newer version was published first.
   */
  published: boolean;
  chunkCount: number;
  /**
   * Chunks whose embedding was reused because their text was byte-identical to
   * a passage already embedded — almost always the previous version of the same
   * document. Reported so the saving is measurable rather than asserted, and so
   * a test can prove the reuse happened.
   */
  reusedEmbeddings: number;
  pageCount: number | null;
  supersededVersionIds: string[];
  warnings: string[];
  durationMs: number;
}

/** A failure the user can act on, which should not be retried as-is. */
export class PermanentIngestError extends Error {
  constructor(readonly userMessage: string, options?: { cause?: unknown }) {
    super(userMessage, options);
    this.name = "PermanentIngestError";
  }
}

export async function ingestVersion(
  versionId: string,
  options: { restore: boolean },
): Promise<IngestOutcome> {
  const startedAt = performance.now();
  const version = await documents.getVersionForWorker(versionId);
  if (!version) {
    // The document was deleted while queued. Nothing to do, and not an error:
    // deletion wins over in-flight work by design.
    throw new PermanentIngestError("This document was deleted before it finished processing.");
  }

  const log = logger.child({
    versionId,
    documentId: version.document_id,
    userId: version.user_id,
    versionNo: version.version_no,
  });

  await documents.markVersionProcessing(versionId);

  let bytes: Buffer;
  try {
    bytes = await getObject(version.storage_key);
  } catch (error) {
    throw new PermanentIngestError(
      "The stored file could not be read. Upload it again.",
      { cause: error },
    );
  }

  // Re-identify from the bytes rather than trusting the stored MIME type: this
  // code also runs on reprocess, possibly after the detector improved.
  const detected = await detectFile(version.filename, bytes);

  let extracted;
  try {
    extracted = await extractDocument(detected.kind, detected.mimeType, bytes);
  } catch (error) {
    if (error instanceof ExtractionError) {
      throw new PermanentIngestError(error.userMessage, { cause: error });
    }
    throw error;
  }

  log.info(
    {
      blocks: extracted.blocks.length,
      pages: extracted.pageCount,
      chars: extracted.charCount,
      tables: extracted.blocks.filter((b) => b.type === "table").length,
    },
    "extracted document",
  );

  const drafts = chunkDocument(extracted.blocks, {
    targetTokens: env.CHUNK_TARGET_TOKENS,
    overlapTokens: env.CHUNK_OVERLAP_TOKENS,
  });

  if (drafts.length === 0) {
    throw new PermanentIngestError(
      "No readable passages could be built from that file. If it is a scan, run OCR first.",
    );
  }

  // ── Embed, reusing vectors for text that has not changed ─────────────────
  //
  // "I often upload a newer version of a document" is one of this product's
  // requirements, and a new version of a long document is the old one with a
  // few clauses edited — so most of its chunks are text whose embedding is
  // already stored. Recomputing them is a paid provider call each, and a
  // proportional wait, for a vector the database is already holding.
  //
  // **Reuse requires the text to be byte-identical**, and that is not a
  // conservative choice, it is the only correct one. An earlier version of this
  // matched passages by SimHash fingerprint within three bits — which is the
  // right tool for asking "do these two passages say the same thing", and the
  // wrong tool for asking "may this vector stand in for that text". Changing a
  // figure from 1200 to 1500 moves almost no bits, so the fold accepted it and
  // the chunk was stored with an embedding computed for the *old* number. The
  // text was right and the vector was stale: nothing threw, nothing failed a
  // test, and retrieval was quietly worse for exactly the question the edit was
  // about. Exact equality cannot do that.
  //
  // Nothing is dropped either way. Every passage stays indexed with its own
  // ordinal, page range and heading breadcrumb, so a citation still points at
  // the occurrence a reader can find. Only the work is shared.
  //
  // The key is the whole chunk text, breadcrumb included, because that is
  // exactly what gets embedded.
  const storedVectors = new Map<string, number[]>();
  const previousChunks = await documents.loadActiveVersionEmbeddings({
    userId: version.user_id,
    documentId: version.document_id,
    embeddingModel: embeddingIdentity,
  });
  for (const previous of previousChunks) {
    if (!storedVectors.has(previous.content)) storedVectors.set(previous.content, previous.embedding);
  }

  /** Drafts whose vector must still be computed. */
  const toEmbed: number[] = [];
  const vectors = new Array<number[] | null>(drafts.length).fill(null);

  for (let i = 0; i < drafts.length; i++) {
    const draft = drafts[i] as ChunkDraft;
    const stored = storedVectors.get(draft.content);
    if (stored) {
      // Copied, never aliased: the insert path and pgvector formatting treat a
      // vector as their own, and sharing one array would let one chunk's
      // normalisation rewrite another's embedding.
      vectors[i] = [...stored];
      continue;
    }
    toEmbed.push(i);
  }

  const computed = await embedTexts(
    toEmbed.map((index) => (drafts[index] as ChunkDraft).content),
    "document",
  );
  if (computed.length !== toEmbed.length) {
    // Transient provider weirdness — worth a retry.
    throw new Error(
      `embedding count mismatch: ${computed.length} vectors for ${toEmbed.length} passages`,
    );
  }

  toEmbed.forEach((draftIndex, position) => {
    const vector = computed[position] as number[];
    vectors[draftIndex] = vector;
    // A passage repeated verbatim later in this same document reuses it too.
    const content = (drafts[draftIndex] as ChunkDraft).content;
    if (!storedVectors.has(content)) storedVectors.set(content, vector);
  });

  const reusedEmbeddings = drafts.length - toEmbed.length;
  if (reusedEmbeddings > 0) {
    log.info(
      { chunks: drafts.length, embeddingsComputed: toEmbed.length, reusedEmbeddings },
      "reused stored embeddings for unchanged passages",
    );
  }

  // Only paginated formats get page citations. Markdown and .docx have no
  // pages, so the extractors' placeholder page 1 would show up in the UI as
  // "page 1" — a precise-looking claim about a document that has no page 1.
  // Drop it and let the heading breadcrumb locate the passage.
  const paginated = extracted.pageCount !== null;

  const chunks: documents.ChunkToInsert[] = drafts.map((draft: ChunkDraft, index) => ({
    ordinal: draft.ordinal,
    kind: draft.kind,
    headingPath: draft.headingPath,
    pageFrom: paginated ? draft.pageFrom : null,
    pageTo: paginated ? draft.pageTo : null,
    content: draft.content,
    contentTokens: draft.contentTokens,
    embedding: vectors[index] as number[],
  }));

  const { published, supersededVersionIds, chunkCount } = await documents.publishVersion({
    versionId,
    documentId: version.document_id,
    userId: version.user_id,
    chunks,
    embeddingModel: embeddingIdentity,
    pageCount: extracted.pageCount,
    charCount: extracted.charCount,
    restore: options.restore,
  });

  const durationMs = Math.round(performance.now() - startedAt);

  if (!published) {
    log.info({ durationMs }, "version processed but not published: deleted or already superseded");
    return {
      versionId,
      published: false,
      chunkCount: 0,
      reusedEmbeddings,
      pageCount: extracted.pageCount,
      supersededVersionIds: [],
      warnings: extracted.warnings,
      durationMs,
    };
  }

  await writeAudit({
    userId: version.user_id,
    action: "document.version_published",
    subjectType: "document_version",
    subjectId: versionId,
    metadata: {
      documentId: version.document_id,
      versionNo: version.version_no,
      chunkCount,
      pageCount: extracted.pageCount,
      // Recording which versions stopped being searchable is the audit trail
      // for "answers must not come from the old one".
      supersededVersionIds,
      supersededChunksRemoved: supersededVersionIds.length > 0,
      embeddingModel: embeddingIdentity,
      durationMs,
    },
  });

  log.info({ chunkCount, supersededVersionIds, durationMs }, "version published");

  return {
    versionId,
    published: true,
    chunkCount,
    reusedEmbeddings,
    pageCount: extracted.pageCount,
    supersededVersionIds,
    warnings: extracted.warnings,
    durationMs,
  };
}
