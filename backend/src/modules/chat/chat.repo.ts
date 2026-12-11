import type {
  CitationDto,
  DocumentMatchDto,
  NoAnswerReason,
  SourceDto,
} from "../../contract/index.js";
import type { Queryable } from "../../db/pool.js";
import { pool } from "../../db/pool.js";

export interface ConversationRow {
  id: string;
  user_id: string;
  title: string;
  created_at: Date;
  updated_at: Date;
  message_count: number;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  role: "user" | "assistant";
  content: string;
  citations: CitationDto[];
  sources: SourceDto[];
  matches: DocumentMatchDto[];
  no_answer_reason: NoAnswerReason | null;
  created_at: Date;
}

export async function createConversation(
  userId: string,
  title: string,
  db: Queryable = pool,
): Promise<ConversationRow> {
  const { rows } = await db.query<ConversationRow>(
    `INSERT INTO conversations (user_id, title)
     VALUES ($1, $2)
     RETURNING id, user_id, title, created_at, updated_at, 0 AS message_count`,
    [userId, title.slice(0, 200)],
  );
  return rows[0] as ConversationRow;
}

export async function getConversation(
  userId: string,
  conversationId: string,
  db: Queryable = pool,
): Promise<ConversationRow | null> {
  const { rows } = await db.query<ConversationRow>(
    `SELECT c.id, c.user_id, c.title, c.created_at, c.updated_at,
            (SELECT count(*)::int FROM messages m WHERE m.conversation_id = c.id) AS message_count
       FROM conversations c
      WHERE c.id = $1 AND c.user_id = $2`,
    [conversationId, userId],
  );
  return rows[0] ?? null;
}

export async function listConversations(
  userId: string,
  limit: number,
  db: Queryable = pool,
): Promise<ConversationRow[]> {
  const { rows } = await db.query<ConversationRow>(
    `SELECT c.id, c.user_id, c.title, c.created_at, c.updated_at,
            (SELECT count(*)::int FROM messages m WHERE m.conversation_id = c.id) AS message_count
       FROM conversations c
      WHERE c.user_id = $1
      ORDER BY c.updated_at DESC
      LIMIT $2`,
    [userId, limit],
  );
  return rows;
}

export async function renameConversation(
  userId: string,
  conversationId: string,
  title: string,
  db: Queryable = pool,
): Promise<ConversationRow | null> {
  const { rows } = await db.query<ConversationRow>(
    `UPDATE conversations SET title = $3
      WHERE id = $1 AND user_id = $2
      RETURNING id, user_id, title, created_at, updated_at, 0 AS message_count`,
    [conversationId, userId, title.slice(0, 200)],
  );
  return rows[0] ?? null;
}

export async function deleteConversation(
  userId: string,
  conversationId: string,
  db: Queryable = pool,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `DELETE FROM conversations WHERE id = $1 AND user_id = $2`,
    [conversationId, userId],
  );
  return (rowCount ?? 0) > 0;
}

export async function listMessages(
  userId: string,
  conversationId: string,
  db: Queryable = pool,
): Promise<MessageRow[]> {
  const { rows } = await db.query<MessageRow>(
    `SELECT id, conversation_id, role, content, citations, sources, matches,
            no_answer_reason, created_at
       FROM messages
      WHERE conversation_id = $1 AND user_id = $2
      ORDER BY created_at, id`,
    [conversationId, userId],
  );
  return rows;
}

/**
 * The last few turns, newest first, for query rewriting and model history.
 * Capped in SQL rather than in the caller so a 500-message conversation never
 * loads in full just to read its tail.
 */
export async function recentTurns(
  userId: string,
  conversationId: string,
  limit: number,
  db: Queryable = pool,
): Promise<Array<{ role: "user" | "assistant"; content: string }>> {
  const { rows } = await db.query<{ role: "user" | "assistant"; content: string }>(
    `SELECT role, content FROM (
       SELECT role, content, created_at, id
         FROM messages
        WHERE conversation_id = $1 AND user_id = $2 AND content <> ''
        ORDER BY created_at DESC, id DESC
        LIMIT $3
     ) recent
     ORDER BY created_at, id`,
    [conversationId, userId, limit],
  );
  return rows;
}

export async function insertUserMessage(
  input: { conversationId: string; userId: string; content: string },
  db: Queryable = pool,
): Promise<MessageRow> {
  const { rows } = await db.query<MessageRow>(
    `INSERT INTO messages (conversation_id, user_id, role, content)
     VALUES ($1, $2, 'user', $3)
     RETURNING id, conversation_id, role, content, citations, sources, matches,
               no_answer_reason, created_at`,
    [input.conversationId, input.userId, input.content],
  );
  return rows[0] as MessageRow;
}

/**
 * Create the assistant row up front, empty.
 *
 * The id is sent to the client in the SSE `meta` event before the first token,
 * so a client that reconnects or re-renders already knows which message the
 * stream belongs to. The row is filled in when generation finishes.
 */
export async function insertAssistantPlaceholder(
  input: {
    conversationId: string;
    userId: string;
    sources: readonly SourceDto[];
    matches: readonly DocumentMatchDto[];
    rewrittenQuery: string | null;
  },
  db: Queryable = pool,
): Promise<MessageRow> {
  const { rows } = await db.query<MessageRow>(
    `INSERT INTO messages (conversation_id, user_id, role, content, sources, matches, rewritten_query)
     VALUES ($1, $2, 'assistant', '', $3::jsonb, $4::jsonb, $5)
     RETURNING id, conversation_id, role, content, citations, sources, matches,
               no_answer_reason, created_at`,
    [
      input.conversationId,
      input.userId,
      JSON.stringify(input.sources),
      JSON.stringify(input.matches),
      input.rewrittenQuery,
    ],
  );
  return rows[0] as MessageRow;
}

export async function finalizeAssistantMessage(
  input: {
    messageId: string;
    userId: string;
    content: string;
    citations: readonly CitationDto[];
    noAnswerReason: NoAnswerReason | null;
    inputTokens: number | null;
    outputTokens: number | null;
    latencyMs: number;
  },
  db: Queryable = pool,
): Promise<void> {
  await db.query(
    `UPDATE messages
        SET content = $3, citations = $4::jsonb, no_answer_reason = $5,
            input_tokens = $6, output_tokens = $7, latency_ms = $8
      WHERE id = $1 AND user_id = $2`,
    [
      input.messageId,
      input.userId,
      input.content,
      JSON.stringify(input.citations),
      input.noAnswerReason,
      input.inputTokens,
      input.outputTokens,
      input.latencyMs,
    ],
  );
}

/** Remove a placeholder whose generation never produced anything. */
export async function deleteMessage(
  messageId: string,
  userId: string,
  db: Queryable = pool,
): Promise<void> {
  await db.query(`DELETE FROM messages WHERE id = $1 AND user_id = $2`, [messageId, userId]);
}

export async function touchConversation(
  conversationId: string,
  db: Queryable = pool,
): Promise<void> {
  await db.query(`UPDATE conversations SET updated_at = now() WHERE id = $1`, [conversationId]);
}
