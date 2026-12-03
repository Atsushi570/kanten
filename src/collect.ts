import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  aggregateDay,
  DAILY_SCHEMA_VERSION,
  type Daily,
  type OutcomeSource,
  outcomeKey,
  SessionStarters,
  type Starter,
  sessionKey,
} from "./aggregate/daily.ts";
import type { Classifier } from "./classify/index.ts";
import { KeywordClassifier } from "./classify/keywords.ts";
import { type Config, DEFAULT_INJECTED_PROMPTS, excludeMatcher } from "./config.ts";
import type { KantenEvent, OutcomeEvent, RateLimitsEvent } from "./events.ts";
import { appendCodexLimitSamples, type LimitSample } from "./limits.ts";
import { loadPricing } from "./pricing/index.ts";
import { type FileState, readClaudeCode } from "./sources/claude-code/read.ts";
import { type CodexFileState, readCodex } from "./sources/codex/read.ts";
import { type RunCommand, runCommand } from "./sources/command.ts";
import { collectGithub } from "./sources/github/index.ts";
import { collectOrca, type OrcaState } from "./sources/orca/index.ts";
import { addDays, localDateHour } from "./time.ts";

const STATE_VERSION = 1;

interface State {
  version: number;
  /** What the daily files are made with. A change writes them all again from the events kept. */
  fingerprint: string;
  sources: {
    "claude-code": { files: Record<string, FileState> };
    codex?: { files: Record<string, CodexFileState> };
    /**
     * The UTC date of the last run that read GitHub without an error, and the repositories it was
     * asked about. When those change, the search starts over.
     */
    github?: { fetchedThrough?: string; scope?: string };
    orca?: OrcaState;
  };
  /** The outcome sources enabled at the last run. When they change, every day with outcomes is written again. */
  outcomeSources?: OutcomeSource[];
  lastRun?: { at: string; sources: Record<string, SourceRun> };
}

interface SourceRun {
  ok: boolean;
  errors: string[];
  newEvents: number;
  filesRead?: number;
  malformedLines?: number;
}

export interface CollectOptions {
  /** Write every daily file again from the events kept. */
  rebuild?: boolean;
  /** Replaces the keyword classifier built from `config.classify`, for example with one that asks an LLM. */
  classifier?: Classifier;
  warn?: (msg: string) => void;
  fetchImpl?: typeof fetch;
  /** Runs `gh` and `orca`. Tests pass a fake. */
  runCommand?: RunCommand;
  now?: () => Date;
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
  const classifier = opts.classifier ?? new KeywordClassifier(config.classify);
  const fingerprint = fingerprintOf(config);

  const state: State = readState(statePath) ?? {
    version: STATE_VERSION,
    fingerprint,
    sources: { "claude-code": { files: {} } },
  };
  // The events are kept: agents delete their old logs, so what was read from them cannot be read again.
  const rebuilt = opts.rebuild === true || state.fingerprint !== fingerprint;
  if (rebuilt && !opts.rebuild) warn("settings changed since the last run; writing every daily file again");
  state.fingerprint = fingerprint;

  const now = opts.now?.() ?? new Date();
  const run = opts.runCommand ?? runCommand;
  const isExcluded = excludeMatcher(config.excludeProjects);
  const tz = config.timezone;
  const since = config.since;
  const cc = config.claudeCode;
  const keepFrom = since === null ? null : addDays(since, -1);
  // The day before `since` is kept too, so that a subagent's copy on the first day can find its parent.
  const inRange = (ts: string) => keepFrom === null || localDateHour(ts, tz).date >= keepFrom;
  const isBot = excludeMatcher(config.botProjects);
  // A session that started before `since` still has to be known by who started it.
  const early = new SessionStarters(isBot);
  const keep = (e: KantenEvent) => {
    if (isExcluded(e.project)) return false;
    if (inRange(e.ts)) return true;
    if (e.type !== "rate-limits") early.add(e);
    return false;
  };
  const runs: Record<string, SourceRun> = {};
  const logEvents: KantenEvent[] = [];
  let filesRead = 0;
  let malformedLines = 0;

  const read = await readClaudeCode({
    projectsDirs: cc.projectsDirs,
    files: state.sources["claude-code"].files,
    injectedPrompts: [...(cc.useDefaultInjectedPrompts ? DEFAULT_INJECTED_PROMPTS : []), ...cc.injectedPrompts],
    ignoredPrefixes: cc.ignoredPrefixes,
    countSdkPrompts: cc.countSdkPrompts,
    classifier,
    keep,
  });
  state.sources["claude-code"].files = read.files;
  runs["claude-code"] = {
    ok: read.errors.length === 0,
    errors: read.errors,
    filesRead: read.filesRead,
    newEvents: read.events.length,
    malformedLines: read.malformedLines,
  };
  logEvents.push(...read.events);
  filesRead += read.filesRead;
  malformedLines += read.malformedLines;

  if (config.codex.enabled) {
    const cx = config.codex;
    const codex = await readCodex({
      sessionsDirs: cx.sessionsDirs,
      files: state.sources.codex?.files ?? {},
      injectedPrompts: [...(cx.useDefaultInjectedPrompts ? DEFAULT_INJECTED_PROMPTS : []), ...cx.injectedPrompts],
      keep,
    });
    state.sources.codex = { files: codex.files };
    runs.codex = {
      ok: codex.errors.length === 0,
      errors: codex.errors,
      filesRead: codex.filesRead,
      newEvents: codex.events.length,
      malformedLines: codex.malformedLines,
    };
    logEvents.push(...codex.events);
    filesRead += codex.filesRead;
    malformedLines += codex.malformedLines;
  }
  if (malformedLines > 0) warn(`skipped ${malformedLines} lines that were not valid JSON`);
  const newEvents = logEvents.filter((e) => e.type !== "rate-limits");
  // Before the new events are written: what they change about sessions that were already there.
  const sessions = startersWith(dataDir, [...early.deciding(), ...newEvents], isBot, tz);
  appendEvents(dataDir, newEvents);
  appendSessionStarts(dataDir, early.deciding());
  appendCodexLimitSamples(
    dataDir,
    logEvents.filter((e): e is RateLimitsEvent => e.type === "rate-limits").map(limitSample),
  );

  const outcomes: OutcomeEvent[] = [];
  const outcomeSources: OutcomeSource[] = [];
  const ghScope = JSON.stringify({ repos: config.github.repos, excludeRepos: config.github.excludeRepos });
  // Merges already written are filtered by the repositories when counted, so every day with outcomes is redone.
  let rewriteOutcomeDays = rebuilt;
  if (config.github.enabled) {
    outcomeSources.push("github");
    const today = now.toISOString().slice(0, 10);
    const scopeChanged = state.sources.github !== undefined && state.sources.github.scope !== ghScope;
    if (scopeChanged) rewriteOutcomeDays = true;
    const last = scopeChanged ? undefined : state.sources.github?.fetchedThrough;
    // Two days back from the last run, for merges that GitHub's search shows late.
    const from = last ? addDays(last, -2) : (keepFrom ?? addDays(today, -config.github.lookbackDays));
    const errors: string[] = [];
    let events: OutcomeEvent[] = [];
    try {
      const gh = await collectGithub({ run, ...config.github, from });
      events = gh.events.filter((e) => inRange(e.ts));
      errors.push(...gh.errors);
    } catch (err) {
      errors.push((err as Error).message);
    }
    const fetchedThrough = errors.length === 0 ? today : last;
    state.sources.github = { ...(fetchedThrough ? { fetchedThrough } : {}), scope: ghScope };
    runs.github = { ok: errors.length === 0, errors, newEvents: events.length };
    outcomes.push(...events);
  }
  if (config.orca.enabled) {
    outcomeSources.push("orca");
    const orca = await collectOrca({
      run,
      command: config.orca.command,
      completedStatuses: config.orca.completedStatuses,
      isExcluded,
      previous: state.sources.orca ?? null,
      now,
    });
    state.sources.orca = orca.state;
    const events = orca.events.filter((e) => inRange(e.ts));
    runs.orca = { ok: orca.errors.length === 0, errors: orca.errors, newEvents: events.length };
    outcomes.push(...events);
  }
  const newOutcomes = appendOutcomes(dataDir, outcomes);
  if (JSON.stringify(state.outcomeSources ?? []) !== JSON.stringify(outcomeSources)) rewriteOutcomeDays = true;
  state.outcomeSources = outcomeSources;

  const days = [
    ...new Set([
      ...(rebuilt ? storedDays(dataDir, tz) : affectedDays(dataDir, logEvents, tz)),
      ...sessions.changedDays,
      // After a rebuild, days that have only outcomes have to be written again too.
      ...(rewriteOutcomeDays ? allOutcomes(dataDir) : newOutcomes).map((e) => localDateHour(e.ts, tz).date),
    ]),
  ]
    .sort()
    // A daily file from before a later `since` is written again too, not left as it was.
    .filter((d) => since === null || d >= since || (rebuilt && existsSync(dailyFile(dataDir, d))));
  if (days.length > 0) {
    const pricing = config.pricing.enabled
      ? await loadPricing({
          fetch: config.pricing.fetch,
          dataDir,
          warn,
          ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        })
      : null;
    mkdirSync(join(dataDir, "daily"), { recursive: true });
    for (const day of days) {
      const around = [addDays(day, -1), day, addDays(day, 1)];
      const events = around.flatMap((d) => readJsonl<KantenEvent>(eventsFile(dataDir, d)));
      if (cannotRemake(dataDir, day, tz, events)) {
        warn(`${day}: kept the daily file as it was: the events it was made from are gone`);
        continue;
      }
      const daily = aggregateDay(
        day,
        events,
        {
          timezone: tz,
          awayThresholdMinutes: config.awayThresholdMinutes,
          pricing,
          isExcluded,
          starters: sessions.starters,
          outcomeSources,
          includeRepo: repoFilter(config.github.repos, config.github.excludeRepos),
        },
        around.flatMap((d) => readJsonl<OutcomeEvent>(outcomesFile(dataDir, d))),
      );
      writeAtomic(dailyFile(dataDir, day), `${JSON.stringify(daily, null, 2)}\n`);
    }
  }

  const ok = Object.values(runs).every((r) => r.ok);
  state.lastRun = { at: now.toISOString(), sources: runs };
  mkdirSync(dataDir, { recursive: true });
  writeAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);

  return {
    ok,
    rebuilt,
    filesRead,
    newEvents: logEvents.length + newOutcomes.length,
    days,
    malformedLines,
    errors: Object.entries(runs).flatMap(([name, r]) => r.errors.map((e) => `${name}: ${e}`)),
  };
}

/**
 * Every local day with an event, and the days written in another time zone: their events may all be on the next
 * day now.
 */
function storedDays(dataDir: string, tz: string): string[] {
  const days = new Set<string>();
  eachStoredEvent(dataDir, (e) => days.add(localDateHour(e.ts, tz).date));
  for (const day of dailyDates(dataDir)) if (readDaily(dataDir, day)?.timezone !== tz) days.add(day);
  return [...days];
}

/**
 * Whether the daily file there is would lose counts that cannot be made again: it counted sessions, and no event
 * of its day, by the time zone it was written in or the one now, is kept.
 */
function cannotRemake(dataDir: string, day: string, tz: string, around: KantenEvent[]): boolean {
  const has = (zone: string) => around.some((e) => localDateHour(e.ts, zone).date === day);
  if (!existsSync(dailyFile(dataDir, day)) || has(tz)) return false;
  const old = readDaily(dataDir, day);
  if (old?.totals?.sessions === 0) return false;
  // A file without a time zone is damaged, and may hold counts too.
  return old?.timezone === undefined || !has(old.timezone);
}

function readDaily(dataDir: string, day: string): Daily | null {
  try {
    return JSON.parse(readFileSync(dailyFile(dataDir, day), "utf8")) as Daily;
  } catch {
    return null;
  }
}

/**
 * The local days whose daily data the new events change: their own days, and the days of earlier
 * responses with the same message id. Those can be a subagent's copy of a response whose parent row
 * arrives only now, on the other side of midnight; the copy's day has to drop it.
 */
function affectedDays(dataDir: string, events: KantenEvent[], tz: string): string[] {
  const days = new Set(events.filter((e) => e.type !== "rate-limits").map((e) => localDateHour(e.ts, tz).date));
  const messageIds = new Set<string>();
  const utcDays = new Set<string>();
  for (const e of events) {
    if (e.type !== "response") continue;
    messageIds.add(e.messageId);
    const utc = new Date(e.ts).toISOString().slice(0, 10);
    for (const d of [addDays(utc, -1), utc, addDays(utc, 1)]) utcDays.add(d);
  }
  for (const d of utcDays) {
    for (const e of readJsonl<KantenEvent>(eventsFile(dataDir, d))) {
      if (e.type === "response" && messageIds.has(e.messageId)) days.add(localDateHour(e.ts, tz).date);
    }
  }
  return [...days].sort();
}

/**
 * Who started each session, from every event kept and the new ones, as a session can start long before the day
 * it is counted on. `changedDays` are the days of the sessions whose starter the new events change, such as a
 * session whose earlier rows could only be read now.
 */
function startersWith(
  dataDir: string,
  newEvents: KantenEvent[],
  isBot: (project: string) => boolean,
  tz: string,
): { starters: Map<string, Starter>; changedDays: string[] } {
  const all = new SessionStarters(isBot);
  for (const e of readJsonl<KantenEvent>(sessionStartsFile(dataDir))) all.add(e);
  eachStoredEvent(dataDir, (e) => all.add(e));
  const before = all.result();
  for (const e of newEvents) all.add(e);
  const starters = all.result();
  const changed = new Set([...before].filter(([key, s]) => starters.get(key) !== s).map(([key]) => key));
  const days = new Set<string>();
  if (changed.size > 0) {
    eachStoredEvent(dataDir, (e) => {
      if (changed.has(sessionKey(e))) days.add(localDateHour(e.ts, tz).date);
    });
  }
  return { starters, changedDays: [...days] };
}

/** One file at a time, so that the events of every day are not held at once. */
function eachStoredEvent(dataDir: string, f: (e: KantenEvent) => void): void {
  for (const file of jsonlFiles(join(dataDir, "events"))) readJsonl<KantenEvent>(file).forEach(f);
}

/** Only what turns events into daily files. The settings of how logs are read apply to rows not read yet. */
function fingerprintOf(config: Config): string {
  const { timezone, awayThresholdMinutes, excludeProjects, botProjects, pricing } = config;
  return createHash("sha256")
    .update(
      JSON.stringify([
        DAILY_SCHEMA_VERSION,
        timezone,
        awayThresholdMinutes,
        excludeProjects,
        botProjects,
        pricing.enabled,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
}

/** What is kept of a reading: no session and no working directory, as they are not needed to show it. */
function limitSample(e: RateLimitsEvent): LimitSample {
  return { id: e.id, ts: e.ts, source: "codex", fiveHour: e.fiveHour, sevenDay: e.sevenDay };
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

function dailyDates(dataDir: string): string[] {
  const dir = join(dataDir, "daily");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => /^(\d{4}-\d{2}-\d{2})\.json$/.exec(f)?.[1] ?? []);
}

function dailyFile(dataDir: string, date: string): string {
  return join(dataDir, "daily", `${date}.json`);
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

/** The events from before `since` that tell who started a session. They are not counted on any day. */
function sessionStartsFile(dataDir: string): string {
  return join(dataDir, "session-starts.jsonl");
}

function appendSessionStarts(dataDir: string, events: KantenEvent[]): void {
  if (events.length === 0) return;
  mkdirSync(dataDir, { recursive: true });
  appendFileSync(sessionStartsFile(dataDir), events.map((e) => `${JSON.stringify(e)}\n`).join(""));
}

function repoFilter(repos: string[], excludeRepos: string[]): (repo: string) => boolean {
  const lower = (list: string[]) => new Set(list.map((r) => r.toLowerCase()));
  const only = lower(repos);
  const excluded = lower(excludeRepos);
  return (repo) => {
    const r = repo.toLowerCase();
    return (only.size === 0 || only.has(r)) && !excluded.has(r);
  };
}

function outcomesFile(dataDir: string, utcDate: string): string {
  return join(dataDir, "outcomes", `${utcDate}.jsonl`);
}

/**
 * Append the outcomes that differ from the last line for the same outcome in their day's file, and
 * return those. A merge read again with the same content is not written twice; one whose content
 * changed is, and the later line wins.
 */
function appendOutcomes(dataDir: string, events: OutcomeEvent[]): OutcomeEvent[] {
  const added: OutcomeEvent[] = [];
  const byDay = new Map<string, OutcomeEvent[]>();
  for (const e of events) {
    const day = new Date(e.ts).toISOString().slice(0, 10);
    byDay.set(day, [...(byDay.get(day) ?? []), e]);
  }
  for (const [day, list] of byDay) {
    const file = outcomesFile(dataDir, day);
    const last = new Map(readJsonl<OutcomeEvent>(file).map((e) => [outcomeKey(e), JSON.stringify(e)]));
    const lines: string[] = [];
    for (const e of list) {
      const line = JSON.stringify(e);
      if (last.get(outcomeKey(e)) === line) continue;
      last.set(outcomeKey(e), line);
      lines.push(line);
    }
    if (lines.length === 0) continue;
    mkdirSync(join(dataDir, "outcomes"), { recursive: true });
    appendFileSync(file, `${lines.join("\n")}\n`);
    for (const l of lines) added.push(JSON.parse(l) as OutcomeEvent);
  }
  return added;
}

function allOutcomes(dataDir: string): OutcomeEvent[] {
  return jsonlFiles(join(dataDir, "outcomes")).flatMap((f) => readJsonl<OutcomeEvent>(f));
}

/** The paths of the JSONL files of a directory. A missing directory has none. */
function jsonlFiles(dir: string): string[] {
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return files.filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f));
}

function readJsonl<T>(file: string): T[] {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return raw
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as T);
}

function writeAtomic(path: string, content: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}
