import type { KantenEvent } from "../../events.ts";
import { type FileState as JsonlFileState, type ReadResult as JsonlReadResult, readJsonlDirs } from "../jsonl.ts";
import { type ParseOptions, type ParseState, RowParser } from "./parse.ts";

/** Where reading of one log file stopped. */
export type FileState = JsonlFileState<ParseState>;

export type ReadResult = JsonlReadResult<ParseState>;

export interface ReadOptions extends ParseOptions {
  projectsDirs: string[];
  /** Previous positions, keyed by absolute path. */
  files: Record<string, FileState>;
  keep: (e: KantenEvent) => boolean;
}

/**
 * Read every session log under the projects directories, continuing from where the last run stopped.
 * Subagent logs live in subdirectories, so the walk is recursive.
 */
export function readClaudeCode(opts: ReadOptions): Promise<ReadResult> {
  return readJsonlDirs({
    dirs: opts.projectsDirs,
    files: opts.files,
    parser: (state) => new RowParser(opts, state),
    keep: opts.keep,
  });
}
