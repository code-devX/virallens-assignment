import { pool } from "../../db/pool.js";
import { embeddingIdentity } from "../../ai/embeddings/index.js";
import { logger } from "../../logger.js";

/**
 * Warn when stored passages were embedded by a different model.
 *
 * A vector only means something relative to the model that produced it. Two
 * models writing into one index produce distances that are arithmetically
 * valid and semantically meaningless, so retrieval degrades silently — the
 * worst failure mode this product has, because an answer still appears and
 * still carries citations.
 *
 * Nothing is deleted or rewritten here: the fix is to reprocess the affected
 * versions, which re-reads the stored file and re-embeds it, and that is the
 * operator's call to make. This only makes the condition visible, at boot,
 * naming the exact count and the command that fixes it.
 */
export async function warnAboutStaleEmbeddings(): Promise<void> {
  try {
    const { rows } = await pool.query<{ embedding_model: string; chunks: string; versions: string }>(
      `SELECT embedding_model,
              count(*)                   AS chunks,
              count(DISTINCT version_id) AS versions
         FROM chunks
        WHERE embedding_model <> $1
        GROUP BY embedding_model`,
      [embeddingIdentity],
    );
    if (rows.length === 0) return;

    for (const row of rows) {
      logger.warn(
        {
          storedModel: row.embedding_model,
          configuredModel: embeddingIdentity,
          chunks: Number(row.chunks),
          versions: Number(row.versions),
        },
        "passages were embedded by a different model and cannot be compared with the " +
          "current one; questions may miss them. Reprocess those document versions " +
          "(Library → version history → Make live) to re-embed them.",
      );
    }
  } catch (error) {
    // A warning must never stop the server from starting.
    logger.debug({ err: error }, "stale embedding check skipped");
  }
}
