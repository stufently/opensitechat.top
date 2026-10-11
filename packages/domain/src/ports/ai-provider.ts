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
};
export interface AIProvider {
  generate(
    input: GenerateInput,
    options: { timeoutMs: number; signal?: AbortSignal },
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
