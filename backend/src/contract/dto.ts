import type { NO_ANSWER_REASONS, VERSION_STATUSES } from "./constants.js";

export type VersionStatus = (typeof VERSION_STATUSES)[number];
export type NoAnswerReason = (typeof NO_ANSWER_REASONS)[number];

export interface UserDto {
  id: string;
  email: string;
  displayName: string | null;
  createdAt: string;
}

export interface DocumentVersionDto {
  id: string;
  versionNo: number;
  filename: string;
  mimeType: string;
  byteSize: number;
  status: VersionStatus;
  isActive: boolean;
  pageCount: number | null;
  chunkCount: number | null;
  /** Operator-safe message. Never contains document text. */
  error: string | null;
  createdAt: string;
  readyAt: string | null;
  supersededAt: string | null;
}

export interface DocumentDto {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  activeVersion: DocumentVersionDto | null;
  /**
   * A newer version that is not answering yet: still being read, or failed.
   * Null the rest of the time.
   *
   * Without it a replacement is invisible in the list: the active version is
   * still the old, ready one, so the row would claim everything is finished
   * while a new upload is mid-flight, and nothing would tell the client to
   * keep looking.
   */
  incomingVersion: DocumentVersionDto | null;
  versionCount: number;
}

export interface DocumentDetailDto extends DocumentDto {
  versions: DocumentVersionDto[];
}

/** Response to an upload. */
export interface UploadResultDto {
  document: DocumentDto;
  version: DocumentVersionDto;
  /** True when this upload became a new version of an existing document. */
  supersedesExisting: boolean;
}

/** What a deletion removed. Counts only: a receipt, never the content. */
export interface DeletionSummaryDto {
  documentsDeleted: number;
  versionsDeleted: number;
  chunksDeleted: number;
  filesDeleted: number;
  /** Past chat answers that quoted the deleted text, now replaced by a notice. */
  answersRedacted: number;
  conversationsDeleted: number;
}

/** A passage the answer is allowed to cite. */
export interface SourceDto {
  /** Stable label used in the answer text, e.g. "S1". */
  ref: string;
  chunkId: string;
  documentId: string;
  documentTitle: string;
  versionNo: number;
  pageFrom: number | null;
  pageTo: number | null;
  headingPath: string | null;
  /** Verbatim passage, so the user can check the answer without opening the file. */
  excerpt: string;
  score: number;
}

/**
 * A document that holds at least one passage good enough to answer from.
 *
 * Separate from `SourceDto` because it answers a different question. Sources
 * are the handful of passages the model was allowed to quote; matches are
 * every document the search found something in, including the ones whose
 * passages lost the per-document cap or the diversity selection.
 *
 * Without this, "which of my files covers X?" is unanswerable: the model sees
 * at most eight passages from at most a few documents, so a library of twenty
 * files looks like three however many of them are relevant.
 */
export interface DocumentMatchDto {
  documentId: string;
  documentTitle: string;
  versionNo: number;
  /** Passages found in it that cleared the confidence gate. */
  passages: number;
  /**
   * Best cosine similarity among them. Null when every passage in this
   * document was admitted on term coverage rather than similarity, where a
   * similarity number would misstate why it is here.
   */
  bestScore: number | null;
}

export interface CitationDto {
  ref: string;
  chunkId: string;
  documentId: string;
  documentTitle: string;
  versionNo: number;
  pageFrom: number | null;
  pageTo: number | null;
}

export interface MessageDto {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations: CitationDto[];
  sources: SourceDto[];
  /** Every document the search found an answerable passage in. */
  matches: DocumentMatchDto[];
  noAnswerReason: NoAnswerReason | null;
  createdAt: string;
}

export interface ConversationDto {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface ConversationDetailDto extends ConversationDto {
  messages: MessageDto[];
}

/* ── SSE payloads (POST /api/chat/ask) ─────────────────────────────────────── */

/** Sent once, before the first token, so the UI can render sources immediately. */
export interface AskMetaEvent {
  conversationId: string;
  userMessageId: string;
  assistantMessageId: string;
  sources: SourceDto[];
  matches: DocumentMatchDto[];
  rewrittenQuestion: string | null;
}

export interface AskDeltaEvent {
  text: string;
}

export interface AskDoneEvent {
  assistantMessageId: string;
  citations: CitationDto[];
  noAnswerReason: NoAnswerReason | null;
  usage: { inputTokens: number | null; outputTokens: number | null };
  latencyMs: number;
}

export interface AskErrorEvent {
  code: string;
  message: string;
}

export interface HealthDto {
  status: "ok" | "degraded";
  version: string;
  checks: {
    database: { ok: boolean; latencyMs: number | null; detail?: string };
    generation: { ok: boolean; provider: string; model: string; detail?: string };
    embeddings: { ok: boolean; provider: string; model: string; dim: number; detail?: string };
    /** Absent when no REDIS_URL is set: the cache is optional, not broken. */
    cache?: { ok: boolean; backend: string; detail?: string };
  };
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown; requestId?: string };
}
