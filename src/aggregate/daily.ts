import type { KantenEvent, OutcomeEvent, ResponseEvent, Usage } from "../events.ts";
import { costOf, type Pricing, type PricingSource } from "../pricing/index.ts";
import { localDateHour } from "../time.ts";

export const DAILY_SCHEMA_VERSION = 2;

/** Who started a session: a person, a tool ("auto"), or a bot, told by its working directory. */
export const STARTERS = ["human", "auto", "bot"] as const;
export type Starter = (typeof STARTERS)[number];

export interface Tokens extends Usage {
  total: number;
}

export interface Metrics {
  /** Sessions with at least one event on the day. */
  sessions: number;
  /** Messages people wrote. Prompts written by tools and excluded projects are not in it. */
  interventions: number;
  /** Times a person stopped the agent mid-work. Not part of `interventions`. */
  interrupts: number;
  /** Prompts that tools wrote into sessions (by the injected-prompt rules, or from the SDK). */
  injectedPrompts: number;
  byCategory: Record<string, number>;
  /** Interventions by the kind of work of their session, with their categories. */
  byWorkType: Record<string, { interventions: number; byCategory: Record<string, number> }>;
  /** Interventions by local hour, index 0 to 23. */
  byHour: number[];
  wait: {
    /** Interventions with a wait at or below the away threshold. The statistics below use these. */
    count: number;
    medianMs: number | null;
    p90Ms: number | null;
    /** Interventions whose wait was above the away threshold. */
    away: number;
    /** Interventions with no finished agent reply before them (the first message of a session, and so on). */
    noPriorReply: number;
  };
  /** API responses after merging duplicate rows, subagents included. */
  apiResponses: number;
  apiResponsesPerIntervention: number | null;
  /** Claude Code's turn_duration records: requests the agent worked on, and the time it spent. */
  agentTurns: { count: number; durationMs: number };
  tokens: Tokens;
  /** The agent's working time and the tokens, by who started the session they belong to. */
  byStarter: Record<Starter, { durationMs: number; tokens: Tokens }>;
  /** Estimated from the price table. Responses of models not in the table are left out. */
  costUsd: number;
  unpricedResponses: number;
}

export interface ModelMetrics {
  apiResponses: number;
  tokens: Tokens;
  costUsd: number;
  priced: boolean;
}

export interface Daily {
  schemaVersion: number;
  date: string;
  timezone: string;
  /** Null when the cost estimate is turned off (`pricing.enabled: false`); every cost is then 0. */
  pricingSource: PricingSource | null;
  totals: Metrics;
  /** Keyed by working directory. */
  projects: Record<string, Metrics>;
  /** Keyed by the log the events came from: "claude-code", "codex". */
  sources: Record<string, Metrics>;
  models: Record<string, ModelMetrics>;
  /** Only for the optional outcome sources that are enabled. */
  outcomes?: Outcomes;
}

export interface Outcomes {
  github?: {
    mergedPrs: number;
    /** Merged by a person, without auto-merge or a merge queue. */
    manualMerges: number;
    /** From the checks passing to the merge, for the pull requests where that could be found. */
    checkToMerge: { count: number; medianMs: number | null; p90Ms: number | null };
  };
  orca?: {
    /** The last snapshot taken on the day, or null if kanten did not run that day. */
    items: { total: number; byStatus: Record<string, number> } | null;
    itemsCompleted: number;
    automationRuns: { total: number; completed: number; byStatus: Record<string, number> };
  };
}

export type OutcomeSource = keyof Outcomes;

export interface AggregateOptions {
  timezone: string;
  awayThresholdMinutes: number;
  /** Null when the cost estimate is turned off. */
  pricing: Pricing | null;
  isExcluded: (project: string) => boolean;
  /** Who started each session, by `sessionKey`. It must have every session of `events`. */
  starters: ReadonlyMap<string, Starter>;
  /** Outcome sources that are enabled. Their section is written even on a day with nothing in it. */
  outcomeSources?: OutcomeSource[];
  /** GitHub repositories to count, as the config names them now. */
  includeRepo?: (repo: string) => boolean;
}

/** Session ids of different logs could be the same, so the key has the log in it. */
export function sessionKey(e: KantenEvent): string {
  return `${e.source ?? "claude-code"}:${e.sessionId}`;
}

/**
 * Decides who started each session from all of its events, in whatever order they are added. The working
 * directory of the first event tells a bot; otherwise the first prompt tells a person (`intervention`) from a
 * tool (`injected`). A session without a prompt, such as a Codex review thread, was started by a tool.
 * Copies of a row are not dropped here, so the result does not depend on which copy was read first.
 */
export class SessionStarters {
  readonly #sessions = new Map<string, { first: KantenEvent; prompt: KantenEvent | null }>();
  readonly #isBot: (project: string) => boolean;

  constructor(isBot: (project: string) => boolean) {
    this.#isBot = isBot;
  }

  add(e: KantenEvent): void {
    const key = sessionKey(e);
    const isPrompt = e.type === "intervention" || e.type === "injected";
    const s = this.#sessions.get(key);
    if (!s) {
      this.#sessions.set(key, { first: e, prompt: isPrompt ? e : null });
      return;
    }
    if (isBefore(e, s.first)) s.first = e;
    if (isPrompt && (s.prompt === null || isBefore(e, s.prompt))) s.prompt = e;
  }

  /** The events that decide: the first of each session, and its first prompt. */
  deciding(): KantenEvent[] {
    return [...this.#sessions.values()].flatMap(({ first, prompt }) =>
      prompt === null || prompt === first ? [first] : [first, prompt],
    );
  }

  result(): Map<string, Starter> {
    const starterOf = (first: KantenEvent, prompt: KantenEvent | null): Starter => {
      if (this.#isBot(first.project)) return "bot";
      return prompt?.type === "intervention" ? "human" : "auto";
    };
    return new Map([...this.#sessions].map(([key, s]) => [key, starterOf(s.first, s.prompt)]));
  }
}

/** The id settles rows of the same time, so that the order of reading does not matter. */
function isBefore(a: KantenEvent, b: KantenEvent): boolean {
  const d = Date.parse(a.ts) - Date.parse(b.ts);
  return d < 0 || (d === 0 && a.id < b.id);
}

/** Build the daily data for `date` from events of that day and around it. Duplicates are dropped here. */
export function aggregateDay(
  date: string,
  events: KantenEvent[],
  opts: AggregateOptions,
  outcomeEvents: OutcomeEvent[] = [],
): Daily {
  const ofDay = dedupe(events).filter(
    (e) => !opts.isExcluded(e.project) && localDateHour(e.ts, opts.timezone).date === date,
  );
  const awayMs = opts.awayThresholdMinutes * 60_000;

  const totals = new Builder();
  const projects = new Map<string, Builder>();
  const sources = new Map<string, Builder>();
  const models = new Map<string, ModelMetrics>();
  const builderFor = (map: Map<string, Builder>, key: string) => {
    let b = map.get(key);
    if (!b) {
      b = new Builder();
      map.set(key, b);
    }
    return b;
  };

  for (const e of ofDay) {
    const source = e.source ?? "claude-code";
    const targets = [totals, builderFor(projects, e.project), builderFor(sources, source)];
    const session = sessionKey(e);
    const starter = opts.starters.get(session);
    if (starter === undefined) throw new Error(`no starter for session ${session}`);
    for (const b of targets) b.sessions.add(session);
    switch (e.type) {
      case "intervention": {
        const hour = localDateHour(e.ts, opts.timezone).hour;
        for (const b of targets) b.intervention(e.category, e.workType, hour, e.waitMs, awayMs);
        break;
      }
      case "injected":
        for (const b of targets) b.m.injectedPrompts++;
        break;
      case "interrupt":
        for (const b of targets) b.m.interrupts++;
        break;
      case "turn":
        for (const b of targets) {
          b.m.agentTurns.count++;
          b.m.agentTurns.durationMs += e.durationMs;
          b.m.byStarter[starter].durationMs += e.durationMs;
        }
        break;
      case "response": {
        const cost = opts.pricing === null ? 0 : costOf(opts.pricing.table, e.model, e.usage, e.speed);
        for (const b of targets) b.response(e, cost, starter);
        let mm = models.get(e.model);
        if (!mm) {
          mm = { apiResponses: 0, tokens: emptyTokens(), costUsd: 0, priced: opts.pricing !== null && cost !== null };
          models.set(e.model, mm);
        }
        mm.apiResponses++;
        addTokens(mm.tokens, e.usage);
        mm.costUsd += cost ?? 0;
        break;
      }
    }
  }

  const finishAll = (map: Map<string, Builder>) =>
    Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)).map(([k, b]) => [k, b.finish()]));
  const daily: Daily = {
    schemaVersion: DAILY_SCHEMA_VERSION,
    date,
    timezone: opts.timezone,
    pricingSource: opts.pricing?.source ?? null,
    totals: totals.finish(),
    projects: finishAll(projects),
    sources: finishAll(sources),
    models: Object.fromEntries(
      [...models].sort(([a], [b]) => a.localeCompare(b)).map(([k, m]) => [k, { ...m, costUsd: round(m.costUsd) }]),
    ),
  };
  const enabled = opts.outcomeSources ?? [];
  if (enabled.length > 0) {
    const ofDayOutcomes = latestById(outcomeEvents).filter((e) => localDateHour(e.ts, opts.timezone).date === date);
    const includeRepo = opts.includeRepo ?? (() => true);
    daily.outcomes = aggregateOutcomes(
      ofDayOutcomes.filter((e) => e.type !== "merge" || includeRepo(e.repo)),
      enabled,
    );
  }
  return daily;
}

/** Lines with the same key are one outcome; the later line wins. An automation run is keyed by the run. */
export function outcomeKey(e: OutcomeEvent): string {
  return e.type === "automation-run" ? `run:${e.runId}` : e.id;
}

function latestById(events: OutcomeEvent[]): OutcomeEvent[] {
  const byKey = new Map<string, OutcomeEvent>();
  for (const e of events) byKey.set(outcomeKey(e), e);
  return [...byKey.values()];
}

function aggregateOutcomes(events: OutcomeEvent[], enabled: OutcomeSource[]): Outcomes {
  const out: Outcomes = {};
  if (enabled.includes("github")) {
    const merges = events.filter((e) => e.type === "merge");
    const waits = merges.flatMap((e) => (e.checkToMergeMs === null ? [] : [e.checkToMergeMs])).sort((a, b) => a - b);
    out.github = {
      mergedPrs: merges.length,
      manualMerges: merges.filter((e) => e.manual).length,
      checkToMerge: { count: waits.length, medianMs: percentile(waits, 0.5), p90Ms: percentile(waits, 0.9) },
    };
  }
  if (enabled.includes("orca")) {
    const snapshot = events
      .filter((e) => e.type === "items-snapshot")
      .sort((a, b) => a.ts.localeCompare(b.ts))
      .at(-1);
    const runs = events.filter((e) => e.type === "automation-run");
    const byStatus: Record<string, number> = {};
    for (const r of runs) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    out.orca = {
      items: snapshot ? { total: snapshot.total, byStatus: snapshot.byStatus } : null,
      itemsCompleted: events.filter((e) => e.type === "item-completed").length,
      automationRuns: {
        total: runs.length,
        completed: byStatus.completed ?? 0,
        byStatus: Object.fromEntries(Object.entries(byStatus).sort(([a], [b]) => a.localeCompare(b))),
      },
    };
  }
  return out;
}

/**
 * Drop events read more than once, and the copies a subagent's log makes of its parent's responses:
 * same message id with another request id (ccusage issue #913). The parent's row wins when it exists.
 */
export function dedupe(events: KantenEvent[]): KantenEvent[] {
  const byId = new Map<string, KantenEvent>();
  for (const e of events) {
    const kept = byId.get(e.id);
    // Whatever order the rows were read in, the parent's row wins over a subagent's copy.
    if (!kept || (isSidechainResponse(kept) && e.type === "response" && !e.sidechain)) byId.set(e.id, e);
  }
  const mainMessages = new Set<string>();
  for (const e of byId.values()) if (e.type === "response" && !e.sidechain) mainMessages.add(e.messageId);
  return [...byId.values()].filter((e) => !(e.type === "response" && e.sidechain && mainMessages.has(e.messageId)));
}

function isSidechainResponse(e: KantenEvent): boolean {
  return e.type === "response" && e.sidechain;
}

class Builder {
  sessions = new Set<string>();
  m: Metrics = {
    sessions: 0,
    interventions: 0,
    interrupts: 0,
    injectedPrompts: 0,
    byCategory: {},
    byWorkType: {},
    byHour: Array.from({ length: 24 }, () => 0),
    wait: { count: 0, medianMs: null, p90Ms: null, away: 0, noPriorReply: 0 },
    apiResponses: 0,
    apiResponsesPerIntervention: null,
    agentTurns: { count: 0, durationMs: 0 },
    tokens: emptyTokens(),
    byStarter: emptyByStarter(),
    costUsd: 0,
    unpricedResponses: 0,
  };
  waits: number[] = [];

  intervention(category: string, workType: string, hour: number, waitMs: number | null, awayMs: number) {
    this.m.interventions++;
    this.m.byCategory[category] = (this.m.byCategory[category] ?? 0) + 1;
    this.m.byWorkType[workType] ??= { interventions: 0, byCategory: {} };
    const w = this.m.byWorkType[workType];
    w.interventions++;
    w.byCategory[category] = (w.byCategory[category] ?? 0) + 1;
    this.m.byHour[hour] = (this.m.byHour[hour] ?? 0) + 1;
    if (waitMs === null) this.m.wait.noPriorReply++;
    else if (waitMs > awayMs) this.m.wait.away++;
    else this.waits.push(waitMs);
  }

  response(e: ResponseEvent, cost: number | null, starter: Starter) {
    this.m.apiResponses++;
    addTokens(this.m.tokens, e.usage);
    addTokens(this.m.byStarter[starter].tokens, e.usage);
    if (cost === null) this.m.unpricedResponses++;
    else this.m.costUsd += cost;
  }

  finish(): Metrics {
    this.m.sessions = this.sessions.size;
    const w = [...this.waits].sort((a, b) => a - b);
    this.m.wait.count = w.length;
    this.m.wait.medianMs = percentile(w, 0.5);
    this.m.wait.p90Ms = percentile(w, 0.9);
    this.m.apiResponsesPerIntervention =
      this.m.interventions === 0 ? null : round(this.m.apiResponses / this.m.interventions, 2);
    this.m.costUsd = round(this.m.costUsd);
    return this.m;
  }
}

/** Linear interpolation between closest ranks, the default of most spreadsheets and NumPy. */
export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] as number;
  const b = sorted[hi] as number;
  return Math.round(a + (b - a) * (pos - lo));
}

export function emptyByStarter(): Metrics["byStarter"] {
  const empty = () => ({ durationMs: 0, tokens: emptyTokens() });
  return { human: empty(), auto: empty(), bot: empty() };
}

function emptyTokens(): Tokens {
  return { input: 0, output: 0, cacheCreation5m: 0, cacheCreation1h: 0, cacheRead: 0, total: 0 };
}

function addTokens(t: Tokens, u: Usage) {
  t.input += u.input;
  t.output += u.output;
  t.cacheCreation5m += u.cacheCreation5m;
  t.cacheCreation1h += u.cacheCreation1h;
  t.cacheRead += u.cacheRead;
  t.total += u.input + u.output + u.cacheCreation5m + u.cacheCreation1h + u.cacheRead;
}

function round(n: number, digits = 6): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
