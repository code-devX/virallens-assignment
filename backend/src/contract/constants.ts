/** Server-enforced limits, duplicated into the UI so it can validate early. */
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

/** Terminal + transient states of one uploaded file. */
export const VERSION_STATUSES = [
  "pending",
  "processing",
  "ready",
  "failed",
  "superseded",
] as const;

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

export const SSE_EVENTS = {
  meta: "meta",
  delta: "delta",
  done: "done",
  error: "error",
} as const;
