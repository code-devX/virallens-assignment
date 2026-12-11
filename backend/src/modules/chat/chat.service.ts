import type {
  AskDoneEvent,
  AskMetaEvent,
  ConversationDetailDto,
  ConversationDto,
  MessageDto,
  NoAnswerReason,
  SourceDto,
} from "../../contract/index.js";
import { env, generationConfigured } from "../../env.js";
import * as redis from "../../cache/redis.js";
import { answerKey } from "../../cache/keys.js";
import { notFound } from "../../errors.js";
import { logger } from "../../logger.js";
import { completeText, generationInfo, streamAnswer } from "../../ai/generation/index.js";
import { estimateTokens, truncateToTokens } from "../../util/tokens.js";
import { preview } from "../../util/text.js";
import { countReadyDocuments } from "../documents/document.repo.js";
import { retrieve, type RetrievedPassage } from "../retrieval/retrieve.js";
import { stripLocatingFrame } from "../retrieval/query.js";
import * as repo from "./chat.repo.js";
import { resolveCitations, stripCitationMarkers, stripPromptScaffolding } from "./citations.js";
import { createScrubber } from "./scrub.js";
import { needsRewrite } from "./follow-up.js";
import {
  ANSWER_SYSTEM_PROMPT,
  buildAnswerPrompt,
  buildRewritePrompt,
  REWRITE_SYSTEM_PROMPT,
} from "./prompts.js";

/**
 * Ask orchestration.
 *
 *   resolve conversation
 *     → rewrite follow-up into a standalone query
 *     → retrieve
 *     → gate: no documents / nothing relevant → answer without the model
 *     → stream a grounded answer
 *     → resolve and verify citations
 *     → persist
 *
 * A turn is all or nothing. Every answer the product chose to give, including
 * each refusal, is stored as a complete assistant message, so a reload shows
 * exactly what the user saw. A turn that *fails* (the model errored, the
 * client went away) is removed whole: question, placeholder answer, and the
 * conversation itself if this turn created it. Otherwise the transcript would
 * hold a question with no answer, and the next turn's history would include it.
 */

/** How many earlier turns to consider. Keeps the rewrite prompt small. */
const HISTORY_TURNS = 6;
/** Budget for history inside the answer prompt, so passages always fit. */
const HISTORY_TOKEN_BUDGET = 1200;

const NO_DOCUMENTS_ANSWER =
  "You have not uploaded any documents yet, so there is nothing for me to search. " +
  "Upload a file and ask again.";

/**
 * The refusal.
 *
 * Written as a function of what the search actually did, because the generic
 * version left the reader unable to tell a real gap from a system that had
 * not looked properly. The document count is information the retrieval layer
 * already reports and nothing used; saying it turns "I could not find that"
 * into "I read all four of your documents and none covers it", which is the
 * difference between a dead end and an answer.
 *
 * The advice that follows is ordered by what most often fixes it. Wording
 * comes first because this product's commonest miss is a question phrased in
 * the reader's vocabulary rather than the document's — asking about
 * "temperature" where the page says "37 degrees Celsius".
 */
function nothingRelevantAnswer(documentsSearched: number): string {
  // Each branch carries its own second sentence, because the two have to agree
  // in number: "I read your document" followed by "nothing in them" reads as a
  // bug to the one person guaranteed to see this string — someone being
  // refused — and a refusal is the answer this product promises to get right
  // before any other. Every branch keeps the words "could not find", which is
  // what looksLikeAnAnswer() matches to tell a refusal from an ungrounded
  // answer; losing them would make the UI flag this message as uncited.
  const scope =
    documentsSearched === 0
      ? "I could not find anything to search for that."
      : documentsSearched === 1
        ? "I read your document and could not find anything about that in it. No passage " +
          "in it matched closely enough for me to answer without guessing."
        : `I searched all ${documentsSearched} of your documents and could not find ` +
          "anything about that. Nothing in them matched closely enough for me to answer " +
          "without guessing.";

  return (
    `${scope} Try wording it the way the document would — naming the figure, clause or ` +
    "section you expect — or upload the file that covers it."
  );
}

const GENERATION_UNAVAILABLE_ANSWER =
  "Answer generation is not configured on this server, so I can only show you the " +
  "passages I found. They are listed as sources for this question. To get written " +
  "answers, add NVIDIA_API_KEY (or ANTHROPIC_API_KEY) to backend/.env and restart " +
  "the backend.";

export interface AskOptions {
  userId: string;
  question: string;
  conversationId?: string | undefined;
  documentIds?: readonly string[] | undefined;
  signal?: AbortSignal;
  /** Called once, before the first token. */
  onMeta: (event: AskMetaEvent) => void;
  onDelta: (text: string) => void;
}

export async function ask(options: AskOptions): Promise<AskDoneEvent> {
  const startedAt = performance.now();
  const log = logger.child({ userId: options.userId, component: "chat" });

  const { conversation, created } = await resolveConversation(
    options.userId,
    options.conversationId,
    options.question,
  );
  const writes: TurnWrites = { messageIds: [] };

  try {
    return await runTurn(options, conversation, writes, startedAt, log);
  } catch (error) {
    await discardTurn(options.userId, conversation.id, created, writes).catch((e: unknown) =>
      log.error({ err: e, conversationId: conversation.id }, "could not discard a failed turn"),
    );
    throw error;
  }
}

/** Rows a turn has written so far, so a failure can remove exactly those. */
interface TurnWrites {
  messageIds: string[];
}

async function discardTurn(
  userId: string,
  conversationId: string,
  createdByThisTurn: boolean,
  writes: TurnWrites,
): Promise<void> {
  if (createdByThisTurn) {
    // Messages cascade with the conversation.
    await repo.deleteConversation(userId, conversationId);
    return;
  }
  for (const id of writes.messageIds) await repo.deleteMessage(id, userId);
}

async function runTurn(
  options: AskOptions,
  conversation: repo.ConversationRow,
  writes: TurnWrites,
  startedAt: number,
  log: typeof logger,
): Promise<AskDoneEvent> {
  const history = await repo.recentTurns(
    options.userId,
    conversation.id,
    HISTORY_TURNS,
  );

  const userMessage = await repo.insertUserMessage({
    conversationId: conversation.id,
    userId: options.userId,
    content: options.question,
  });
  writes.messageIds.push(userMessage.id);

  // ── 1. standalone query ──────────────────────────────────────────────────
  const rewritten = await rewriteQuestion(options.question, history, options.signal);

  // "Which document covers payment terms?" is two things: a topic, and a
  // frame asking where the topic is. Only the topic is searchable, and the
  // frame costs recall on both retrievers — see `retrieval/query.ts` for the
  // measurement. The model still receives the question as asked, because it
  // has to know it was asked *where* something is.
  const searchQuery = stripLocatingFrame(rewritten ?? options.question);

  // What the UI reports as the query it searched for. The stripped topic when
  // stripping changed anything, otherwise whatever the rewriter produced —
  // either way it is the text that was actually searched, which is the only
  // honest thing to show.
  const searchedFor = searchQuery === options.question ? rewritten : searchQuery;

  // ── 2. retrieve ──────────────────────────────────────────────────────────
  const [{ passages, matches, corpusFingerprint, diagnostics }, readyDocuments] =
    await Promise.all([
      retrieve({
        userId: options.userId,
        question: searchQuery,
        documentIds: options.documentIds,
      }),
      countReadyDocuments(options.userId),
    ]);

  const sources: SourceDto[] = passages.map(toSourceDto);
  const assistant = await repo.insertAssistantPlaceholder({
    conversationId: conversation.id,
    userId: options.userId,
    sources,
    matches,
    rewrittenQuery: searchedFor,
  });
  writes.messageIds.push(assistant.id);

  options.onMeta({
    conversationId: conversation.id,
    userMessageId: userMessage.id,
    assistantMessageId: assistant.id,
    sources,
    matches,
    rewrittenQuestion: searchedFor,
  });

  // ── 3. gates: answer without the model ───────────────────────────────────
  if (readyDocuments === 0) {
    return finish({
      options,
      conversationId: conversation.id,
      assistantId: assistant.id,
      text: NO_DOCUMENTS_ANSWER,
      citations: [],
      noAnswerReason: "no_documents",
      usage: { inputTokens: null, outputTokens: null },
      startedAt,
      stream: true,
    });
  }

  if (passages.length === 0) {
    log.info(
      { ...diagnostics, questionTokens: estimateTokens(searchQuery) },
      "no admissible passages — declining to answer",
    );
    return finish({
      options,
      conversationId: conversation.id,
      assistantId: assistant.id,
      text: nothingRelevantAnswer(diagnostics.documentsSearched),
      citations: [],
      noAnswerReason: "no_relevant_passages",
      usage: { inputTokens: null, outputTokens: null },
      startedAt,
      stream: true,
    });
  }

  if (!generationConfigured) {
    // Retrieval worked, so this is a finished turn, not a failure: it is
    // stored with the passages that were found and an explicit reason, so the
    // transcript keeps showing them after a reload instead of losing the turn.
    return finish({
      options,
      conversationId: conversation.id,
      assistantId: assistant.id,
      text: GENERATION_UNAVAILABLE_ANSWER,
      citations: [],
      noAnswerReason: "generation_unavailable",
      usage: { inputTokens: null, outputTokens: null },
      startedAt,
      stream: true,
    });
  }

  // ── 4. generate, or reuse an identical answer ────────────────────────────
  //
  // The cache is keyed on the evidence, not on the question alone: the exact
  // passage list, the corpus fingerprint, the model and the system prompt are
  // all in the key (see `cache/keys.ts`). So a hit means a fresh run would
  // have put the same passages in front of the same model under the same
  // rules — the saving is a multi-second generation call, which is what makes
  // a repeated question feel instant.
  //
  // A later turn also depends on the transcript, so the transcript is in the
  // key — exactly the messages below, which are what the model reads. This
  // was once a `history.length === 0` guard instead, which disabled reuse for
  // every turn after the first and so for most real use: asking the same
  // question twice in one thread paid full price. Digesting a dependency is
  // the same move the corpus fingerprint makes, and it belonged here too.
  const priorTurns = trimHistory(history).map((turn) => ({
    role: turn.role,
    content: turn.role === "assistant" ? stripCitationMarkers(turn.content) : turn.content,
  }));

  const reuseKey =
    env.CACHE_ANSWERS && redis.cacheEnabled
      ? answerKey({
          userId: options.userId,
          corpusFingerprint,
          question: options.question,
          passageIds: passages.map((passage) => passage.chunkId),
          generationModel: `${generationInfo.provider}:${generationInfo.model}`,
          systemPrompt: ANSWER_SYSTEM_PROMPT,
          priorTurns,
        })
      : null;

  // Only the model's own words are cached. Citations, their verification and
  // the no-answer reason are all recomputed below from the live passages, so
  // the cache is trusted for text and for nothing else.
  const reused = reuseKey ? await readCachedAnswer(reuseKey) : null;

  let result: { text: string; refused: boolean; usage: AskDoneEvent["usage"] };
  if (reused) {
    log.debug({ messageId: assistant.id }, "reusing a stored answer for identical evidence");
    options.onDelta(reused.text);
    // Null usage, not the original call's: no tokens were spent on this turn,
    // and copying the first run's numbers would overstate what the product
    // costs to run.
    result = { ...reused, usage: { inputTokens: null, outputTokens: null } };
  } else {
    const prompt = buildAnswerPrompt({ question: options.question, passages, matches, history });
    // The same `priorTurns` the key digested, so the key can never describe a
    // transcript other than the one the model was given.
    const messages = [...priorTurns, { role: "user" as const, content: prompt }];

    // A failure here propagates to `ask`, which discards the whole turn; the
    // route then reports the error to the client.
    // A small model imitates the structure it was shown, and it is shown
    // `<source>` envelopes in every prompt. The filter holds back only enough
    // of the stream to decide, so the reader never sees a tag even though the
    // text cannot be inspected whole until it has all arrived.
    const scrubber = createScrubber();
    const generated = await streamAnswer({
      system: ANSWER_SYSTEM_PROMPT,
      messages,
      maxTokens: 2048,
      signal: options.signal,
      onText: (chunk) => {
        const safe = scrubber.push(chunk);
        if (safe) options.onDelta(safe);
      },
    });
    const tail = scrubber.flush();
    if (tail) options.onDelta(tail);

    // Stored and cached in cleaned form, so the element is gone from the
    // record rather than merely unbracketed in the live view.
    result = { ...generated, text: stripPromptScaffolding(generated.text) };

    // Stored only when the model actually produced something. Caching an
    // empty answer would make one upstream hiccup permanent for that
    // question until the documents changed.
    if (reuseKey && result.text.trim().length > 0 && !generated.refused) {
      await writeCachedAnswer(options.userId, reuseKey, {
        text: result.text,
        refused: generated.refused,
      });
    }
  }

  // ── 5. verify citations ──────────────────────────────────────────────────
  const resolved = resolveCitations(result.text, passages);
  if (resolved.unknownRefs.length > 0) {
    // A ref we never supplied. Dropped from the citation list already; logged
    // because a rise in this number is a real quality regression.
    log.warn(
      { unknownRefs: resolved.unknownRefs, supplied: passages.length },
      "model cited refs that were not supplied",
    );
  }
  if (resolved.uncited) {
    log.warn({ messageId: assistant.id }, "answer contains claims with no citation");
  }

  const noAnswerReason: NoAnswerReason | null = result.refused
    ? "model_declined"
    : resolved.citations.length === 0 && !resolved.uncited
      ? "no_relevant_passages"
      : null;

  const text =
    result.text.trim() ||
    "I could not produce an answer from the passages I found. Try rephrasing the question.";

  return finish({
    options,
    conversationId: conversation.id,
    assistantId: assistant.id,
    text,
    citations: resolved.citations,
    noAnswerReason,
    usage: result.usage,
    startedAt,
    stream: result.text.trim().length === 0,
  });
}

/* ── the answer cache ──────────────────────────────────────────────────────── */

/** What is stored: the model's words, and whether it declined. Nothing derived. */
interface CachedAnswer {
  text: string;
  refused: boolean;
}

/**
 * Read a stored answer, validating its shape.
 *
 * Anything unexpected reads as a miss rather than throwing. A cache entry is
 * shared, long-lived state that an older build may have written, and the cost
 * of distrusting it is one generation call — far less than the cost of
 * handing a malformed value to the citation resolver.
 */
async function readCachedAnswer(key: string): Promise<CachedAnswer | null> {
  const raw = await redis.get(key);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const value = parsed as Record<string, unknown>;
    if (typeof value.text !== "string" || value.text.trim().length === 0) return null;
    if (typeof value.refused !== "boolean") return null;
    return { text: value.text, refused: value.refused };
  } catch {
    return null;
  }
}

async function writeCachedAnswer(
  userId: string,
  key: string,
  answer: CachedAnswer,
): Promise<void> {
  await redis.put(userId, key, JSON.stringify(answer), env.CACHE_ANSWER_TTL_SECONDS);
}

/* ── helpers ───────────────────────────────────────────────────────────────── */

interface FinishInput {
  options: AskOptions;
  conversationId: string;
  assistantId: string;
  text: string;
  citations: AskDoneEvent["citations"];
  noAnswerReason: NoAnswerReason | null;
  usage: AskDoneEvent["usage"];
  startedAt: number;
  /** Emit the text as a delta (for answers the model did not stream). */
  stream: boolean;
}

async function finish(input: FinishInput): Promise<AskDoneEvent> {
  if (input.stream) input.options.onDelta(input.text);
  const latencyMs = Math.round(performance.now() - input.startedAt);

  await repo.finalizeAssistantMessage({
    messageId: input.assistantId,
    userId: input.options.userId,
    content: input.text,
    citations: input.citations,
    noAnswerReason: input.noAnswerReason,
    inputTokens: input.usage.inputTokens,
    outputTokens: input.usage.outputTokens,
    latencyMs,
  });
  // The turn is complete once the answer is stored. Bumping the
  // conversation's sort order is not worth failing (and discarding) it over.
  await repo
    .touchConversation(input.conversationId)
    .catch((error: unknown) => logger.warn({ err: error }, "could not touch conversation"));

  return {
    assistantMessageId: input.assistantId,
    citations: input.citations,
    noAnswerReason: input.noAnswerReason,
    usage: input.usage,
    latencyMs,
  };
}

async function resolveConversation(
  userId: string,
  conversationId: string | undefined,
  question: string,
): Promise<{ conversation: repo.ConversationRow; created: boolean }> {
  if (!conversationId) {
    // Title from the first question: cheap, and good enough that nobody has
    // to name a conversation by hand. No model call for it.
    const conversation = await repo.createConversation(userId, preview(question, 70));
    return { conversation, created: true };
  }
  const existing = await repo.getConversation(userId, conversationId);
  if (!existing) throw notFound("Conversation");
  return { conversation: existing, created: false };
}

/**
 * Rewrite a follow-up into a standalone query.
 *
 * Skipped on the first turn (nothing to resolve), when generation is
 * unconfigured, and when the question stands on its own (see `needsRewrite`),
 * which removes a model round trip from the path to the first token. A failure here is non-fatal: retrieval falls back to the raw
 * question, which is worse for "what about the second one?" and fine for
 * everything else. Never let a helper outage take down the main path.
 */
async function rewriteQuestion(
  question: string,
  history: readonly { role: "user" | "assistant"; content: string }[],
  signal?: AbortSignal,
): Promise<string | null> {
  if (history.length === 0 || !generationConfigured) return null;
  // A long, specific question is already standalone; skip the round trip.
  if (question.length > 240) return null;
  // So is one that names its own subject: nothing in it points back.
  if (!needsRewrite(question)) return null;

  try {
    const rewritten = await completeText({
      model: generationInfo.rewriteModel,
      system: REWRITE_SYSTEM_PROMPT,
      user: buildRewritePrompt({ question, history }),
      maxTokens: 200,
      ...(signal ? { signal } : {}),
    });

    const cleaned = rewritten.replace(/^["'`]|["'`]$/g, "").trim();
    if (!cleaned || cleaned.length > 600) return null;
    // If it came back unchanged, report null so the UI does not show a
    // pointless "searched for ..." note.
    if (cleaned.toLowerCase() === question.trim().toLowerCase()) return null;
    return cleaned;
  } catch (error) {
    logger.warn({ err: error }, "query rewrite failed; using the original question");
    return null;
  }
}

function trimHistory(
  history: readonly { role: "user" | "assistant"; content: string }[],
): Array<{ role: "user" | "assistant"; content: string }> {
  const trimmed: Array<{ role: "user" | "assistant"; content: string }> = [];
  let budget = HISTORY_TOKEN_BUDGET;

  // Walk backwards: recent turns matter most, and dropping the oldest keeps
  // the remaining history contiguous.
  for (let i = history.length - 1; i >= 0; i--) {
    const turn = history[i] as { role: "user" | "assistant"; content: string };
    const content = truncateToTokens(turn.content, 400);
    const cost = estimateTokens(content);
    if (cost > budget) break;
    budget -= cost;
    trimmed.unshift({ role: turn.role, content });
  }

  // The API requires the turn sequence to start with a user message.
  while (trimmed.length > 0 && trimmed[0]?.role !== "user") trimmed.shift();
  return trimmed;
}

function toSourceDto(passage: RetrievedPassage): SourceDto {
  return {
    ref: passage.ref,
    chunkId: passage.chunkId,
    documentId: passage.documentId,
    documentTitle: passage.documentTitle,
    versionNo: passage.versionNo,
    pageFrom: passage.pageFrom,
    pageTo: passage.pageTo,
    headingPath: passage.headingPath,
    excerpt: passage.excerpt,
    score: passage.score,
  };
}

/* ── conversation reads ────────────────────────────────────────────────────── */

function toConversationDto(row: repo.ConversationRow): ConversationDto {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    messageCount: row.message_count,
  };
}

function toMessageDto(row: repo.MessageRow): MessageDto {
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    citations: row.citations ?? [],
    sources: row.sources ?? [],
    matches: row.matches ?? [],
    noAnswerReason: row.no_answer_reason,
    createdAt: row.created_at.toISOString(),
  };
}

export async function listConversations(userId: string): Promise<ConversationDto[]> {
  const rows = await repo.listConversations(userId, 100);
  return rows.map(toConversationDto);
}

export async function getConversationDetail(
  userId: string,
  conversationId: string,
): Promise<ConversationDetailDto> {
  const conversation = await repo.getConversation(userId, conversationId);
  if (!conversation) throw notFound("Conversation");
  const messages = await repo.listMessages(userId, conversationId);
  return { ...toConversationDto(conversation), messages: messages.map(toMessageDto) };
}

export async function renameConversation(
  userId: string,
  conversationId: string,
  title: string,
): Promise<ConversationDto> {
  const renamed = await repo.renameConversation(userId, conversationId, title);
  if (!renamed) throw notFound("Conversation");
  return toConversationDto(renamed);
}

export async function deleteConversation(
  userId: string,
  conversationId: string,
): Promise<void> {
  const deleted = await repo.deleteConversation(userId, conversationId);
  if (!deleted) throw notFound("Conversation");
}
