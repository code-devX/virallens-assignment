"use client";

import type { ConversationDto, DocumentDto } from "./contract";
import { isConversationDto, isDocumentDto, isHealthDto, pageOf } from "./contract";
import type { ReactNode } from "react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "./api";

/**
 * State shared by everything inside the signed-in shell.
 *
 * It lives in the route group's layout, so moving between Ask and Library
 * keeps the document list, the conversation list and the search scope instead
 * of refetching them on every navigation.
 *
 * Polling is centralised here, deliberately. Documents being read change
 * status on the server; one timer for the whole list, running only while some
 * document is still in progress, replaces a timer per row that each refetched
 * the whole list (N rows processing meant N requests per tick).
 */

const POLL_MS = 2500;

export interface ConversationRequest {
  /** The conversation to open, or null for a new one. */
  id: string | null;
  /** Increments per request, so asking for the same id twice still fires. */
  nonce: number;
}

interface Workspace {
  documents: DocumentDto[];
  documentsLoading: boolean;
  documentsError: string | null;
  reloadDocuments: () => Promise<void>;

  /** Documents a question is limited to; empty means all of them. */
  scope: readonly string[];
  toggleScope: (documentId: string) => void;
  clearScope: () => void;

  /** Null until the health check answers. */
  generationAvailable: boolean | null;

  conversations: ConversationDto[];
  reloadConversations: () => Promise<void>;
  removeConversation: (id: string) => Promise<void>;
  activeConversationId: string | null;
  setActiveConversationId: (id: string | null) => void;
  conversationRequest: ConversationRequest;
  requestConversation: (id: string | null) => void;
}

const WorkspaceContext = createContext<Workspace | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [documents, setDocuments] = useState<DocumentDto[]>([]);
  const [documentsLoading, setDocumentsLoading] = useState(true);
  const [documentsError, setDocumentsError] = useState<string | null>(null);
  const [scope, setScope] = useState<string[]>([]);
  const [generationAvailable, setGenerationAvailable] = useState<boolean | null>(null);
  const [conversations, setConversations] = useState<ConversationDto[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [conversationRequest, setConversationRequest] = useState<ConversationRequest>({
    id: null,
    nonce: 0,
  });

  // Coalesce overlapping reloads: a poll tick and an upload finishing at the
  // same moment share one request instead of racing two.
  const inflight = useRef<Promise<void> | null>(null);

  const reloadDocuments = useCallback(() => {
    if (inflight.current) return inflight.current;
    const run = (async () => {
      try {
        const page = await api.get("/api/documents?limit=100", pageOf(isDocumentDto));
        setDocuments(page.items);
        setDocumentsError(null);
        // A deleted or no-longer-ready document cannot stay in the scope.
        const ready = new Set(
          page.items.filter((d) => d.activeVersion?.status === "ready").map((d) => d.id),
        );
        setScope((current) => {
          const kept = current.filter((id) => ready.has(id));
          return kept.length === current.length ? current : kept;
        });
      } catch (error) {
        setDocumentsError(
          error instanceof ApiError ? error.message : "Your documents could not be loaded.",
        );
      } finally {
        setDocumentsLoading(false);
        inflight.current = null;
      }
    })();
    inflight.current = run;
    return run;
  }, []);

  const reloadConversations = useCallback(async () => {
    try {
      const page = await api.get("/api/chat/conversations", pageOf(isConversationDto));
      setConversations(page.items);
    } catch {
      // The list is a convenience; the transcript itself reports its errors.
    }
  }, []);

  const removeConversation = useCallback(
    async (id: string) => {
      await api.command(`/api/chat/conversations/${id}`, "DELETE");
      setConversations((current) => current.filter((c) => c.id !== id));
      if (activeConversationId === id) {
        setActiveConversationId(null);
        setConversationRequest((r) => ({ id: null, nonce: r.nonce + 1 }));
      }
    },
    [activeConversationId],
  );

  useEffect(() => {
    void reloadDocuments();
    void reloadConversations();
    void api
      .get("/api/health", isHealthDto)
      .then((health) => setGenerationAvailable(health.checks.generation.ok))
      .catch(() => setGenerationAvailable(null));
  }, [reloadDocuments, reloadConversations]);

  // A replacement is read while the previous version keeps answering, so the
  // incoming version is what says work is still in flight; the active one
  // already reads as ready.
  const processing = documents.some((d) => {
    const status = d.incomingVersion?.status ?? d.activeVersion?.status ?? "pending";
    return status === "pending" || status === "processing";
  });

  useEffect(() => {
    if (!processing) return;
    const timer = setInterval(() => void reloadDocuments(), POLL_MS);
    return () => clearInterval(timer);
  }, [processing, reloadDocuments]);

  const toggleScope = useCallback((documentId: string) => {
    setScope((current) =>
      current.includes(documentId)
        ? current.filter((id) => id !== documentId)
        : [...current, documentId],
    );
  }, []);

  const clearScope = useCallback(() => setScope([]), []);

  // The active id is set here too, so a view that mounts *after* the request
  // (the sidebar navigates from Library to Ask) still opens the right one.
  const requestConversation = useCallback((id: string | null) => {
    setActiveConversationId(id);
    setConversationRequest((r) => ({ id, nonce: r.nonce + 1 }));
  }, []);

  const value = useMemo<Workspace>(
    () => ({
      documents,
      documentsLoading,
      documentsError,
      reloadDocuments,
      scope,
      toggleScope,
      clearScope,
      generationAvailable,
      conversations,
      reloadConversations,
      removeConversation,
      activeConversationId,
      setActiveConversationId,
      conversationRequest,
      requestConversation,
    }),
    [
      documents,
      documentsLoading,
      documentsError,
      reloadDocuments,
      scope,
      toggleScope,
      clearScope,
      generationAvailable,
      conversations,
      reloadConversations,
      removeConversation,
      activeConversationId,
      conversationRequest,
      requestConversation,
    ],
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): Workspace {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) throw new Error("useWorkspace must be used inside WorkspaceProvider");
  return workspace;
}
