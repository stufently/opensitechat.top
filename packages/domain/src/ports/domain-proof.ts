/** Root adapter must call safe-https: public DNS only, pinned fetch, bounded body and deadline. */
export interface DomainProofPort {
  readTxt(name: string, signal: AbortSignal): Promise<string[]>;
  readFile(
    url: string,
    origin: string,
    signal: AbortSignal,
  ): Promise<{ text: string; url: string }>;
}
