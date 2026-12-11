import { generation } from "../../env.js";
import { AppError } from "../../errors.js";
import { logger } from "../../logger.js";
import { createAnthropicGeneration } from "./anthropic.js";
import { createNvidiaGeneration } from "./nvidia.js";
import type {
  CompleteTextOptions,
  GenerationProvider,
  StreamAnswerOptions,
  StreamAnswerResult,
} from "./types.js";

export type {
  ChatMessage,
  CompleteTextOptions,
  GenerationProvider,
  StreamAnswerOptions,
  StreamAnswerResult,
} from "./types.js";

/**
 * Picks the provider once, at boot, from validated configuration.
 *
 * Null when generation is unconfigured, which is a supported state: the
 * product still ingests documents and still retrieves and shows passages, and
 * chat says plainly that written answers are off. A missing optional
 * capability is never a 500.
 */
function build(): GenerationProvider | null {
  switch (generation.provider) {
    case "anthropic":
      return createAnthropicGeneration(
        generation.apiKey,
        generation.answerModel,
        generation.effort,
      );
    case "nvidia":
      return createNvidiaGeneration(
        generation.apiKey,
        generation.baseUrl,
        generation.answerModel,
      );
    case "none":
      return null;
  }
}

const provider = build();

if (provider) {
  logger.info(
    { provider: provider.name, model: provider.model },
    "answer generation configured",
  );
}

function require(): GenerationProvider {
  if (!provider) {
    throw new AppError(
      "generation_unavailable",
      "Answer generation is not configured on this server. Set NVIDIA_API_KEY " +
        "(or ANTHROPIC_API_KEY) and restart.",
    );
  }
  return provider;
}

export function streamAnswer(options: StreamAnswerOptions): Promise<StreamAnswerResult> {
  return require().streamAnswer(options);
}

export function completeText(options: CompleteTextOptions): Promise<string> {
  return require().completeText(options);
}

export function checkGeneration(): Promise<void> {
  return require().check();
}

export const generationInfo = {
  get configured() {
    return provider !== null;
  },
  get provider() {
    return provider?.name ?? "none";
  },
  get model() {
    return provider?.model ?? "";
  },
  /** The model used for query rewriting, which may differ from the answer model. */
  get rewriteModel() {
    return generation.provider === "none" ? "" : generation.rewriteModel;
  },
  get activeFeatures() {
    return provider?.activeFeatures ?? {};
  },
};
