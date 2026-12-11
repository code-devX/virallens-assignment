/**
 * The backend's HTTP contract, as this client understands it.
 *
 * The frontend and backend are separate projects that share no code — they are
 * deployed separately, built separately, and could be rewritten in different
 * languages without the other noticing. What they share is an HTTP interface,
 * and this file is this client's statement of it.
 *
 * That is a deliberate trade with a real cost: a field renamed on the server
 * will not break this build, it will break at runtime. Two things contain that
 * cost. Every response is parsed through the narrowing helpers at the bottom
 * rather than cast, so a shape that does not match is caught at the boundary
 * with a clear error instead of surfacing as `undefined` three components
 * later. And the backend's own copy lives in one file (`src/contract/`) that
 * exists to be diffed against this one.
 *
 * Keep this file ordered the same way as the backend's, so the diff is short.
 */

/* ── Limits ────────────────────────────────────────────────────────────────── */

/**
 * Server-enforced limits, repeated here so a form can reject input without a
 * round-trip. The server validates independently and is the authority; these
 * values exist to make the UI responsive, never to be trusted.
 */
export const LIMITS = {
  email: { max: 254 },
  /** NIST SP 800-63B: length over composition rules. */
  password: { min: 12, max: 200 },
  documentTitle: { max: 300 },
  question: { min: 1, max: 4000 },
  conversationTitle: { max: 200 },
} as const;

export const SUPPORTED_UPLOAD_TYPES = [
  { ext: ".pdf", mime: "application/pdf", label: "PDF" },
  {
    ext: ".docx",
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    label: "Word (.docx)",
  },
  { ext: ".txt", mime: "text/plain", label: "Plain text" },
  { ext: ".md", mime: "text/markdown", label: "Markdown" },
  { ext: ".csv", mime: "text/csv", label: "CSV" },
] as const;

export const SUPPORTED_EXTENSIONS = SUPPORTED_UPLOAD_TYPES.map((t) => t.ext);

/** Terminal and transient states of one uploaded file. */
export const VERSION_STATUSES = [
  "pending",
  "processing",
  "ready",
  "failed",
  "superseded",
] as const;

export type VersionStatus = (typeof VERSION_STATUSES)[number];

/** Why an answer carries no citations. Drives the UI's empty states. */
export const NO_ANSWER_REASONS = [
  "no_documents",
  "no_relevant_passages",
  "model_declined",
  // Retrieval worked but no answer model is configured: the turn carries the
  // passages that were found, so the transcript stays useful and checkable.
  "generation_unavailable",
  // A document this answer quoted was deleted, so the answer and its passages
  // were removed from the transcript. Deleted means gone, history included.
  "source_deleted",
] as const;

export type NoAnswerReason = (typeof NO_ANSWER_REASONS)[number];

export const SSE_EVENTS = {
  meta: "meta",
  delta: "delta",
  done: "done",
  error: "error",
} as const;

/* ── Resources ─────────────────────────────────────────────────────────────── */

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
  /** Null for formats without pages (.docx, .md, .txt) — no page is cited. */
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
  /** The only version answering questions. Null until the first one is ready. */
  activeVersion: DocumentVersionDto | null;
  /**
   * A newer version that is not answering yet: still being read, or failed.
   * Null the rest of the time. It is what tells the list that a replacement
   * is in flight, since the active version still looks finished.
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
  /** Verbatim passage, so a claim can be checked without opening the file. */
  excerpt: string;
  /** Cosine similarity in [0,1]. Not an internal ranking score. */
  score: number;
}

/**
 * A document holding at least one passage good enough to answer from.
 *
 * Different from `SourceDto`, and the difference is the point: sources are
 * the handful of passages the answer may quote, matches are every document
 * the search found something in. The evidence set is capped at a few passages
 * from a few documents, so without this a twenty-file library would look
 * like three.
 */
export interface DocumentMatchDto {
  documentId: string;
  documentTitle: string;
  versionNo: number;
  /** Passages found in it that were good enough to answer from. */
  passages: number;
  /** Best cosine similarity among them; null when none was measured. */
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

/** Sent once, before the first token, so sources render ahead of the prose. */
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
  };
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown; requestId?: string };
}

/* ── Boundary checks ───────────────────────────────────────────────────────── */

/**
 * Narrowing helpers, used instead of a cast wherever a response crosses into
 * typed code.
 *
 * They check the fields this client actually branches on — not every field,
 * which would be a schema validator and is the server's job. The purpose is to
 * fail at the boundary with a message naming the response that was wrong,
 * rather than let a missing field travel into a component and surface as a
 * blank panel or a crash in a `.map`.
 */

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isApiErrorBody(value: unknown): value is ApiErrorBody {
  if (!isObject(value) || !isObject(value.error)) return false;
  return typeof value.error.code === "string" && typeof value.error.message === "string";
}

/** A guard for any `{ items: T[] }` page, from the guard for one item. */
export function pageOf<T>(item: (value: unknown) => value is T) {
  return (value: unknown): value is { items: T[] } =>
    isObject(value) && Array.isArray(value.items) && value.items.every(item);
}

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const isNullableNumber = (value: unknown): value is number | null =>
  value === null || typeof value === "number";

export function isUserDto(value: unknown): value is UserDto {
  return isObject(value) && typeof value.id === "string" && typeof value.email === "string";
}

/** `{ user }`, as returned by sign-in, sign-up and the session check. */
export function isUserEnvelope(value: unknown): value is { user: UserDto } {
  return isObject(value) && isUserDto(value.user);
}

export function isDocumentVersionDto(value: unknown): value is DocumentVersionDto {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.versionNo === "number" &&
    typeof value.filename === "string" &&
    isVersionStatus(value.status) &&
    typeof value.isActive === "boolean" &&
    isNullableNumber(value.pageCount) &&
    isNullableNumber(value.chunkCount) &&
    isNullableString(value.error) &&
    typeof value.createdAt === "string"
  );
}

export function isDocumentDto(value: unknown): value is DocumentDto {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    typeof value.versionCount === "number" &&
    (value.activeVersion === null || isDocumentVersionDto(value.activeVersion)) &&
    (value.incomingVersion === null || isDocumentVersionDto(value.incomingVersion))
  );
}

export function isDocumentDetailDto(value: unknown): value is DocumentDetailDto {
  return (
    isObject(value) &&
    Array.isArray(value.versions) &&
    value.versions.every(isDocumentVersionDto) &&
    isDocumentDto(value)
  );
}

export function isUploadResultDto(value: unknown): value is UploadResultDto {
  return (
    isObject(value) &&
    isDocumentDto(value.document) &&
    isDocumentVersionDto(value.version) &&
    typeof value.supersedesExisting === "boolean"
  );
}

export function isDeletionSummaryDto(value: unknown): value is DeletionSummaryDto {
  return (
    isObject(value) &&
    typeof value.documentsDeleted === "number" &&
    typeof value.versionsDeleted === "number" &&
    typeof value.chunksDeleted === "number" &&
    typeof value.filesDeleted === "number" &&
    typeof value.answersRedacted === "number" &&
    typeof value.conversationsDeleted === "number"
  );
}

export function isVersionStatus(value: unknown): value is VersionStatus {
  return typeof value === "string" && (VERSION_STATUSES as readonly string[]).includes(value);
}

export function isNoAnswerReason(value: unknown): value is NoAnswerReason {
  return typeof value === "string" && (NO_ANSWER_REASONS as readonly string[]).includes(value);
}

/** The fields the evidence panel and the citation chips cannot work without. */
export function isSourceDto(value: unknown): value is SourceDto {
  return (
    isObject(value) &&
    typeof value.ref === "string" &&
    typeof value.chunkId === "string" &&
    typeof value.documentId === "string" &&
    typeof value.documentTitle === "string" &&
    typeof value.excerpt === "string" &&
    typeof value.versionNo === "number"
  );
}

export function isDocumentMatchDto(value: unknown): value is DocumentMatchDto {
  return (
    isObject(value) &&
    typeof value.documentId === "string" &&
    typeof value.documentTitle === "string" &&
    typeof value.versionNo === "number" &&
    typeof value.passages === "number" &&
    (value.bestScore === null || typeof value.bestScore === "number")
  );
}

export function isCitationDto(value: unknown): value is CitationDto {
  return (
    isObject(value) &&
    typeof value.ref === "string" &&
    typeof value.chunkId === "string" &&
    typeof value.documentTitle === "string" &&
    typeof value.versionNo === "number"
  );
}

export function isMessageDto(value: unknown): value is MessageDto {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    (value.role === "user" || value.role === "assistant") &&
    typeof value.content === "string" &&
    Array.isArray(value.citations) &&
    value.citations.every(isCitationDto) &&
    Array.isArray(value.sources) &&
    value.sources.every(isSourceDto) &&
    Array.isArray(value.matches) &&
    value.matches.every(isDocumentMatchDto) &&
    (value.noAnswerReason === null || isNoAnswerReason(value.noAnswerReason)) &&
    typeof value.createdAt === "string"
  );
}

export function isConversationDto(value: unknown): value is ConversationDto {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    typeof value.updatedAt === "string"
  );
}

export function isConversationDetailDto(value: unknown): value is ConversationDetailDto {
  return (
    isObject(value) &&
    Array.isArray(value.messages) &&
    value.messages.every(isMessageDto) &&
    isConversationDto(value)
  );
}

export function isHealthDto(value: unknown): value is HealthDto {
  return (
    isObject(value) &&
    typeof value.status === "string" &&
    isObject(value.checks) &&
    isObject(value.checks.generation) &&
    typeof value.checks.generation.ok === "boolean"
  );
}

export function isAskMetaEvent(value: unknown): value is AskMetaEvent {
  return (
    isObject(value) &&
    typeof value.conversationId === "string" &&
    typeof value.assistantMessageId === "string" &&
    Array.isArray(value.sources) &&
    value.sources.every(isSourceDto) &&
    Array.isArray(value.matches) &&
    value.matches.every(isDocumentMatchDto)
  );
}

export function isAskDeltaEvent(value: unknown): value is AskDeltaEvent {
  return isObject(value) && typeof value.text === "string";
}

export function isAskDoneEvent(value: unknown): value is AskDoneEvent {
  return (
    isObject(value) &&
    typeof value.assistantMessageId === "string" &&
    Array.isArray(value.citations) &&
    (value.noAnswerReason === null || isNoAnswerReason(value.noAnswerReason))
  );
}

export function isAskErrorEvent(value: unknown): value is AskErrorEvent {
  return isObject(value) && typeof value.code === "string" && typeof value.message === "string";
}
