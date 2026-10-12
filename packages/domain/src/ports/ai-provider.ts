export type AIPurpose = "draft" | "rephrase" | "translate" | "summary";
export type AIRequestOptions = {
  purpose?: AIPurpose;
  message_id?: string;
  target_locale?: "en" | "ru";
};
export type GenerateInput = {
  purpose?: AIPurpose;
  selected_text?: string;
  target_locale?: "en" | "ru";
  locale: "en" | "ru";
  question: string;
  messages: { sender: "visitor" | "agent" | "ai"; text: string }[];
  sources: { id: string; text: string }[];
};
export type GeneratedReply = {
  answer: string;
  citation_ids: string[];
  handoff: boolean;
  clarification?: boolean;
  usage?: ActualUsage;
};
export type AIProviderIdentity = {
  provider: string;
  model: string;
  prompt: string;
  retrieval: string;
  chunking: string;
};
export interface AIProvider {
  identity?(): AIProviderIdentity | null;
  metadata?(): AIProviderMetadata;
  generate(
    input: GenerateInput,
    options: {
      timeoutMs: number;
      signal?: AbortSignal;
      usageBound?: { price: PriceSnapshot; upperCostMicros: string };
    },
  ): Promise<GeneratedReply>;
}
export class AIProviderError extends Error {
  constructor(
    public code:
      | "INPUT_LIMIT"
      | "TIMEOUT"
      | "ABORTED"
      | "OUTPUT_LIMIT"
      | "INVALID_OUTPUT"
      | "TOOLS_ATTEMPTED"
      | "AUTH_UNAVAILABLE"
      | "PROVIDER_FAILED"
      | "BUSY",
  ) {
    super(code);
  }
}
import type { ActualUsage, PriceSnapshot } from "../ai/pricing.js";
export type AIProviderMetadata =
  | { accounting: "unpriced_cli_calls"; embeddings: false; usageLookup: false }
  | {
      accounting: "priced";
      bounded: true;
      price: PriceSnapshot;
      funding: "byok" | "selfhosted" | "platform";
      embeddings: false;
      usageLookup: boolean;
    };
