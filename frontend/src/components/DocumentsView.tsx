"use client";

import type { DocumentDetailDto, DocumentDto, VersionStatus } from "@/lib/contract";
import {
  isDeletionSummaryDto,
  isDocumentDetailDto,
  isDocumentVersionDto,
  isUploadResultDto,
  SUPPORTED_EXTENSIONS,
  SUPPORTED_UPLOAD_TYPES,
} from "@/lib/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, API_BASE_URL, ApiError } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";
import {
  Button,
  cx,
  EmptyState,
  formatBytes,
  formatWhen,
  Icon,
  IconButton,
  Notice,
  Spinner,
  Status,
} from "./ui";

/**
 * The library: upload, watch reading progress, inspect versions, delete.
 *
 * Deliberate choices:
 *  - Reading progress is visible per document, because a 400-page PDF takes
 *    time and a silent wait is where people assume an upload failed. Status
 *    refreshes come from the workspace's single poller, which runs only while
 *    something is still being read, never from a timer per row.
 *  - Re-uploading a file with the same name is presented as what it is: a new
 *    version that replaces the old one for answering, not a second document
 *    competing with the first.
 *  - Deleting says exactly what goes and asks once, because it is permanent.
 */

type Toast = { tone: "live" | "fault"; text: string; id: number };
type Notify = (tone: Toast["tone"], text: string) => void;

const TYPE_LABELS = SUPPORTED_UPLOAD_TYPES.map((type) => type.label.replace(/\s*\(.*\)$/, "")).join(", ");

export function DocumentsView() {
  const { documents, documentsLoading, documentsError, reloadDocuments } = useWorkspace();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [uploading, setUploading] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);

  const notify = useCallback<Notify>((tone, text) => setToast({ tone, text, id: Date.now() }), []);

  // A toast confirms; it does not need dismissing. Errors stay twice as long.
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), toast.tone === "fault" ? 9000 : 4500);
    return () => clearTimeout(timer);
  }, [toast]);

  /**
   * Upload one file at a time, in order. Parallel uploads would finish in an
   * arbitrary order, and two files with the same name would then race for
   * which becomes the newer version.
   */
  const upload = useCallback(
    async (files: FileList | File[]) => {
      const queue = Array.from(files);
      setUploading((current) => [...current, ...queue.map((f) => f.name)]);
      for (const file of queue) {
        const form = new FormData();
        form.append("file", file);
        try {
          const result = await api.post("/api/documents", isUploadResultDto, form);
          notify(
            "live",
            result.supersedesExisting
              ? `${result.document.title} is now version ${result.version.versionNo}. It replaces the previous one once it's read.`
              : `${result.document.title} added. Reading it now.`,
          );
          await reloadDocuments();
        } catch (error) {
          notify(
            "fault",
            error instanceof ApiError ? `${file.name}: ${error.message}` : `${file.name} couldn't be uploaded.`,
          );
        } finally {
          setUploading((current) => {
            const index = current.indexOf(file.name);
            return index === -1 ? current : [...current.slice(0, index), ...current.slice(index + 1)];
          });
        }
      }
      if (input.current) input.current.value = "";
    },
    [notify, reloadDocuments],
  );

  const browse = () => input.current?.click();
  const empty = documents.length === 0 && uploading.length === 0 && !documentsLoading;

  return (
    <div
      className="relative h-full overflow-y-auto scroll-quiet"
      // The whole page is a drop target. A depth counter, because dragenter
      // and dragleave fire for every child the pointer crosses.
      onDragEnter={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(event) => event.preventDefault()}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        if (event.dataTransfer.files.length > 0) void upload(event.dataTransfer.files);
      }}
    >
      <input
        ref={input}
        type="file"
        multiple
        accept={SUPPORTED_EXTENSIONS.join(",")}
        className="sr-only"
        tabIndex={-1}
        onChange={(event) => {
          if (event.target.files?.length) void upload(event.target.files);
        }}
      />

      <div className="mx-auto flex max-w-[60rem] flex-col gap-8 px-5 py-10 sm:px-8">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-[-0.025em] text-ink">Library</h1>
            <p className="mt-2 max-w-[56ch] text-sm text-ink-2">
              Private to you. Upload a file with the same name to publish a new version; the old
              one stops answering as soon as the new one is ready.
            </p>
          </div>
          <Button variant="primary" size="md" icon="upload" onClick={browse}>
            Upload
          </Button>
        </header>

        {documentsError ? (
          <Notice
            title="Couldn't load your library"
            action={
              <Button variant="ghost" icon="refresh" onClick={() => void reloadDocuments()}>
                Retry
              </Button>
            }
          >
            {documentsError}
          </Notice>
        ) : null}

        {documentsLoading && documents.length === 0 ? (
          <SkeletonList />
        ) : empty ? (
          <button
            type="button"
            onClick={browse}
            className="group rounded-xl border border-dashed border-line-strong bg-surface transition-colors hover:border-ink-3"
          >
            <EmptyState icon="upload" title="Drop files here, or click to browse">
              {TYPE_LABELS}. Each one is read, indexed and ready to answer in moments.
            </EmptyState>
          </button>
        ) : (
          <section aria-label="Documents" className="overflow-hidden rounded-lg border border-line bg-surface">
            <div className="flex h-11 items-center justify-between border-b border-line px-5 text-xs text-ink-3">
              <span className="tabular">
                {documents.length} {documents.length === 1 ? "document" : "documents"}
              </span>
              <span className="hidden sm:inline">Drop files anywhere to upload</span>
            </div>
            <ul>
              {uploading.map((name, index) => (
                <li
                  key={`${name}-${index}`}
                  className="flex animate-fade items-center gap-4 border-b border-line px-5 py-4"
                >
                  <FileTile status="processing" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-ink">{name}</p>
                    <p className="sheen mt-0.5 text-xs">Uploading</p>
                  </div>
                </li>
              ))}
              {documents.map((document) => (
                <DocumentRow
                  key={document.id}
                  document={document}
                  expanded={expanded === document.id}
                  onToggle={() => setExpanded((current) => (current === document.id ? null : document.id))}
                  onChanged={reloadDocuments}
                  notify={notify}
                />
              ))}
            </ul>
          </section>
        )}
      </div>

      {dragging ? (
        <div className="pointer-events-none fixed inset-0 z-50 grid animate-fade place-items-center bg-canvas/80 backdrop-blur-[3px]">
          <div className="flex animate-pop flex-col items-center rounded-xl border border-dashed border-lapis bg-surface px-14 py-10 shadow-pop">
            <span className="grid size-11 place-items-center rounded-lg bg-lapis-soft text-lapis">
              <Icon name="upload" />
            </span>
            <p className="mt-3 text-base font-semibold text-ink">Drop to upload</p>
            <p className="mt-1 text-xs text-ink-3">{TYPE_LABELS}</p>
          </div>
        </div>
      ) : null}

      {toast ? <ToastView key={toast.id} toast={toast} onClose={() => setToast(null)} /> : null}
    </div>
  );
}

/* ── one document ──────────────────────────────────────────────────────────── */

function DocumentRow({
  document,
  expanded,
  onToggle,
  onChanged,
  notify,
}: {
  document: DocumentDto;
  expanded: boolean;
  onToggle: () => void;
  onChanged: () => Promise<void>;
  notify: Notify;
}) {
  const [detail, setDetail] = useState<DocumentDetailDto | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const version = document.activeVersion;
  const status: VersionStatus = version?.status ?? "pending";
  // A replacement being read, if there is one. The active version keeps
  // answering meanwhile, so without this the row would look idle.
  const incoming = document.incomingVersion;
  // Whichever version is asking to be retried: the active one if the first
  // upload failed, otherwise a replacement that could not be read.
  const broken = status === "failed" ? version : incoming?.status === "failed" ? incoming : null;

  // Version history is fetched only when opened, and again whenever the
  // document changes underneath it (a new version, a status change).
  useEffect(() => {
    if (!expanded) return;
    let cancelled = false;
    api
      .get(`/api/documents/${document.id}`, isDocumentDetailDto)
      .then((loaded) => {
        if (!cancelled) setDetail(loaded);
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, document.id, document.updatedAt, status, incoming?.status, incoming?.versionNo]);

  const remove = async () => {
    setBusy(true);
    try {
      const summary = await api.delete(`/api/documents/${document.id}`, isDeletionSummaryDto);
      notify(
        "live",
        `${document.title} deleted with ${summary.versionsDeleted} ${
          summary.versionsDeleted === 1 ? "version" : "versions"
        } and ${summary.chunksDeleted} passages.${redactionNote(summary.answersRedacted)}`,
      );
      await onChanged();
    } catch (error) {
      notify("fault", error instanceof ApiError ? error.message : "That document couldn't be deleted.");
      setBusy(false);
      setConfirming(false);
    }
  };

  const retry = async (versionId: string) => {
    setBusy(true);
    try {
      await api.post(`/api/documents/versions/${versionId}/reprocess`, isDocumentVersionDto);
      await onChanged();
    } catch (error) {
      notify("fault", error instanceof ApiError ? error.message : "Couldn't retry that file.");
    } finally {
      setBusy(false);
    }
  };

  const meta = [
    version ? `Version ${version.versionNo}` : null,
    version ? formatBytes(version.byteSize) : null,
    version?.pageCount ? `${version.pageCount} ${version.pageCount === 1 ? "page" : "pages"}` : null,
    version?.chunkCount ? `${version.chunkCount} passages` : null,
    `Updated ${formatWhen(document.updatedAt).replace("Just now", "just now")}`,
  ].filter((part): part is string => part !== null);

  return (
    <li className="group border-b border-line last:border-b-0">
      <div className="flex items-center gap-4 px-5 py-4">
        <FileTile status={status} />

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-3">
            <h3 className="truncate text-sm font-medium text-ink" title={document.title}>
              {document.title}
            </h3>
            <Status status={status} />
            {incoming ? <Status status={incoming.status} label={incomingLabel(incoming)} /> : null}
          </div>
          <p className="tabular mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-ink-3">
            {meta.map((part) => (
              <span key={part}>{part}</span>
            ))}
          </p>
          {broken ? (
            <div className="mt-2.5 flex flex-wrap items-center gap-3">
              {broken.error ? <p className="text-xs text-fault">{broken.error}</p> : null}
              <Button icon="refresh" busy={busy} onClick={() => void retry(broken.id)}>
                Try again
              </Button>
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <IconButton
            icon="history"
            label={expanded ? "Hide versions" : "Show versions"}
            aria-expanded={expanded}
            onClick={onToggle}
            className={expanded ? "bg-sunken text-ink" : undefined}
          />
          <IconButton
            icon="trash"
            label="Delete document"
            onClick={() => setConfirming(true)}
            className="hover:bg-fault-soft hover:text-fault"
          />
        </div>
      </div>

      {confirming ? (
        <div className="animate-fade px-5 pb-4">
          <div className="flex flex-wrap items-center gap-3 rounded-md border border-fault/20 bg-fault-soft px-4 py-3">
            <p className="min-w-0 flex-1 text-sm text-ink">
              <span className="font-semibold">Delete {document.title}?</span>{" "}
              <span className="text-ink-2">
                Every version, passage and stored file goes, along with answers that quoted it.
              </span>
            </p>
            <div className="flex gap-1.5">
              <Button variant="ghost" onClick={() => setConfirming(false)} disabled={busy}>
                Cancel
              </Button>
              <Button
                variant="primary"
                busy={busy}
                onClick={() => void remove()}
                className="bg-fault hover:bg-[#9a1f15]"
              >
                Delete
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {expanded ? (
        <VersionHistory
          detail={detail}
          onChanged={onChanged}
          notify={notify}
        />
      ) : null}
    </li>
  );
}

/** What a version that is not answering yet is doing, in the user's words. */
function incomingLabel(incoming: { status: VersionStatus; versionNo: number }): string {
  if (incoming.status === "failed") return `Version ${incoming.versionNo} couldn't be read`;
  if (incoming.status === "pending") return `Version ${incoming.versionNo} queued`;
  return `Reading version ${incoming.versionNo}`;
}

function VersionHistory({
  detail,
  onChanged,
  notify,
}: {
  detail: DocumentDetailDto | null;
  onChanged: () => Promise<void>;
  notify: Notify;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!detail) {
    return (
      <p className="flex items-center gap-2 border-t border-line bg-canvas px-5 py-4 text-xs text-ink-3">
        <Spinner />
        Loading versions
      </p>
    );
  }

  const act = async (versionId: string, action: "reprocess" | "delete", done: string) => {
    setBusyId(versionId);
    try {
      if (action === "reprocess") {
        await api.post(`/api/documents/versions/${versionId}/reprocess`, isDocumentVersionDto);
        notify("live", done);
      } else {
        const summary = await api.delete(`/api/documents/versions/${versionId}`, isDeletionSummaryDto);
        notify("live", done + redactionNote(summary.answersRedacted));
      }
      await onChanged();
    } catch (error) {
      notify("fault", error instanceof ApiError ? error.message : "That didn't work. Try again.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="animate-fade border-t border-line bg-canvas px-5 py-3">
      <ol className="flex flex-col">
        {detail.versions.map((version) => (
          <li
            key={version.id}
            className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line/70 py-2.5 last:border-b-0"
          >
            <span className="tabular w-8 text-xs font-semibold text-ink">v{version.versionNo}</span>
            <span className="w-24">
              <Status status={version.status} label={version.isActive ? "Live" : undefined} />
            </span>
            <span className="min-w-0 flex-1 truncate text-xs text-ink-2" title={version.filename}>
              {version.filename}
            </span>
            <span className="tabular text-xs text-ink-3">{formatWhen(version.createdAt)}</span>

            <span className="flex items-center gap-0.5">
              <a
                href={`${API_BASE_URL}/api/documents/versions/${version.id}/file`}
                download
                aria-label={`Download version ${version.versionNo}`}
                title="Download"
                className="inline-grid size-8 place-items-center rounded-sm text-ink-2 transition-colors hover:bg-sunken hover:text-ink"
              >
                <Icon name="download" />
              </a>
              {!version.isActive ? (
                <>
                  <Button
                    variant="ghost"
                    busy={busyId === version.id}
                    onClick={() =>
                      void act(
                        version.id,
                        "reprocess",
                        `Reading version ${version.versionNo} again. It goes live once it's ready.`,
                      )
                    }
                  >
                    Make live
                  </Button>
                  <IconButton
                    icon="trash"
                    label={`Delete version ${version.versionNo}`}
                    disabled={busyId === version.id}
                    onClick={() => void act(version.id, "delete", `Version ${version.versionNo} deleted.`)}
                    className="hover:bg-fault-soft hover:text-fault"
                  />
                </>
              ) : null}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/* ── small pieces ──────────────────────────────────────────────────────────── */

/** The file mark, tinted by state, so a scan down the list reads as status. */
function FileTile({ status }: { status: VersionStatus }) {
  const tone =
    status === "ready"
      ? "bg-sunken text-ink-2"
      : status === "failed"
        ? "bg-fault-soft text-fault"
        : "bg-wait-soft text-wait";
  return (
    <span className={cx("grid size-10 shrink-0 place-items-center rounded-md", tone)}>
      <Icon name="file" />
    </span>
  );
}

function SkeletonList() {
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface" aria-hidden="true">
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex items-center gap-4 border-b border-line px-5 py-4 last:border-b-0">
          <span className="size-10 animate-pulse rounded-md bg-sunken" />
          <div className="flex-1">
            <span className="block h-3.5 w-48 animate-pulse rounded bg-sunken" />
            <span className="mt-2 block h-3 w-72 max-w-full animate-pulse rounded bg-sunken" />
          </div>
        </div>
      ))}
    </div>
  );
}

function ToastView({ toast, onClose }: { toast: Toast; onClose: () => void }) {
  return (
    <div
      role={toast.tone === "fault" ? "alert" : "status"}
      className="fixed right-5 bottom-5 z-50 flex max-w-[26rem] animate-pop items-start gap-3 rounded-md border border-line bg-surface py-3 pr-2 pl-3.5 shadow-pop"
    >
      <span
        className={cx(
          "mt-0.5 grid size-5 shrink-0 place-items-center rounded-full",
          toast.tone === "live" ? "bg-live-soft text-live" : "bg-fault-soft text-fault",
        )}
      >
        <Icon name={toast.tone === "live" ? "check" : "alert"} className="size-3.5" />
      </span>
      <p className="min-w-0 flex-1 text-sm text-ink break-anywhere">{toast.text}</p>
      <IconButton icon="close" label="Dismiss" onClick={onClose} className="-my-1 size-7" />
    </div>
  );
}

/** Tells the user that deletion reached their chat history too, when it did. */
function redactionNote(answersRedacted: number): string {
  if (answersRedacted === 0) return "";
  return answersRedacted === 1
    ? " One answer that quoted it was removed."
    : ` ${answersRedacted} answers that quoted it were removed.`;
}
