import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, pool } from "../../src/db/pool.js";
import { retrieve } from "../../src/modules/retrieval/retrieve.js";
import * as documents from "../../src/modules/documents/document.service.js";
import { ask, getConversationDetail } from "../../src/modules/chat/chat.service.js";
import { getObject } from "../../src/modules/documents/storage.js";
import { embeddings, forgetUser, forgetUserQueries } from "../../src/ai/embeddings/index.js";
import { cacheEnabled } from "../../src/cache/redis.js";
import { confirmPassword } from "../../src/modules/auth/auth.service.js";
import * as documentRepo from "../../src/modules/documents/document.repo.js";
import {
  countChunks,
  createUser,
  databaseAvailable,
  FIRE_POLICY,
  HANDBOOK_V1,
  HANDBOOK_V2,
  HANDBOOK_V3,
  prepareDatabase,
  TEST_PASSWORD,
  truncateAll,
  uploadAndIngest,
} from "./helpers.js";

/**
 * The four promises in the brief that are not opinions — each one is either
 * true of the database or it is not.
 *
 *   1. nobody sees anyone else's documents, or anything taken from them
 *   2. answers never come from a superseded version
 *   3. deleted means gone: rows, embeddings and bytes
 *   4. no relevant passages means no answer, not a guess
 *
 * Run against a real Postgres with pgvector (see helpers.ts).
 */
/**
 * The cache tests need Redis as well as Postgres. Start one with:
 *
 *   docker compose up -d cache
 *   export REDIS_URL=redis://localhost:6380
 */
const cacheAvailable = databaseAvailable && cacheEnabled;

/** Ask a question with no answer model configured; returns the conversation. */
async function askWithoutModel(userId: string, question: string): Promise<string> {
  let conversationId = "";
  await ask({
    userId,
    question,
    onMeta: (event) => {
      conversationId = event.conversationId;
    },
    onDelta: () => {},
  });
  return conversationId;
}

async function documentIdOf(versionId: string): Promise<string> {
  const { rows } = await pool.query<{ document_id: string }>(
    `SELECT document_id FROM document_versions WHERE id = $1`,
    [versionId],
  );
  return rows[0]?.document_id as string;
}

describe.skipIf(!databaseAvailable)("product requirements", () => {
  beforeAll(prepareDatabase);
  beforeEach(truncateAll);
  afterAll(closePool);

  /* ── 1. tenant isolation ─────────────────────────────────────────────────── */

  describe("privacy: one user's documents are invisible to another", () => {
    it("does not retrieve another user's passages", async () => {
      const alice = await createUser();
      const bob = await createUser();

      await uploadAndIngest({
        userId: alice.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });

      const hers = await retrieve({ userId: alice.id, question: "parental leave entitlement" });
      expect(hers.passages.length).toBeGreaterThan(0);

      // Bob has uploaded nothing. The same question must find nothing at all —
      // not a redacted hit, not a score, nothing.
      const his = await retrieve({ userId: bob.id, question: "parental leave entitlement" });
      expect(his.passages).toEqual([]);
      expect(his.diagnostics.vectorHits).toBe(0);
      expect(his.diagnostics.lexicalHits).toBe(0);
    });

    it("refuses to read, rename, reprocess or delete another user's document", async () => {
      const alice = await createUser();
      const bob = await createUser();
      const { documentId, versionId } = await uploadAndIngest({
        userId: alice.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });

      // Every one of these is a 404, not a 403: Bob should not learn that the
      // id exists at all.
      await expect(documents.getDocument(bob.id, documentId)).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(documents.renameDocument(bob.id, documentId, "Mine now")).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(documents.deleteDocument(bob.id, documentId)).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(documents.reprocessVersion(bob.id, versionId)).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(documents.downloadOriginal(bob.id, versionId)).rejects.toMatchObject({
        code: "not_found",
      });

      // And Alice's document is untouched.
      await expect(documents.getDocument(alice.id, documentId)).resolves.toMatchObject({
        id: documentId,
      });
    });

    it("keeps document lists separate", async () => {
      const alice = await createUser();
      const bob = await createUser();
      await uploadAndIngest({ userId: alice.id, filename: "a.md", content: HANDBOOK_V1 });
      await uploadAndIngest({ userId: bob.id, filename: "b.md", content: FIRE_POLICY });

      const hers = await documents.listDocuments({ userId: alice.id, limit: 50 });
      const his = await documents.listDocuments({ userId: bob.id, limit: 50 });

      expect(hers.items).toHaveLength(1);
      expect(his.items).toHaveLength(1);
      expect(hers.items[0]?.id).not.toBe(his.items[0]?.id);
    });
  });

  /* ── 2. versioning ───────────────────────────────────────────────────────── */

  describe("versioning: answers come only from the current version", () => {
    it("supersedes the old version and removes it from the index", async () => {
      const user = await createUser();
      const first = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });

      expect(await countChunks({ versionId: first.versionId })).toBeGreaterThan(0);

      // Same title, so this is version 2 of the same document.
      const second = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V2,
      });
      expect(second.documentId).toBe(first.documentId);

      const detail = await documents.getDocument(user.id, first.documentId);
      expect(detail.versionCount).toBe(2);
      expect(detail.activeVersion?.versionNo).toBe(2);
      expect(detail.versions.find((v) => v.versionNo === 1)?.status).toBe("superseded");
      expect(detail.versions.find((v) => v.versionNo === 1)?.isActive).toBe(false);

      // The old version's passages are gone, not merely filtered out.
      expect(await countChunks({ versionId: first.versionId })).toBe(0);
      expect(await countChunks({ versionId: second.versionId })).toBeGreaterThan(0);
    });

    it("never returns a figure that only the old version contained", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V2 });

      const result = await retrieve({ userId: user.id, question: "paid parental leave weeks" });
      const text = result.passages.map((p) => p.excerpt).join("\n");

      expect(result.passages.length).toBeGreaterThan(0);
      expect(text).toContain("26 weeks");
      // The whole point: the stale number must be unreachable.
      expect(text).not.toContain("18 weeks");
      expect(result.passages.every((p) => p.versionNo === 2)).toBe(true);
    });

    it("enforces one active version per document in the database itself", async () => {
      const user = await createUser();
      const { documentId } = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V2 });

      // Attempting to activate the superseded version too must violate the
      // partial unique index, not quietly succeed.
      await expect(
        pool.query(
          `UPDATE document_versions SET is_active = true
            WHERE document_id = $1 AND version_no = 1`,
          [documentId],
        ),
      ).rejects.toMatchObject({ code: "23505" });
    });

    it("rolls back by reprocessing an older version", async () => {
      const user = await createUser();
      const first = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V2 });

      // Reprocess v1: it is published again, which demotes v2.
      const { ingestVersion } = await import("../../src/modules/ingestion/pipeline.js");
      await ingestVersion(first.versionId, { restore: true });

      const detail = await documents.getDocument(user.id, first.documentId);
      expect(detail.activeVersion?.versionNo).toBe(1);

      const result = await retrieve({ userId: user.id, question: "paid parental leave weeks" });
      expect(result.passages.map((p) => p.excerpt).join()).toContain("18 weeks");
    });

    it("never lets an older upload replace a newer one that finished first", async () => {
      const user = await createUser();
      const v1 = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      // v2 is uploaded but still queued when v3 is uploaded and finishes.
      const v2 = await documents.uploadDocument({
        userId: user.id,
        filename: "handbook.md",
        bytes: Buffer.from(HANDBOOK_V2, "utf8"),
      });
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V3 });

      const { ingestVersion } = await import("../../src/modules/ingestion/pipeline.js");
      const late = await ingestVersion(v2.version.id, { restore: false });

      expect(late.published).toBe(false);
      const detail = await documents.getDocument(user.id, v1.documentId);
      expect(detail.activeVersion?.versionNo).toBe(3);
      expect(detail.versions.find((v) => v.versionNo === 2)?.status).toBe("superseded");
      expect(await countChunks({ versionId: v2.version.id })).toBe(0);

      const result = await retrieve({ userId: user.id, question: "paid parental leave weeks" });
      const text = result.passages.map((p) => p.excerpt).join();
      expect(text).toContain("52 weeks");
      expect(text).not.toContain("26 weeks");
    });

    it("keeps the live version answering when reprocessing it fails", async () => {
      const user = await createUser();
      const { versionId, chunkCount } = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });

      await documents.reprocessVersion(user.id, versionId);
      // What the worker records when the re-run fails.
      await documentRepo.markVersionFailed(versionId, "Processing failed unexpectedly.");

      const detail = await documents.getDocument(user.id, (await documentIdOf(versionId)));
      expect(detail.activeVersion?.id).toBe(versionId);
      expect(detail.activeVersion?.status).toBe("ready");
      expect(await countChunks({ versionId })).toBe(chunkCount);
      const result = await retrieve({ userId: user.id, question: "paid parental leave weeks" });
      expect(result.passages.length).toBeGreaterThan(0);
    });

    it("refuses a second reprocess while the first is still queued", async () => {
      const user = await createUser();
      const { versionId } = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      await documents.reprocessVersion(user.id, versionId);
      await expect(documents.reprocessVersion(user.id, versionId)).rejects.toMatchObject({
        code: "conflict",
      });
    });

    it("queues an upload as an ordinary job and a reprocess as a rollback", async () => {
      const user = await createUser();
      const uploaded = await documents.uploadDocument({
        userId: user.id,
        filename: "handbook.md",
        bytes: Buffer.from(HANDBOOK_V1, "utf8"),
      });
      const job = async () =>
        (
          await pool.query<{ status: string; restore: boolean }>(
            `SELECT status::text, restore FROM ingest_jobs WHERE version_id = $1`,
            [uploaded.version.id],
          )
        ).rows[0];
      expect(await job()).toEqual({ status: "queued", restore: false });

      await pool.query(`UPDATE ingest_jobs SET status = 'done' WHERE version_id = $1`, [
        uploaded.version.id,
      ]);
      await documents.reprocessVersion(user.id, uploaded.version.id);
      expect(await job()).toEqual({ status: "queued", restore: true });
    });

    it("refuses to rename a document onto another document's title", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });
      const fire = await uploadAndIngest({
        userId: user.id,
        filename: "fire-policy.md",
        content: FIRE_POLICY,
      });
      await expect(
        documents.renameDocument(user.id, fire.documentId, "Handbook"),
      ).rejects.toMatchObject({ code: "conflict" });
    });

    it("does not let a different document become a version of this one", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });
      await uploadAndIngest({ userId: user.id, filename: "fire-policy.md", content: FIRE_POLICY });

      const list = await documents.listDocuments({ userId: user.id, limit: 50 });
      expect(list.items).toHaveLength(2);
      // Both remain searchable: superseding is per document, not global.
      const result = await retrieve({ userId: user.id, question: "fire assembly point" });
      expect(result.passages.map((p) => p.excerpt).join()).toContain("north car park");
    });

    it("reports a replacement that is still being read, without retiring the old one", async () => {
      const user = await createUser();
      const first = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });

      // A second upload, accepted but not yet ingested: exactly the window a
      // client would otherwise see as "nothing is happening".
      const second = await documents.uploadDocument({
        userId: user.id,
        filename: "handbook.md",
        bytes: Buffer.from(HANDBOOK_V2, "utf8"),
      });

      const [listed] = (await documents.listDocuments({ userId: user.id, limit: 50 })).items;
      expect(listed?.activeVersion?.id).toBe(first.versionId);
      expect(listed?.activeVersion?.status).toBe("ready");
      expect(listed?.incomingVersion?.id).toBe(second.version.id);
      expect(listed?.incomingVersion?.versionNo).toBe(2);

      // The detail endpoint says the same thing, from a different query.
      const detail = await documents.getDocument(user.id, first.documentId);
      expect(detail.incomingVersion?.id).toBe(second.version.id);

      // Once it is live there is nothing incoming left to report.
      const { ingestVersion } = await import("../../src/modules/ingestion/pipeline.js");
      await ingestVersion(second.version.id, { restore: false });
      const after = await documents.getDocument(user.id, first.documentId);
      expect(after.activeVersion?.id).toBe(second.version.id);
      expect(after.incomingVersion).toBeNull();
    });
  });

  /* ── 3. deletion ─────────────────────────────────────────────────────────── */

  describe("deletion: gone means gone", () => {
    it("removes rows, embeddings and the stored file", async () => {
      const user = await createUser();
      const { documentId, versionId } = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });

      const versionRow = await pool.query<{ storage_key: string }>(
        `SELECT storage_key FROM document_versions WHERE id = $1`,
        [versionId],
      );
      const storageKey = versionRow.rows[0]?.storage_key as string;
      await expect(getObject(storageKey)).resolves.toBeInstanceOf(Buffer);

      const summary = await documents.deleteDocument(user.id, documentId);

      expect(summary.documentsDeleted).toBe(1);
      expect(summary.chunksDeleted).toBeGreaterThan(0);
      expect(summary.filesDeleted).toBe(1);

      // Nothing left in any table…
      expect(await countChunks({ documentId })).toBe(0);
      const versions = await pool.query(
        `SELECT 1 FROM document_versions WHERE document_id = $1`,
        [documentId],
      );
      expect(versions.rowCount).toBe(0);
      // …and the bytes are off the disk.
      await expect(getObject(storageKey)).rejects.toThrow();
      // …and it is unreachable by search.
      const result = await retrieve({ userId: user.id, question: "parental leave" });
      expect(result.passages).toEqual([]);
    });

    it("records the deletion in the audit log without recording the content", async () => {
      const user = await createUser();
      const { documentId } = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      await documents.deleteDocument(user.id, documentId);

      const audit = await pool.query<{ action: string; metadata: Record<string, unknown> }>(
        `SELECT action, metadata FROM audit_log
          WHERE user_id = $1 AND action = 'document.deleted'`,
        [user.id],
      );

      expect(audit.rowCount).toBe(1);
      const metadata = audit.rows[0]?.metadata ?? {};
      expect(metadata.chunksDeleted).toBeGreaterThan(0);
      // The audit trail proves what happened; it must not become a second
      // copy of the document.
      expect(JSON.stringify(metadata)).not.toContain("parental");
    });

    it("refuses to delete the version that is currently answering questions", async () => {
      const user = await createUser();
      const { versionId } = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      await expect(documents.deleteVersion(user.id, versionId)).rejects.toMatchObject({
        code: "conflict",
      });
    });

    it("deletes a superseded version's history on request", async () => {
      const user = await createUser();
      const first = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V2 });

      const summary = await documents.deleteVersion(user.id, first.versionId);
      expect(summary.versionsDeleted).toBe(1);

      const detail = await documents.getDocument(user.id, first.documentId);
      expect(detail.versionCount).toBe(1);
      expect(detail.activeVersion?.versionNo).toBe(2);
    });

    it("purges everything a user owns in one call", async () => {
      const user = await createUser();
      const other = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "a.md", content: HANDBOOK_V1 });
      await uploadAndIngest({ userId: user.id, filename: "b.md", content: FIRE_POLICY });
      await uploadAndIngest({ userId: other.id, filename: "c.md", content: FIRE_POLICY });

      await askWithoutModel(user.id, "What is the equipment spending limit?");

      const summary = await documents.deleteEverything(user.id);

      expect(summary.documentsDeleted).toBe(2);
      expect(summary.conversationsDeleted).toBe(1);
      expect(await countChunks({ userId: user.id })).toBe(0);
      const left = await pool.query(`SELECT 1 FROM conversations WHERE user_id = $1`, [user.id]);
      expect(left.rowCount).toBe(0);
      // The question's text was a cache key in memory; it is gone from there too.
      expect(forgetUserQueries(user.id)).toBe(0);
      // The other user is untouched.
      expect(await countChunks({ userId: other.id })).toBeGreaterThan(0);
    });

    it("removes a deleted document's text from past chat answers", async () => {
      const user = await createUser();
      const { documentId } = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      const conversationId = await askWithoutModel(user.id, "What is the equipment spending limit?");

      const summary = await documents.deleteDocument(user.id, documentId);
      expect(summary.answersRedacted).toBe(1);

      const stored = await getConversationDetail(user.id, conversationId);
      const [question, answer] = stored.messages;
      // The question is the user's own words and stays; the answer, its
      // passages and its citations were the document's and do not.
      expect(question?.content).toBe("What is the equipment spending limit?");
      expect(answer?.noAnswerReason).toBe("source_deleted");
      expect(answer?.sources).toEqual([]);
      expect(answer?.citations).toEqual([]);
      const leaked = await pool.query(
        `SELECT 1 FROM messages WHERE user_id = $1 AND (content || sources::text) ILIKE '%1200%'`,
        [user.id],
      );
      expect(leaked.rowCount).toBe(0);
    });

    it("redacts only the answers that quoted the deleted version", async () => {
      const user = await createUser();
      const first = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      const before = await askWithoutModel(user.id, "How many weeks of paid parental leave?");
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V2 });
      const after = await askWithoutModel(user.id, "How many weeks of paid parental leave?");

      const summary = await documents.deleteVersion(user.id, first.versionId);
      expect(summary.answersRedacted).toBe(1);

      const old = (await getConversationDetail(user.id, before)).messages.at(-1);
      const current = (await getConversationDetail(user.id, after)).messages.at(-1);
      expect(old?.noAnswerReason).toBe("source_deleted");
      expect(current?.noAnswerReason).toBe("generation_unavailable");
      expect(current?.sources.every((s) => s.versionNo === 2)).toBe(true);
      expect(current?.sources.length).toBeGreaterThan(0);
    });

    it("asks for the password before deleting everything", async () => {
      const user = await createUser();
      await expect(
        confirmPassword(user, "not-the-password-at-all"),
      ).rejects.toMatchObject({ code: "invalid_credentials" });
      await expect(confirmPassword(user, TEST_PASSWORD)).resolves.toBeUndefined();
      // A correct password for a different account does not count.
      const other = await createUser();
      await expect(confirmPassword({ id: other.id, email: user.email }, TEST_PASSWORD)).rejects
        .toMatchObject({ code: "invalid_credentials" });
    });
  });

  /* ── 4. the confidence gate ──────────────────────────────────────────────── */

  describe("grounding: no evidence means no answer", () => {
    it("retrieves nothing for a question the documents do not cover", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "fire.md", content: FIRE_POLICY });

      const result = await retrieve({
        userId: user.id,
        question: "what is the quarterly depreciation schedule for leased vehicles in Singapore",
      });
      expect(result.passages).toEqual([]);
    });

    it("answers a question phrased in the user's words, not the document's", async () => {
      // The gap this suite had, and the reason a real bug survived it: every
      // grounding test asked its question in roughly the document's own
      // wording, which is exactly the phrasing that already works. These are
      // written to be awkward — synonyms, long clauses, an answer that lives
      // only in a table — and one of them is the question that broke.
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });

      const cases: Array<{ question: string; expect: string }> = [
        // The original failure: seven terms, and the answer lives only in a
        // table row, under a heading the question never names.
        { question: "What is the equipment spending limit and who approves it?", expect: "1200" },
        // Reordered, padded with filler, and asking for "days off" where the
        // document says "annual leave".
        {
          question: "Per calendar year, roughly how many days off does someone accrue?",
          expect: "25 days",
        },
        // Question-shaped rather than keyword-shaped, with the figure in prose.
        {
          question: "Within how many days must an expense claim be submitted?",
          expect: "30 days",
        },
      ];

      for (const { question, expect: needle } of cases) {
        const result = await retrieve({ userId: user.id, question });
        const text = result.passages.map((p) => p.excerpt).join("\n");
        expect(text, `no passage containing "${needle}" for: ${question}`).toContain(needle);
      }
    });

    it.skipIf(embeddings.name === "local")(
      "answers a question that shares no words with the passage, given real embeddings",
      async () => {
        // These questions share almost no words with the passage that answers
        // them. Only a semantic embedding bridges that, which is precisely what
        // EMBEDDING_PROVIDER=local cannot do — so they are skipped on the
        // default provider rather than quietly weakened until they pass on it.
        // This skip *is* the boundary of the local default, stated as a test
        // instead of only as a caveat in README.md.
        const user = await createUser();
        await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });

        for (const { question, expect: needle } of [
          // "paid time off ... new baby" vs. "paid parental leave".
          { question: "How much paid time off do I get for a new baby?", expect: "18 weeks" },
          // "pay for something myself ... claim it back" vs. "expense claims".
          {
            question: "If I pay for something myself, how long do I have to claim it back?",
            expect: "30 days",
          },
          // Only one of these four terms appears in the document at all, and
          // the lexical gate rightly will not rescue on that alone — matching
          // a paraphrase is the vector half's job, not the keyword half's.
          {
            question: "What does the confidentiality clause say?",
            expect: "confidential",
          },
        ]) {
          const result = await retrieve({ userId: user.id, question });
          expect(
            result.passages.map((p) => p.excerpt).join("\n"),
            `no passage containing "${needle}" for: ${question}`,
          ).toContain(needle);
        }
      },
    );

    it("does not admit a passage that merely shares a word with the question", async () => {
      // The lexical half of retrieval relaxes the question's terms from AND to
      // OR so a long question still matches something. That recall has a cost:
      // "work" in "remote work" matches a paragraph about work-related
      // expenses. Term coverage is what stops that passage being cited, and
      // without it an uncovered question returns a confident-looking source.
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });

      for (const question of [
        "What is the policy on remote work from abroad?",
        "Who is the chief financial officer?",
        "How many days of leave does a contractor in Portugal accrue for travel?",
      ]) {
        const result = await retrieve({ userId: user.id, question });
        expect(result.passages, `should have refused: ${question}`).toEqual([]);
      }
    });

    it("declines in the chat layer, with a reason, and spends no tokens", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "fire.md", content: FIRE_POLICY });

      let streamed = "";
      const done = await ask({
        userId: user.id,
        question: "what is the quarterly depreciation schedule for leased vehicles in Singapore",
        onMeta: () => {},
        onDelta: (text) => {
          streamed += text;
        },
      });

      expect(done.noAnswerReason).toBe("no_relevant_passages");
      expect(done.citations).toEqual([]);
      // No model call happened, so there is no usage to report.
      expect(done.usage.inputTokens).toBeNull();
      expect(streamed).toMatch(/could not find/i);
      // Exactly one document was searched, so the refusal must agree in number
      // throughout. It read "I read your document ... nothing in them matched",
      // which reads as a bug to the one person certain to see this string.
      expect(streamed).toMatch(/your document\b/i);
      expect(streamed).not.toMatch(/\bthem\b/i);
    });

    it("without an answer model, keeps the turn and the passages it found", async () => {
      // The test environment has no generation key, which is exactly what a
      // reviewer running the app without one gets. Retrieval still works, so
      // the turn must be a finished one that survives a reload with its
      // passages, not an error that leaves the question unanswered.
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });

      let conversationId = "";
      let metaSources = 0;
      const done = await ask({
        userId: user.id,
        question: "What is the equipment spending limit and who approves it?",
        onMeta: (event) => {
          conversationId = event.conversationId;
          metaSources = event.sources.length;
        },
        onDelta: () => {},
      });

      expect(metaSources).toBeGreaterThan(0);
      expect(done.noAnswerReason).toBe("generation_unavailable");
      expect(done.usage.inputTokens).toBeNull();

      // What the user sees after the page reloads is the stored transcript.
      const stored = await getConversationDetail(user.id, conversationId);
      const turn = stored.messages.at(-1);
      expect(turn?.role).toBe("assistant");
      expect(turn?.noAnswerReason).toBe("generation_unavailable");
      expect(turn?.sources.length).toBe(metaSources);
      expect(turn?.content).toMatch(/NVIDIA_API_KEY/);
    });

    it("discards a failed turn whole, including a conversation it created", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });
      const clientGone = () => {
        throw new Error("the client disconnected");
      };

      await expect(
        ask({ userId: user.id, question: "What is the expense limit?", onMeta: clientGone, onDelta: () => {} }),
      ).rejects.toThrow("the client disconnected");
      const conversations = await pool.query(`SELECT 1 FROM conversations WHERE user_id = $1`, [
        user.id,
      ]);
      expect(conversations.rowCount).toBe(0);

      // In an existing conversation, only the failed turn's rows go.
      const conversationId = await askWithoutModel(user.id, "What is the expense limit?");
      await expect(
        ask({
          userId: user.id,
          conversationId,
          question: "And for equipment?",
          onMeta: clientGone,
          onDelta: () => {},
        }),
      ).rejects.toThrow();
      const stored = await getConversationDetail(user.id, conversationId);
      expect(stored.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    });

    it("says there is nothing to search when the user has no documents", async () => {
      const user = await createUser();
      const done = await ask({
        userId: user.id,
        question: "what is the expense limit",
        onMeta: () => {},
        onDelta: () => {},
      });
      expect(done.noAnswerReason).toBe("no_documents");
    });

    it("exposes a checkable excerpt and location for every passage it will cite", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });

      const result = await retrieve({ userId: user.id, question: "expense approval threshold" });

      expect(result.passages.length).toBeGreaterThan(0);
      for (const passage of result.passages) {
        // "I need to see where each answer came from": a ref, the document it
        // is in, its version, and the verbatim text.
        expect(passage.ref).toMatch(/^S\d+$/);
        expect(passage.documentTitle).toBe("Handbook");
        expect(passage.versionNo).toBe(1);
        expect(passage.excerpt.length).toBeGreaterThan(0);
        expect(passage.score).toBeGreaterThanOrEqual(0);
      }
      expect(result.passages.map((p) => p.excerpt).join()).toContain("500 GBP");
    });

    it("keeps a table's header with its rows so a cited figure is identifiable", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });

      const result = await retrieve({ userId: user.id, question: "equipment spending limit approver" });
      const tablePassage = result.passages.find((p) => p.excerpt.includes("| Equipment |"));

      expect(tablePassage).toBeDefined();
      expect(tablePassage?.excerpt).toContain("| Category | Limit | Approver |");
      expect(tablePassage?.kind).toBe("table");
    });

    it("restricts retrieval to the documents the user selected", async () => {
      const user = await createUser();
      const handbook = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      await uploadAndIngest({ userId: user.id, filename: "fire.md", content: FIRE_POLICY });

      const scoped = await retrieve({
        userId: user.id,
        question: "fire assembly point north car park",
        documentIds: [handbook.documentId],
      });
      expect(scoped.passages.every((p) => p.documentId === handbook.documentId)).toBe(true);
    });
  });

  /* ── ingestion behaviour ─────────────────────────────────────────────────── */

  /* ── 5. the cache cannot outlive its evidence ────────────────────────────── */

  /**
   * The cache exists to make a repeated question quick. The promise that
   * makes it safe is narrower and is what these tests check: a cached entry
   * stops being reachable the moment the documents behind it change.
   *
   * Every case here changes one thing about the corpus and asserts that the
   * next search is a real search. `fromCache` is the observable: it is false
   * exactly when the question was embedded and both indexes were read.
   */
  describe.skipIf(!cacheAvailable)("caching: a cached answer never outlives its evidence", () => {
    const QUESTION = "what is the equipment spending limit";

    it("serves a repeated question from the cache, with identical passages", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });

      const first = await retrieve({ userId: user.id, question: QUESTION });
      expect(first.diagnostics.fromCache).toBe(false);
      expect(first.passages.length).toBeGreaterThan(0);

      const second = await retrieve({ userId: user.id, question: QUESTION });
      expect(second.diagnostics.fromCache).toBe(true);

      // A cached hit must be indistinguishable from a fresh search, not
      // merely similar: the refs are positional, so any difference in order
      // would move a citation onto another passage.
      expect(second.passages.map((p) => p.chunkId)).toEqual(
        first.passages.map((p) => p.chunkId),
      );
      expect(second.passages.map((p) => p.ref)).toEqual(first.passages.map((p) => p.ref));
      expect(second.passages.map((p) => p.excerpt)).toEqual(
        first.passages.map((p) => p.excerpt),
      );
      expect(second.matches).toEqual(first.matches);
    });

    it("reuses the entry for the same question worded with different case or punctuation", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });

      await retrieve({ userId: user.id, question: "What is the equipment spending limit?" });
      const again = await retrieve({ userId: user.id, question: "what is the equipment spending limit" });
      expect(again.diagnostics.fromCache).toBe(true);
    });

    it("reuses the entry when the same question is asked in a different frame", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });

      // The expensive half of an ask is the query embedding — a network round
      // trip measured at ~576 ms — and it only runs on a ranking miss. So
      // whether these wordings share a key decides whether the second one
      // takes a second or takes milliseconds.
      await retrieve({ userId: user.id, question: "What is the equipment spending limit?" });
      for (const rewording of [
        "equipment spending limit",
        "Tell me the equipment spending limit.",
        "What's the equipment spending limit??",
        "the equipment spending limit",
      ]) {
        const again = await retrieve({ userId: user.id, question: rewording });
        expect(again.diagnostics.fromCache, rewording).toBe(true);
      }
    });

    it("does not reuse the entry for a question that differs by a word that matters", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });

      await retrieve({ userId: user.id, question: "What is the equipment spending limit?" });

      // Each of these scores high enough against the original that an
      // embedding-similarity cache would have served it the wrong entry.
      for (const different of [
        "What is the travel spending limit?",
        "What is not the equipment spending limit?",
        "What is the equipment spending limit above 5,000?",
      ]) {
        const fresh = await retrieve({ userId: user.id, question: different });
        expect(fresh.diagnostics.fromCache, different).toBe(false);
      }
    });

    it("searches again after the document is replaced, and quotes the new figure", async () => {
      const user = await createUser();
      const first = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });

      // Annual leave is 25 days in v1 and 30 in v2, so the cache either
      // serves the retired figure or it does not — there is no ambiguous
      // outcome to interpret.
      const LEAVE = "how many days of annual leave do employees accrue";
      const before = await retrieve({ userId: user.id, question: LEAVE });
      expect(before.diagnostics.fromCache).toBe(false);
      expect(before.passages.some((p) => p.excerpt.includes("25 days"))).toBe(true);
      expect((await retrieve({ userId: user.id, question: LEAVE })).diagnostics.fromCache).toBe(
        true,
      );

      // Same title, so this is version 2 of the same document.
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V2 });

      const after = await retrieve({ userId: user.id, question: LEAVE });
      expect(after.diagnostics.fromCache).toBe(false);
      expect(after.passages.length).toBeGreaterThan(0);
      // The superseded figure is gone and the current one is there.
      expect(after.passages.some((p) => p.excerpt.includes("30 days"))).toBe(true);
      expect(after.passages.some((p) => p.excerpt.includes("25 days"))).toBe(false);
      for (const passage of after.passages) {
        expect(passage.versionId).not.toBe(first.versionId);
      }
    });

    it("stops answering from the cache when the replacement drops the section", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });

      expect((await retrieve({ userId: user.id, question: QUESTION })).passages.length).toBeGreaterThan(0);
      expect((await retrieve({ userId: user.id, question: QUESTION })).diagnostics.fromCache).toBe(
        true,
      );

      // v2 has no equipment table at all. The honest answer becomes "not in
      // your documents", and a cache that kept serving the old ranking would
      // instead keep quoting a table that no longer exists.
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V2 });

      const after = await retrieve({ userId: user.id, question: QUESTION });
      expect(after.diagnostics.fromCache).toBe(false);
      expect(after.passages).toHaveLength(0);
    });

    it("searches again after the document is deleted", async () => {
      const user = await createUser();
      const uploaded = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });

      await retrieve({ userId: user.id, question: QUESTION });
      expect((await retrieve({ userId: user.id, question: QUESTION })).diagnostics.fromCache).toBe(
        true,
      );

      await documents.deleteDocument(user.id, await documentIdOf(uploaded.versionId));

      const after = await retrieve({ userId: user.id, question: QUESTION });
      expect(after.diagnostics.fromCache).toBe(false);
      expect(after.passages).toHaveLength(0);
      expect(after.matches).toHaveLength(0);
    });

    it("searches again after the document is renamed", async () => {
      const user = await createUser();
      const uploaded = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      const documentId = await documentIdOf(uploaded.versionId);

      await retrieve({ userId: user.id, question: QUESTION });
      expect((await retrieve({ userId: user.id, question: QUESTION })).diagnostics.fromCache).toBe(
        true,
      );

      // The case only the fingerprint catches, and so the reason it exists.
      //
      // Replacement and deletion change the chunk ids, so `loadRanked` finds
      // a short read and searches again even if the key were wrong. A rename
      // changes no passage and no id — only what an answer calls its source —
      // so without the title in the fingerprint a cached answer would go on
      // citing a document title that no longer exists. Verified by removing
      // the fingerprint from the key: this test is the one that fails.
      await documents.renameDocument(user.id, documentId, "Staff Handbook 2026");

      const after = await retrieve({ userId: user.id, question: QUESTION });
      expect(after.diagnostics.fromCache).toBe(false);
      expect(after.matches[0]?.documentTitle).toBe("Staff Handbook 2026");
    });

    it("never serves one user's cached ranking to another", async () => {
      const alice = await createUser();
      const bob = await createUser();
      await uploadAndIngest({ userId: alice.id, filename: "handbook.md", content: HANDBOOK_V1 });
      await uploadAndIngest({ userId: bob.id, filename: "handbook.md", content: HANDBOOK_V1 });

      await retrieve({ userId: alice.id, question: QUESTION });
      const bobsFirst = await retrieve({ userId: bob.id, question: QUESTION });

      // Byte-identical documents and the same question: the only thing
      // keeping these apart is the user in the key.
      expect(bobsFirst.diagnostics.fromCache).toBe(false);
      for (const passage of bobsFirst.passages) {
        expect(passage.documentId).not.toBe(alice.id);
      }
    });

    it("does not answer a narrowed search from the all-documents entry", async () => {
      const user = await createUser();
      const handbook = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      await uploadAndIngest({ userId: user.id, filename: "fire.md", content: FIRE_POLICY });
      const handbookId = await documentIdOf(handbook.versionId);

      await retrieve({ userId: user.id, question: QUESTION });

      const narrowed = await retrieve({
        userId: user.id,
        question: QUESTION,
        documentIds: [handbookId],
      });
      expect(narrowed.diagnostics.fromCache).toBe(false);
      for (const passage of narrowed.passages) {
        expect(passage.documentId).toBe(handbookId);
      }
    });

    it("removes a user's cached entries when their data is deleted", async () => {
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "handbook.md", content: HANDBOOK_V1 });
      await retrieve({ userId: user.id, question: QUESTION });

      // Keying on the corpus fingerprint already makes these unreachable.
      // This is the stronger claim: they are absent.
      const removed = await forgetUser(user.id);
      expect(removed.shared).toBeGreaterThan(0);
      expect((await forgetUser(user.id)).shared).toBe(0);
    });
  });

  describe("ingestion", () => {
    it("marks a version ready with its chunk count", async () => {
      const user = await createUser();
      const { documentId, chunkCount } = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });

      const detail = await documents.getDocument(user.id, documentId);
      expect(detail.activeVersion?.status).toBe("ready");
      expect(detail.activeVersion?.chunkCount).toBe(chunkCount);
      expect(chunkCount).toBeGreaterThan(1);
    });

    it("fails a scanned-looking PDF with an actionable message", async () => {
      const user = await createUser();
      const { uploadDocument } = await import("../../src/modules/documents/document.service.js");
      const { ingestVersion } = await import("../../src/modules/ingestion/pipeline.js");

      // A structurally valid but text-free PDF stands in for a scan.
      const emptyPdf = Buffer.from(
        "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n" +
          "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
          "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\n" +
          "trailer<</Root 1 0 R>>\n%%EOF\n",
        "latin1",
      );
      const uploaded = await uploadDocument({
        userId: user.id,
        filename: "scan.pdf",
        bytes: emptyPdf,
      });

      await expect(ingestVersion(uploaded.version.id, { restore: false })).rejects.toMatchObject({
        name: "PermanentIngestError",
      });
    });

    it("reuses stored embeddings for passages a new version did not change", async () => {
      // "I often upload a newer version of a document." A new version of a long
      // document is usually the old one with a few edits, so most of its chunks
      // are text whose embedding is already stored; recomputing them is a paid
      // provider call each.
      //
      // The fixture edits one figure and leaves everything else byte-identical.
      // HANDBOOK_V2 is deliberately *not* used here: it changes every section
      // and drops the table, so nothing in it is reusable — an earlier version
      // of this test used it and asserted reuse, which was the test being
      // wrong rather than the code.
      const user = await createUser();
      const first = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      // Nothing to reuse on a first upload.
      expect(first.reusedEmbeddings).toBe(0);

      const edited = HANDBOOK_V1.replace(
        "The approval threshold is 500 GBP.",
        "The approval threshold is 750 GBP.",
      );
      expect(edited, "fixture no longer contains the sentence this test edits").not.toBe(
        HANDBOOK_V1,
      );

      const second = await uploadAndIngest({
        userId: user.id,
        documentId: first.documentId,
        filename: "handbook.md",
        content: edited,
      });

      // Unchanged passages reused their stored vector …
      expect(second.reusedEmbeddings).toBeGreaterThan(0);
      // … the edited one did not …
      expect(second.reusedEmbeddings).toBeLessThan(second.chunkCount);
      // … and nothing was lost: the new version is fully indexed.
      expect(await countChunks({ versionId: second.versionId })).toBe(second.chunkCount);
    });

    it("never reuses an embedding produced by a different model", async () => {
      // A vector only means something relative to the model that made it, and
      // two models often share a dimension — so width is not the guard. If
      // reuse matched on text alone, switching embedding provider would copy
      // the old vectors forward under the new model's name: the rows would
      // look right, retrieval would quietly compare vectors from two spaces,
      // and nothing would fail. This asserts the one thing that prevents it.
      const user = await createUser();
      const first = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });

      // Stand in for a provider change: same text, same width, different model.
      await pool.query("UPDATE chunks SET embedding_model = $1 WHERE user_id = $2", [
        "some-other-provider:some-other-model",
        user.id,
      ]);

      // Byte-identical content, so text-only matching would reuse every chunk.
      const second = await uploadAndIngest({
        userId: user.id,
        documentId: first.documentId,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });

      expect(second.reusedEmbeddings).toBe(0);
      expect(await countChunks({ versionId: second.versionId })).toBe(second.chunkCount);
    });

    it("still answers correctly from a version built on reused embeddings", async () => {
      // The risk of reuse is a vector attached to the wrong passage, which
      // would not throw — it would quietly return the wrong evidence. So the
      // assertion is behavioural: after a version that reused most of its
      // embeddings, the edited figure is what comes back and the old one is
      // gone from the index entirely.
      const user = await createUser();
      const first = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });
      const second = await uploadAndIngest({
        userId: user.id,
        documentId: first.documentId,
        filename: "handbook.md",
        content: HANDBOOK_V1.replace("18 weeks", "26 weeks"),
      });
      expect(second.reusedEmbeddings).toBeGreaterThan(0);

      const result = await retrieve({
        userId: user.id,
        question: "How much paid parental leave do employees receive?",
      });
      const text = result.passages.map((p) => p.excerpt).join("\n");
      expect(text).toContain("26 weeks");
      expect(text).not.toContain("18 weeks");
    });

    it("recomputes the embedding of a passage whose figure changed", async () => {
      // The regression this pins: reuse was once matched by SimHash
      // fingerprint within three bits, and changing 1200 to 1500 moves almost
      // no bits. The chunk was then stored with the vector of the *old* number
      // — text correct, embedding stale, nothing thrown, every other test
      // still green, and retrieval quietly worse for the one question the edit
      // was about.
      //
      // The passage count tells the story: only the edited chunk may be
      // recomputed, and it must be.
      const user = await createUser();
      const first = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });

      const edited = HANDBOOK_V1.replace("| Equipment | 1200 |", "| Equipment | 1500 |");
      expect(edited, "fixture no longer contains the row this test edits").not.toBe(HANDBOOK_V1);

      const second = await uploadAndIngest({
        userId: user.id,
        documentId: first.documentId,
        filename: "handbook.md",
        content: edited,
      });

      // At least one passage changed, so at least one was recomputed.
      expect(second.reusedEmbeddings).toBeLessThan(second.chunkCount);
      // And the rest were reused, so the saving is real rather than nominal.
      expect(second.reusedEmbeddings).toBeGreaterThan(0);

      // The new figure is retrievable and the old one is gone from the index.
      const result = await retrieve({
        userId: user.id,
        question: "What is the equipment limit and who approves it?",
      });
      const text = result.passages.map((p) => p.excerpt).join("\n");
      expect(text).toContain("1500");
      expect(text).not.toContain("1200");
    });

    it("does not reuse an embedding across two different documents", async () => {
      // Reuse is scoped to one document's own history. Sharing across
      // documents would be a cross-tenant-shaped bug waiting to happen, and it
      // would also mean a vector computed under one title answering for
      // another.
      const user = await createUser();
      await uploadAndIngest({ userId: user.id, filename: "a.md", content: HANDBOOK_V1 });
      const second = await uploadAndIngest({
        userId: user.id,
        filename: "b.md",
        content: HANDBOOK_V1,
      });
      expect(second.reusedEmbeddings).toBe(0);
    });

    it("is idempotent: reprocessing does not duplicate passages", async () => {
      const user = await createUser();
      const { versionId, chunkCount } = await uploadAndIngest({
        userId: user.id,
        filename: "handbook.md",
        content: HANDBOOK_V1,
      });

      const { ingestVersion } = await import("../../src/modules/ingestion/pipeline.js");
      await ingestVersion(versionId, { restore: false });

      expect(await countChunks({ versionId })).toBe(chunkCount);
    });
  });
});
