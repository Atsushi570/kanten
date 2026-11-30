import { closeSync, type Dirent, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { KantenEvent } from "../events.ts";

/** Where reading of one log file stopped, and what the parser needs to go on from there. */
export interface FileState<P> {
  offset: number;
  size: number;
  mtimeMs: number;
  parse: P;
}

export interface ReadResult<P> {
  events: KantenEvent[];
  files: Record<string, FileState<P>>;
  filesRead: number;
  malformedLines: number;
  /** Files or directories that could not be read. Any entry makes the run fail. */
  errors: string[];
}

type Parsed = KantenEvent | KantenEvent[] | null;

/** Turns the rows of one file into events. A new one is made for each file read, from the state the last read left. */
export interface LineParser<P> {
  parse(row: Record<string, unknown>, fallbackId: string): Parsed | Promise<Parsed>;
  readonly state: P;
}

export interface ReadJsonlOptions<P> {
  dirs: string[];
  /** Previous positions, keyed by absolute path. */
  files: Record<string, FileState<P>>;
  parser: (state: P | undefined) => LineParser<P>;
  keep: (e: KantenEvent) => boolean;
}

/**
 * Read every `.jsonl` file under the directories, continuing from where the last run stopped.
 * The walk is recursive. A file that shrank is read again from the start; event ids keep the result
 * free of duplicates. A last line without a newline may still be being written, so it is left for
 * the next run.
 */
export async function readJsonlDirs<P>(opts: ReadJsonlOptions<P>): Promise<ReadResult<P>> {
  const result: ReadResult<P> = { events: [], files: { ...opts.files }, filesRead: 0, malformedLines: 0, errors: [] };
  const found: { dir: string; file: string }[] = [];
  // A missing directory fails the run: its logs would otherwise be left out without anyone noticing.
  // The other directories are still read.
  for (const dir of opts.dirs) {
    try {
      if (!statSync(dir).isDirectory()) throw new Error("not a directory");
      for (const file of walk(dir, result.errors)) found.push({ dir, file });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      result.errors.push(code === "ENOENT" ? `log directory not found: ${dir}` : `${dir}: ${(err as Error).message}`);
    }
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

/** A subdirectory that cannot be listed is recorded in `errors`; its siblings are still walked. */
function* walk(dir: string, errors: string[]): Generator<string> {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    errors.push(`${dir}: ${(err as Error).message}`);
    return;
  }
  for (const entry of entries) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p, errors);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield p;
  }
}

async function readFile<P>(dir: string, file: string, opts: ReadJsonlOptions<P>, result: ReadResult<P>): Promise<void> {
  const st = statSync(file);
  let prev = result.files[file];
  if (prev && prev.offset === st.size && prev.mtimeMs === st.mtimeMs) return;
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
  const parser = opts.parser(prev?.parse);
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
    const parsed = await parser.parse(row as Record<string, unknown>, `${rel}#${offset}`);
    for (const event of parsed === null ? [] : Array.isArray(parsed) ? parsed : [parsed]) {
      if (opts.keep(event)) result.events.push(event);
    }
  }

  result.filesRead++;
  result.files[file] = { offset: start + end + 1, size: st.size, mtimeMs: st.mtimeMs, parse: parser.state };
}
