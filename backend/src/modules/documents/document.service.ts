import type {
  DeletionSummaryDto,
  DocumentDetailDto,
  DocumentDto,
  DocumentVersionDto,
  UploadResultDto,
} from "../../contract/index.js";
import { forgetUser } from "../../ai/embeddings/index.js";
import { AppError, conflict, isUniqueViolation, notFound } from "../../errors.js";
import { logger } from "../../logger.js";
import { documentSlug, titleFromFilename } from "../../util/text.js";
import { writeAudit } from "../auth/auth.repo.js";
import * as repo from "./document.repo.js";
import {
  buildStorageKey,
  deleteObject,
  deleteUserObjects,
  getObject,
  putObject,
  sha256,
} from "./storage.js";
import { detectFile } from "./upload-validation.js";

/* ── mapping ───────────────────────────────────────────────────────────────── */

export function toVersionDto(row: repo.VersionRow): DocumentVersionDto {
  return {
    id: row.id,
    versionNo: row.version_no,
    filename: row.filename,
    mimeType: row.mime_type,
    byteSize: row.byte_size,
    status: row.status,
    isActive: row.is_active,
    pageCount: row.page_count,
    chunkCount: row.chunk_count,
    error: row.error,
    createdAt: row.created_at.toISOString(),
    readyAt: row.ready_at?.toISOString() ?? null,
    supersededAt: row.superseded_at?.toISOString() ?? null,
  };
}

function toDocumentDto(row: repo.DocumentListRow): DocumentDto {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    activeVersion: row.latest ? toVersionDto(reviveVersion(row.latest)) : null,
    incomingVersion: row.incoming ? toVersionDto(reviveVersion(row.incoming)) : null,
    versionCount: row.version_count,
  };
}

/**
 * The newest version that is not answering yet. Mirrors the `incoming`
 * subquery in `listDocuments`, for the paths that already hold every row.
 */
function incomingVersionOf(
  versions: repo.VersionRow[],
  active: repo.VersionRow | null,
): DocumentVersionDto | null {
  const floor = active?.version_no ?? 0;
  const incoming = versions
    .filter(
      (v) =>
        v.version_no > floor &&
        (v.status === "pending" || v.status === "processing" || v.status === "failed"),
    )
    .sort((a, b) => b.version_no - a.version_no)[0];
  return incoming ? toVersionDto(incoming) : null;
}

/** `to_jsonb` gives us ISO strings; turn the timestamps back into Dates. */
function reviveVersion(raw: repo.VersionRow): repo.VersionRow {
  return {
    ...raw,
    created_at: new Date(raw.created_at),
    ready_at: raw.ready_at ? new Date(raw.ready_at) : null,
    superseded_at: raw.superseded_at ? new Date(raw.superseded_at) : null,
  };
}

/* ── upload ────────────────────────────────────────────────────────────────── */


/**
 * Accept an upload and queue it for ingestion.
 *
 * The request returns as soon as the bytes are durable and the job is queued.
 * Ingesting a 400-page PDF inline would hold the connection for a minute and
 * lose the work if the client disconnects; instead the client polls the
 * version's status, which the UI shows per document.
 */
export async function uploadDocument(input: {
  userId: string;
  filename: string;
  bytes: Buffer;
  documentId?: string | undefined;
  title?: string | undefined;
  ip?: string | null;
}): Promise<UploadResultDto> {
  const detected = await detectFile(input.filename, input.bytes);

  const title = (input.title?.trim() || titleFromFilename(input.filename)).slice(0, 300);
  const slug = documentSlug(title);
  const checksum = sha256(input.bytes);

  let created: Awaited<ReturnType<typeof repo.createUploadVersion>>;
  try {
    created = await repo.createUploadVersion({
      userId: input.userId,
      documentId: input.documentId ?? null,
      title,
      slug,
      filename: input.filename.slice(0, 400),
      mimeType: detected.mimeType,
      byteSize: input.bytes.byteLength,
      checksum,
      storageKeyFor: (versionId) => buildStorageKey(input.userId, versionId, detected.extension),
    });
  } catch (error) {
    if (error instanceof repo.DocumentNotFound) throw notFound("Document");
    throw error;
  }

  // Bytes first, job second: a job queued before the file is durable could be
  // claimed by a worker that then fails, permanently, to read it.
  try {
    await putObject(created.version.storage_key, input.bytes);
    await repo.enqueueIngest({
      versionId: created.version.id,
      userId: input.userId,
      restore: false,
    });
  } catch (error) {
    // The row exists but cannot be processed. Mark it failed rather than
    // leaving a version that sits at "pending" with nothing to move it on.
    await repo
      .markVersionFailed(created.version.id, "The file could not be stored. Upload it again.")
      .catch((e: unknown) => logger.error({ err: e }, "could not mark version failed"));
    throw new AppError("internal_error", "That file could not be stored. Try again.", {
      cause: error,
    });
  }

  await writeAudit({
    userId: input.userId,
    action: "document.uploaded",
    subjectType: "document_version",
    subjectId: created.version.id,
    metadata: {
      documentId: created.document.id,
      versionNo: created.version.version_no,
      byteSize: input.bytes.byteLength,
      mimeType: detected.mimeType,
      newDocument: created.isNewDocument,
    },
    ip: input.ip ?? null,
  });

  logger.info(
    {
      userId: input.userId,
      documentId: created.document.id,
      versionId: created.version.id,
      versionNo: created.version.version_no,
      bytes: input.bytes.byteLength,
    },
    "upload queued for ingestion",
  );

  const detail = await repo.getDocumentWithVersions(input.userId, created.document.id);
  const versionCount = detail?.versions.length ?? 1;
  const active = detail?.versions.find((v) => v.is_active) ?? null;

  return {
    document: {
      id: created.document.id,
      title: created.document.title,
      createdAt: created.document.created_at.toISOString(),
      updatedAt: created.document.updated_at.toISOString(),
      activeVersion: active ? toVersionDto(active) : null,
      // The upload just accepted is queued, not answering, so it is the
      // incoming one until ingestion publishes it.
      incomingVersion: created.version.is_active ? null : toVersionDto(created.version),
      versionCount,
    },
    version: toVersionDto(created.version),
    supersedesExisting: created.version.version_no > 1,
  };
}

/* ── reads ─────────────────────────────────────────────────────────────────── */

export interface DocumentPage {
  items: DocumentDto[];
  nextCursor: string | null;
}

export async function listDocuments(input: {
  userId: string;
  limit: number;
  cursor?: string | undefined;
  q?: string | undefined;
}): Promise<DocumentPage> {
  const cursor = decodeCursor(input.cursor);
  // Fetch one extra row to learn whether another page exists.
  const rows = await repo.listDocuments({
    userId: input.userId,
    limit: input.limit + 1,
    cursor,
    q: input.q,
  });

  const hasMore = rows.length > input.limit;
  const page = hasMore ? rows.slice(0, input.limit) : rows;
  const last = page[page.length - 1];

  return {
    items: page.map(toDocumentDto),
    nextCursor: hasMore && last ? encodeCursor(last.updated_at, last.id) : null,
  };
}

export async function getDocument(
  userId: string,
  documentId: string,
): Promise<DocumentDetailDto> {
  const found = await repo.getDocumentWithVersions(userId, documentId);
  if (!found) throw notFound("Document");

  const active = found.versions.find((v) => v.is_active) ?? null;
  return {
    id: found.document.id,
    title: found.document.title,
    createdAt: found.document.created_at.toISOString(),
    updatedAt: found.document.updated_at.toISOString(),
    activeVersion: active ? toVersionDto(active) : null,
    incomingVersion: incomingVersionOf(found.versions, active),
    versionCount: found.versions.length,
    versions: found.versions.map(toVersionDto),
  };
}

export async function renameDocument(
  userId: string,
  documentId: string,
  title: string,
): Promise<DocumentDetailDto> {
  let renamed: Awaited<ReturnType<typeof repo.renameDocument>>;
  try {
    renamed = await repo.renameDocument(userId, documentId, title, documentSlug(title));
  } catch (error) {
    // The title is the key that decides "same document, new version", so two
    // documents cannot share one. Say which rule was hit instead of a 500.
    if (isUniqueViolation(error, "documents_user_slug_key")) {
      throw conflict(
        "You already have a document with that title. Choose a different one, or upload " +
          "this file as a new version of that document instead.",
      );
    }
    throw error;
  }
  if (!renamed) throw notFound("Document");
  return getDocument(userId, documentId);
}

export async function downloadOriginal(
  userId: string,
  versionId: string,
): Promise<{ bytes: Buffer; filename: string; mimeType: string }> {
  const version = await repo.getVersion(userId, versionId);
  if (!version) throw notFound("File");
  try {
    const bytes = await getObject(version.storage_key);
    return { bytes, filename: version.filename, mimeType: version.mime_type };
  } catch (error) {
    throw new AppError("not_found", "The stored file is no longer available.", { cause: error });
  }
}

/* ── reprocess ─────────────────────────────────────────────────────────────── */

/**
 * Re-run ingestion for a stored version.
 *
 * Two jobs: retrying a failure after a fix, and rolling back. Reprocessing an
 * older version re-publishes it, which demotes whatever is active now; that is
 * why superseded versions keep their original file, and why the job is queued
 * with `restore` set. Reprocessing the active version leaves it answering
 * questions until the new chunks replace the old ones in one transaction.
 */
export async function reprocessVersion(
  userId: string,
  versionId: string,
): Promise<DocumentVersionDto> {
  const version = await repo.getVersion(userId, versionId);
  if (!version) throw notFound("Version");

  // Status before job. The other order lets a fast worker finish (or fail)
  // the job before this line runs, and "processing" would then overwrite its
  // final status. When a job is already queued or running, the version is
  // being processed anyway, so marking it first is harmless.
  await repo.markVersionProcessing(versionId);

  // The upsert refuses when a job for this version is already queued or
  // running, so two concurrent clicks cannot both start one.
  const queued = await repo.enqueueIngest({ versionId, userId, restore: true });
  if (!queued) throw conflict("That version is already being processed.");
  await writeAudit({
    userId,
    action: "document.reprocess_requested",
    subjectType: "document_version",
    subjectId: versionId,
    metadata: { documentId: version.document_id, versionNo: version.version_no },
  });

  const updated = await repo.getVersion(userId, versionId);
  return toVersionDto(updated ?? version);
}

/* ── deletion ──────────────────────────────────────────────────────────────── */


/**
 * Delete a document for good: rows, embeddings, bytes, and every past chat
 * answer that quoted it.
 *
 * Order matters. The database row goes first, in a transaction, so the moment
 * the request succeeds the content is unreachable by any query. Unlinking the
 * file comes second; if that fails we log it loudly, because the user has been
 * told it is gone and an orphaned blob is now a real problem rather than a
 * cosmetic one.
 */
export async function deleteDocument(
  userId: string,
  documentId: string,
  ip?: string | null,
): Promise<DeletionSummaryDto> {
  const receipt = await repo.deleteDocument(userId, documentId);
  if (!receipt) throw notFound("Document");

  // The corpus fingerprint has already made every cached ranking and answer
  // for this user unreachable, so this is not what keeps deleted text out of
  // an answer. It is what makes "deleted means gone" literal rather than
  // merely unaddressable.
  await forgetUser(userId);

  const filesDeleted = await unlinkAll(receipt.storageKeys, userId);

  await writeAudit({
    userId,
    action: "document.deleted",
    subjectType: "document",
    subjectId: documentId,
    metadata: {
      versionsDeleted: receipt.versionIds.length,
      chunksDeleted: receipt.chunksDeleted,
      answersRedacted: receipt.answersRedacted,
      filesDeleted,
    },
    ip: ip ?? null,
  });

  logger.info(
    { userId, documentId, chunksDeleted: receipt.chunksDeleted, filesDeleted },
    "document deleted",
  );

  return {
    documentsDeleted: 1,
    versionsDeleted: receipt.versionIds.length,
    chunksDeleted: receipt.chunksDeleted,
    filesDeleted,
    answersRedacted: receipt.answersRedacted,
    conversationsDeleted: 0,
  };
}

export async function deleteVersion(
  userId: string,
  versionId: string,
  ip?: string | null,
): Promise<DeletionSummaryDto> {
  const result = await repo.deleteVersion(userId, versionId);
  if (!result) throw notFound("Version");
  await forgetUser(userId);
  if (result.wasActive) {
    throw new AppError(
      "conflict",
      "That is the version currently answering questions. Delete the whole document, " +
        "or upload a replacement first.",
    );
  }

  const filesDeleted = await unlinkAll(result.receipt.storageKeys, userId);
  await writeAudit({
    userId,
    action: "document.version_deleted",
    subjectType: "document_version",
    subjectId: versionId,
    metadata: {
      chunksDeleted: result.receipt.chunksDeleted,
      answersRedacted: result.receipt.answersRedacted,
      filesDeleted,
    },
    ip: ip ?? null,
  });

  return {
    documentsDeleted: 0,
    versionsDeleted: 1,
    chunksDeleted: result.receipt.chunksDeleted,
    filesDeleted,
    answersRedacted: result.receipt.answersRedacted,
    conversationsDeleted: 0,
  };
}

/**
 * "Delete my data": every document, every file and every conversation. The
 * account itself remains, so the user can keep using the product.
 */
export async function deleteEverything(userId: string): Promise<DeletionSummaryDto> {
  const receipt = await repo.deleteAllUserContent(userId);
  await forgetUser(userId);
  // One recursive unlink of the user's directory, so nothing is left behind
  // even if a storage key was missing from the table.
  await deleteUserObjects(userId).catch((error: unknown) =>
    logger.error({ err: error, userId }, "could not remove the user's file directory"),
  );

  await writeAudit({
    userId,
    action: "user.data_deleted",
    subjectType: "user",
    subjectId: userId,
    metadata: {
      documentsDeleted: receipt.documentIds.length,
      versionsDeleted: receipt.versionIds.length,
      chunksDeleted: receipt.chunksDeleted,
      conversationsDeleted: receipt.conversationsDeleted,
    },
  });

  return {
    documentsDeleted: receipt.documentIds.length,
    versionsDeleted: receipt.versionIds.length,
    chunksDeleted: receipt.chunksDeleted,
    filesDeleted: receipt.storageKeys.length,
    answersRedacted: receipt.answersRedacted,
    conversationsDeleted: receipt.conversationsDeleted,
  };
}

async function unlinkAll(keys: readonly string[], userId: string): Promise<number> {
  let deleted = 0;
  for (const key of keys) {
    try {
      await deleteObject(key);
      deleted += 1;
    } catch (error) {
      // The row is already gone, so the content is unreachable; this is an
      // orphaned blob to clean up, not a failed deletion from the user's view.
      logger.error({ err: error, userId, storageKey: key }, "orphaned file: unlink failed");
    }
  }
  return deleted;
}

/* ── cursor ────────────────────────────────────────────────────────────────── */

function encodeCursor(updatedAt: Date, id: string): string {
  return Buffer.from(`${updatedAt.toISOString()}|${id}`, "utf8").toString("base64url");
}

function decodeCursor(cursor?: string): { updatedAt: Date; id: string } | undefined {
  if (!cursor) return undefined;
  try {
    const [iso, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
    if (!iso || !id) return undefined;
    const updatedAt = new Date(iso);
    if (Number.isNaN(updatedAt.getTime())) return undefined;
    if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
    return { updatedAt, id };
  } catch {
    // A malformed cursor restarts from the first page rather than 400ing: it
    // is almost always a stale bookmark, not an attack.
    return undefined;
  }
}
