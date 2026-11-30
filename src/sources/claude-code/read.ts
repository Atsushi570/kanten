import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { KantenEvent } from "../../events.ts";
import { type ParseOptions, type ParseState, RowParser } from "./parse.ts";

/** Where reading of one log file stopped. */
export interface FileState {
  offset: number;
  size: number;
  mtimeMs: number;
  parse: ParseState;
}

export interface ReadResult {
  events: KantenEvent[];
  files: Record<string, FileState>;
  filesRead: number;
  malformedLines: number;
  /** Files or directories that could not be read. Any entry makes the run fail. */
  errors: string[];
  warnings: string[];
}

export interface ReadOptions extends ParseOptions {
  projectsDirs: string[];
  /** Previous positions, keyed by absolute path. */
  files: Record<string, FileState>;
  /** Files last modified before this time are not opened. */
  skipBeforeMs: number | null;
  keep: (e: KantenEvent) => boolean;
}

/**
 * Read every session log under the projects directories, continuing from where the last run stopped.
 * Subagent logs live in subdirectories, so the walk is recursive. A file that shrank is read again
 * from the start; event ids keep the result free of duplicates. A last line without a newline may
 * still be being written, so it is left for the next run.
 */
export async function readClaudeCode(opts: ReadOptions): Promise<ReadResult> {
  const result: ReadResult = {
    events: [],
    files: { ...opts.files },
    filesRead: 0,
    malformedLines: 0,
    errors: [],
    warnings: [],
  };
  const found: { dir: string; file: string }[] = [];
  let dirsFound = 0;
  for (const dir of opts.projectsDirs) {
    try {
      if (!statSync(dir).isDirectory()) throw new Error("not a directory");
      dirsFound++;
      for (const file of walk(dir)) found.push({ dir, file });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") result.warnings.push(`log directory not found: ${dir}`);
      else result.errors.push(`${dir}: ${(err as Error).message}`);
    }
  }
  if (dirsFound === 0 && result.errors.length === 0) {
    result.errors.push(`no Claude Code log directory found (looked in ${opts.projectsDirs.join(", ")})`);
  }

  for (const { dir, file } of found.sort((a, b) => a.file.localeCompare(b.file))) {
    try {
      await readFile(dir, file, opts, result);
    } catch (err) {
      result.errors.push(`${file}: ${(err as Error).message}`);
    }
  }
  return result;
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield p;
  }
}

async function readFile(dir: string, file: string, opts: ReadOptions, result: ReadResult): Promise<void> {
  const st = statSync(file);
  let prev = result.files[file];
  if (prev && prev.offset === st.size && prev.mtimeMs === st.mtimeMs) return;
  if (opts.skipBeforeMs !== null && st.mtimeMs < opts.skipBeforeMs) return;
  if (prev && st.size < prev.offset) prev = undefined;

  const start = prev?.offset ?? 0;
  const length = st.size - start;
  const buf = Buffer.alloc(length);
  const fd = openSync(file, "r");
  try {
    let got = 0;
    while (got < length) {
      const n = readSync(fd, buf, got, length - got, start + got);
      if (n === 0) break;
      got += n;
    }
  } finally {
    closeSync(fd);
  }

  const end = buf.lastIndexOf(0x0a);
  const parser = new RowParser(opts, prev?.parse);
  const rel = relative(dir, file);
  let lineStart = 0;
  while (end >= 0 && lineStart <= end) {
    const nl = buf.indexOf(0x0a, lineStart);
    const line = buf.toString("utf8", lineStart, nl);
    const offset = start + lineStart;
    lineStart = nl + 1;
    if (line.trim() === "") continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      result.malformedLines++;
      continue;
    }
    if (typeof row !== "object" || row === null || Array.isArray(row)) continue;
    const event = await parser.parse(row as Record<string, unknown>, `${rel}#${offset}`);
    if (event && opts.keep(event)) result.events.push(event);
  }

  result.filesRead++;
  result.files[file] = {
    offset: start + end + 1,
    size: st.size,
    mtimeMs: st.mtimeMs,
    parse: parser.state,
  };
}
