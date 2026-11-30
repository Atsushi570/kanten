import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aggregateDay } from "./aggregate/daily.ts";
import type { Classifier } from "./classify/index.ts";
import { KeywordClassifier } from "./classify/keywords.ts";
import { type Config, DEFAULT_INJECTED_PROMPTS, excludeMatcher } from "./config.ts";
import type { KantenEvent } from "./events.ts";
import { loadPricing } from "./pricing/index.ts";
import { type FileState, readClaudeCode } from "./sources/claude-code/read.ts";
import { addDays, localDateHour } from "./time.ts";

const STATE_VERSION = 1;

interface State {
  version: number;
  /** Settings that change what is read or how it is counted. A change rebuilds everything. */
  fingerprint: string;
  sources: { "claude-code": { files: Record<string, FileState> } };
  lastRun?: {
    at: string;
    sources: Record<
      string,
      { ok: boolean; errors: string[]; filesRead: number; newEvents: number; malformedLines: number }
    >;
  };
}

export interface CollectOptions {
  rebuild?: boolean;
  /** Replaces the keyword classifier built from `config.classify`, for example with one that asks an LLM. */
  classifier?: Classifier;
  /** Changes when the classifier's settings change, so that a new classifier triggers a rebuild. */
  classifierFingerprint?: string;
  warn?: (msg: string) => void;
  fetchImpl?: typeof fetch;
}

export interface CollectResult {
  ok: boolean;
  rebuilt: boolean;
  filesRead: number;
  newEvents: number;
  days: string[];
  malformedLines: number;
  errors: string[];
}

/**
 * Read new log lines, keep their events, and rewrite the daily files of the days they touch.
 * Events are stored per UTC day so that a day in any time zone can be rebuilt from three files.
 * A source that fails makes the result not ok; what the other files gave is still written.
 */
export async function collect(config: Config, opts: CollectOptions = {}): Promise<CollectResult> {
  const warn = opts.warn ?? (() => {});
  const dataDir = config.dataDir;
  const statePath = join(dataDir, "state.json");
  const keywords = opts.classifier ? null : new KeywordClassifier(config.classify);
  const classifier = opts.classifier ?? (keywords as KeywordClassifier);
  const fingerprint = fingerprintOf(config, keywords?.fingerprint ?? opts.classifierFingerprint ?? "custom");

  let state = readState(statePath);
  let rebuilt = false;
  if (opts.rebuild || (state !== null && state.fingerprint !== fingerprint)) {
    if (!opts.rebuild) warn("settings changed since the last run; reading every log again");
    rmSync(join(dataDir, "events"), { recursive: true, force: true });
    rmSync(join(dataDir, "daily"), { recursive: true, force: true });
    state = null;
    rebuilt = true;
  }
  state ??= { version: STATE_VERSION, fingerprint, sources: { "claude-code": { files: {} } } };

  const isExcluded = excludeMatcher(config.excludeProjects);
  const tz = config.timezone;
  const since = config.since;
  const cc = config.claudeCode;
  const keepFrom = since === null ? null : addDays(since, -1);
  const read = await readClaudeCode({
    projectsDirs: cc.projectsDirs,
    files: state.sources["claude-code"].files,
    injectedPrompts: [...(cc.useDefaultInjectedPrompts ? DEFAULT_INJECTED_PROMPTS : []), ...cc.injectedPrompts],
    ignoredPrefixes: cc.ignoredPrefixes,
    countSdkPrompts: cc.countSdkPrompts,
    classifier,
    // The day before `since` is kept too, so that a subagent's copy on the first day can find its parent.
    keep: (e) => !isExcluded(e.project) && (keepFrom === null || localDateHour(e.ts, tz).date >= keepFrom),
  });
  if (read.malformedLines > 0) warn(`skipped ${read.malformedLines} lines that were not valid JSON`);

  appendEvents(dataDir, read.events);

  const days = affectedDays(dataDir, read.events, tz).filter((d) => since === null || d >= since);
  if (days.length > 0) {
    const pricing = await loadPricing({
      fetch: config.pricing.fetch,
      dataDir,
      warn,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
    mkdirSync(join(dataDir, "daily"), { recursive: true });
    for (const day of days) {
      const events = [addDays(day, -1), day, addDays(day, 1)].flatMap((d) => readEvents(dataDir, d));
      const daily = aggregateDay(day, events, {
        timezone: tz,
        awayThresholdMinutes: config.awayThresholdMinutes,
        pricing,
        isExcluded,
      });
      writeAtomic(join(dataDir, "daily", `${day}.json`), `${JSON.stringify(daily, null, 2)}\n`);
    }
  }

  const ok = read.errors.length === 0;
  state.sources["claude-code"].files = read.files;
  state.lastRun = {
    at: new Date().toISOString(),
    sources: {
      "claude-code": {
        ok,
        errors: read.errors,
        filesRead: read.filesRead,
        newEvents: read.events.length,
        malformedLines: read.malformedLines,
      },
    },
  };
  mkdirSync(dataDir, { recursive: true });
  writeAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);

  return {
    ok,
    rebuilt,
    filesRead: read.filesRead,
    newEvents: read.events.length,
    days,
    malformedLines: read.malformedLines,
    errors: read.errors.map((e) => `claude-code: ${e}`),
  };
}

/**
 * The local days whose daily data the new events change: their own days, and the days of earlier
 * responses with the same message id. Those can be a subagent's copy of a response whose parent row
 * arrives only now, on the other side of midnight; the copy's day has to drop it.
 */
function affectedDays(dataDir: string, events: KantenEvent[], tz: string): string[] {
  const days = new Set(events.map((e) => localDateHour(e.ts, tz).date));
  const messageIds = new Set<string>();
  const utcDays = new Set<string>();
  for (const e of events) {
    if (e.type !== "response") continue;
    messageIds.add(e.messageId);
    const utc = new Date(e.ts).toISOString().slice(0, 10);
    for (const d of [addDays(utc, -1), utc, addDays(utc, 1)]) utcDays.add(d);
  }
  for (const d of utcDays) {
    for (const e of readEvents(dataDir, d)) {
      if (e.type === "response" && messageIds.has(e.messageId)) days.add(localDateHour(e.ts, tz).date);
    }
  }
  return [...days].sort();
}

function fingerprintOf(config: Config, classifier: string): string {
  // The price table, the data place, the initiatives and the server settings do not change what is read or counted.
  const { pricing: _pricing, dataDir: _dataDir, initiatives: _initiatives, web: _web, ...rest } = config;
  return createHash("sha256")
    .update(JSON.stringify({ rest, classifier, defaults: DEFAULT_INJECTED_PROMPTS }))
    .digest("hex")
    .slice(0, 16);
}

function readState(path: string): State | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const state = JSON.parse(raw) as State;
  if (state.version !== STATE_VERSION) return null;
  return state;
}

function eventsFile(dataDir: string, utcDate: string): string {
  return join(dataDir, "events", `${utcDate}.jsonl`);
}

function appendEvents(dataDir: string, events: KantenEvent[]): void {
  const byDay = new Map<string, string[]>();
  for (const e of events) {
    const day = new Date(e.ts).toISOString().slice(0, 10);
    let lines = byDay.get(day);
    if (!lines) {
      lines = [];
      byDay.set(day, lines);
    }
    lines.push(JSON.stringify(e));
  }
  if (byDay.size > 0) mkdirSync(join(dataDir, "events"), { recursive: true });
  for (const [day, lines] of byDay) appendFileSync(eventsFile(dataDir, day), `${lines.join("\n")}\n`);
}

function readEvents(dataDir: string, utcDate: string): KantenEvent[] {
  let raw: string;
  try {
    raw = readFileSync(eventsFile(dataDir, utcDate), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return raw
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as KantenEvent);
}

function writeAtomic(path: string, content: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}
