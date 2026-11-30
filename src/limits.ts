import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionSource } from "./events.ts";

/**
 * How much of a plan's usage limit was used, as the agent reported it. Plans publish their limits only
 * as a share of a time window (5 hours and 7 days), not as a number of tokens.
 */
export interface LimitWindow {
  /** 0 to 100. */
  usedPercent: number;
  /** ISO 8601 in UTC. */
  resetsAt: string;
}

export interface LimitWindows {
  fiveHour: LimitWindow | null;
  sevenDay: LimitWindow | null;
}

/** One reading of the limits. A line of `limits/<source>/YYYY-MM-DD.jsonl`. */
export interface LimitSample extends LimitWindows {
  id: string;
  /** ISO 8601 in UTC: when the agent reported it. */
  ts: string;
  source: SessionSource;
}

export const WINDOW_MS = { fiveHour: 5 * 60 * 60_000, sevenDay: 7 * 24 * 60 * 60_000 } as const;

/** Whether two readings say the same thing, whenever they were taken. */
export function sameWindows(a: LimitWindows, b: LimitWindows): boolean {
  return JSON.stringify([a.fiveHour, a.sevenDay]) === JSON.stringify([b.fiveHour, b.sevenDay]);
}

/**
 * The limits in the JSON that Claude Code passes to a statusLine command on stdin:
 * `rate_limits.five_hour` and `rate_limits.seven_day`, each with `used_percentage` and `resets_at` (epoch
 * seconds). Null when neither is there, as before the first reply of a session or on a plan without them.
 */
export function claudeCodeLimits(input: unknown): LimitWindows | null {
  const limits = obj(obj(input)?.rate_limits);
  if (limits === null) return null;
  const fiveHour = limitWindow(obj(limits.five_hour)?.used_percentage, obj(limits.five_hour)?.resets_at);
  const sevenDay = limitWindow(obj(limits.seven_day)?.used_percentage, obj(limits.seven_day)?.resets_at);
  return fiveHour === null && sevenDay === null ? null : { fiveHour, sevenDay };
}

/**
 * The limits in a Codex `token_count` event: `rate_limits.primary` and `secondary`, each with
 * `used_percent`, `window_minutes` and `resets_at` (epoch seconds). A window is placed by its length, not
 * by its name. Limits of another kind than Codex's own (`limit_id` other than `codex`) are left out.
 */
export function codexLimits(rateLimits: unknown): LimitWindows | null {
  const limits = obj(rateLimits);
  if (limits === null) return null;
  if (limits.limit_id !== undefined && limits.limit_id !== null && limits.limit_id !== "codex") return null;
  const out: LimitWindows = { fiveHour: null, sevenDay: null };
  for (const key of ["primary", "secondary"]) {
    const w = obj(limits[key]);
    const minutes = w?.window_minutes;
    const slot = minutes === 300 ? "fiveHour" : minutes === 10_080 ? "sevenDay" : null;
    if (slot === null) continue;
    out[slot] = limitWindow(w?.used_percent, w?.resets_at);
  }
  return out.fiveHour === null && out.sevenDay === null ? null : out;
}

function limitWindow(used: unknown, resetsAt: unknown): LimitWindow | null {
  if (typeof used !== "number" || !Number.isFinite(used) || typeof resetsAt !== "number" || !Number.isFinite(resetsAt))
    return null;
  const at = new Date(resetsAt * 1000);
  if (Number.isNaN(at.getTime())) return null;
  return { usedPercent: Math.min(100, Math.max(0, used)), resetsAt: at.toISOString() };
}

const SOURCES: SessionSource[] = ["claude-code", "codex"];

/**
 * Each source has its own directory, so that reading Codex's logs again can remove its readings without
 * touching a file the status line may be appending Claude Code's readings to at the same moment.
 */
function limitsDir(dataDir: string, source: SessionSource): string {
  return join(dataDir, "limits", source);
}

export function limitsFile(dataDir: string, source: SessionSource, utcDate: string): string {
  return join(limitsDir(dataDir, source), `${utcDate}.jsonl`);
}

/**
 * Add Codex's readings and keep only those that differ from the reading before them, in time order across
 * every thread. The files from the earliest new reading's day on are written again; only `collect` writes
 * them, so nothing else can be appending to them meanwhile. A reading whose id is already kept is not added.
 */
export function writeCodexLimitSamples(dataDir: string, samples: LimitSample[]): void {
  if (samples.length === 0) return;
  const from = samples.map((s) => s.ts.slice(0, 10)).sort()[0] as string;
  const dir = limitsDir(dataDir, "codex");
  const names = limitFileNames(dataDir, "codex");
  const before = names.filter((n) => n.slice(0, 10) < from).at(-1);
  let last: LimitSample | undefined = before === undefined ? undefined : readSamples(join(dir, before)).at(-1);
  const rewritten = names.filter((n) => n.slice(0, 10) >= from);
  const byId = new Map<string, LimitSample>();
  for (const s of [...rewritten.flatMap((n) => readSamples(join(dir, n))), ...samples]) byId.set(s.id, s);
  const byDay = new Map<string, string[]>();
  for (const s of [...byId.values()].sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id))) {
    if (last !== undefined && sameWindows(last, s)) continue;
    last = s;
    const day = s.ts.slice(0, 10);
    byDay.set(day, [...(byDay.get(day) ?? []), JSON.stringify(s)]);
  }
  mkdirSync(dir, { recursive: true });
  for (const n of rewritten) if (!byDay.has(n.slice(0, 10))) rmSync(join(dir, n));
  for (const [day, lines] of byDay) {
    const file = limitsFile(dataDir, "codex", day);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${lines.join("\n")}\n`);
    renameSync(tmp, file);
  }
}

/**
 * Append a Claude Code reading, unless it says the same as the last Claude Code reading, on whatever day
 * that was. The status line is redrawn many times a minute, and the limits change far less often.
 */
export function recordClaudeCodeLimits(dataDir: string, windows: LimitWindows, now: Date): boolean {
  const ts = now.toISOString();
  const today = ts.slice(0, 10);
  const lastFile = limitFileNames(dataDir, "claude-code")
    .filter((name) => name.slice(0, 10) <= today)
    .at(-1);
  const last =
    lastFile === undefined ? undefined : readSamples(join(limitsDir(dataDir, "claude-code"), lastFile)).at(-1);
  if (last && sameWindows(last, windows)) return false;
  const sample: LimitSample = { id: `claude-code:limits:${ts}`, ts, source: "claude-code", ...windows };
  mkdirSync(limitsDir(dataDir, "claude-code"), { recursive: true });
  appendFileSync(limitsFile(dataDir, "claude-code", today), `${JSON.stringify(sample)}\n`);
  return true;
}

/** Remove the readings of one source, to write them again from its logs. Other sources' directories stay as they are. */
export function dropLimitSamples(dataDir: string, source: SessionSource): void {
  rmSync(limitsDir(dataDir, source), { recursive: true, force: true });
}

/** Readings from the UTC day `from` on (all when null), oldest first. Lines that cannot be read are skipped. */
export function readLimitSamples(dataDir: string, from: string | null): LimitSample[] {
  return SOURCES.flatMap((source) =>
    limitFileNames(dataDir, source)
      .filter((name) => from === null || name.slice(0, 10) >= from)
      .flatMap((name) => readSamples(join(limitsDir(dataDir, source), name)))
      .filter((s) => s.source === source),
  ).sort((a, b) => a.ts.localeCompare(b.ts));
}

function limitFileNames(dataDir: string, source: SessionSource): string[] {
  try {
    return readdirSync(limitsDir(dataDir, source))
      .filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

function readSamples(file: string): LimitSample[] {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return raw.split("\n").flatMap((l) => {
    const s = l === "" ? null : parseSample(l);
    return s === null ? [] : [s];
  });
}

/** A line written by kanten, checked so that a damaged line is skipped rather than breaking the screen. */
function parseSample(line: string): LimitSample | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  const o = obj(v);
  if (o === null || typeof o.id !== "string" || typeof o.ts !== "string" || Number.isNaN(Date.parse(o.ts))) return null;
  if (o.source !== "claude-code" && o.source !== "codex") return null;
  const win = (w: unknown): LimitWindow | null | undefined => {
    if (w === null) return null;
    const x = obj(w);
    if (x === null || typeof x.usedPercent !== "number" || typeof x.resetsAt !== "string") return undefined;
    if (Number.isNaN(Date.parse(x.resetsAt))) return undefined;
    return { usedPercent: x.usedPercent, resetsAt: x.resetsAt };
  };
  const fiveHour = win(o.fiveHour);
  const sevenDay = win(o.sevenDay);
  if (fiveHour === undefined || sevenDay === undefined) return null;
  return { id: o.id, ts: o.ts, source: o.source, fiveHour, sevenDay };
}

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
