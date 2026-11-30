import type { KantenEvent } from "../../events.ts";
import { type FileState, type ReadResult, readJsonlDirs } from "../jsonl.ts";
import { type CodexParseOptions, CodexParser, type CodexParseState } from "./parse.ts";

export type CodexFileState = FileState<CodexParseState>;

export interface CodexReadOptions extends CodexParseOptions {
  sessionsDirs: string[];
  files: Record<string, CodexFileState>;
  keep: (e: KantenEvent) => boolean;
}

/** Read the rollout files under `~/.codex/sessions` (and `archived_sessions`), continuing from the last run. */
export function readCodex(opts: CodexReadOptions): Promise<ReadResult<CodexParseState>> {
  return readJsonlDirs({
    dirs: opts.sessionsDirs,
    files: opts.files,
    parser: (state) => new CodexParser(opts, state),
    keep: opts.keep,
  });
}
