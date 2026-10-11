export type GenerateInput = {
  locale: "en" | "ru";
  question: string;
  messages: { sender: "visitor" | "agent" | "ai"; text: string }[];
  sources: { id: string; text: string }[];
};
export type GeneratedReply = {
  answer: string;
  citation_ids: string[];
  handoff: boolean;
  usage?: ActualUsage;
};
export interface AIProvider {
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
