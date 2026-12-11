/**
 * The generation seam.
 *
 * Two providers answer questions in this product: Anthropic's Messages API
 * and NVIDIA NIM (an OpenAI-compatible endpoint). Everything above this file
 * is written against the interface below and names neither of them, so the
 * answer path, the citation checker and the tests are provider-agnostic and
 * swapping providers is a configuration change rather than a rewrite.
 */

/** One turn of the conversation. Plain text: no provider block types leak up. */
export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface StreamAnswerOptions {
  system: string;
  messages: ChatMessage[];
  maxTokens?: number;
  signal?: AbortSignal;
  /** Called for every text delta, in order. */
  onText: (text: string) => void;
}

export interface StreamAnswerResult {
  text: string;
  stopReason: string | null;
  /** True when a safety classifier declined and no fallback rescued it. */
  refused: boolean;
  usage: { inputTokens: number | null; outputTokens: number | null };
}

export interface CompleteTextOptions {
  model: string;
  system: string;
  user: string;
  maxTokens: number;
  signal?: AbortSignal;
}

export interface GenerationProvider {
  readonly name: "anthropic" | "nvidia";
  /** The model answering questions, for /api/health and logs. */
  readonly model: string;
  streamAnswer(options: StreamAnswerOptions): Promise<StreamAnswerResult>;
  /** Small non-streaming call, used for query rewriting. */
  completeText(options: CompleteTextOptions): Promise<string>;
  /** Cheap credential and routing probe for /api/health. */
  check(): Promise<void>;
  /** Optional request features still believed to work, for /api/health. */
  readonly activeFeatures: Record<string, boolean>;
}
