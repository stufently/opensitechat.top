import type {
  ManifestV1,
  PlannedEntry,
} from "../portability/protocol/archive-types.js";

/** Owned streaming ZIP reader; the implementation verifies each consumed entry. */
export interface ArchiveReader {
  readonly manifest: ManifestV1;
  readonly entries: readonly PlannedEntry[];
  open(name: string): AsyncIterable<Uint8Array>;
  close(): Promise<void>;
}
