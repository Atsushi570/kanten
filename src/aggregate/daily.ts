import type { KantenEvent, ResponseEvent, Usage } from "../events.ts";
import { costOf, type Pricing, type PricingSource } from "../pricing/index.ts";
import { localDateHour } from "../time.ts";

export const DAILY_SCHEMA_VERSION = 1;

export interface Tokens extends Usage {
  total: number;
}

export interface Metrics {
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
  pricingSource: PricingSource;
  totals: Metrics;
  /** Keyed by working directory. */
  projects: Record<string, Metrics>;
  models: Record<string, ModelMetrics>;
}

export interface AggregateOptions {
  timezone: string;
  awayThresholdMinutes: number;
  pricing: Pricing;
  isExcluded: (project: string) => boolean;
}

/** Build the daily data for `date` from events of that day and around it. Duplicates are dropped here. */
export function aggregateDay(date: string, events: KantenEvent[], opts: AggregateOptions): Daily {
  const ofDay = dedupe(events).filter(
    (e) => !opts.isExcluded(e.project) && localDateHour(e.ts, opts.timezone).date === date,
  );
  const awayMs = opts.awayThresholdMinutes * 60_000;

  const totals = new Builder();
  const projects = new Map<string, Builder>();
  const models = new Map<string, ModelMetrics>();
  const builderFor = (project: string) => {
    let b = projects.get(project);
    if (!b) {
      b = new Builder();
      projects.set(project, b);
    }
    return b;
  };

  for (const e of ofDay) {
    const targets = [totals, builderFor(e.project)];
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
        }
        break;
      case "response": {
        const cost = costOf(opts.pricing.table, e.model, e.usage, e.speed);
        for (const b of targets) b.response(e, cost);
        let mm = models.get(e.model);
        if (!mm) {
          mm = { apiResponses: 0, tokens: emptyTokens(), costUsd: 0, priced: cost !== null };
          models.set(e.model, mm);
        }
        mm.apiResponses++;
        addTokens(mm.tokens, e.usage);
        mm.costUsd += cost ?? 0;
        break;
      }
    }
  }

  return {
    schemaVersion: DAILY_SCHEMA_VERSION,
    date,
    timezone: opts.timezone,
    pricingSource: opts.pricing.source,
    totals: totals.finish(),
    projects: Object.fromEntries([...projects].sort(([a], [b]) => a.localeCompare(b)).map(([k, b]) => [k, b.finish()])),
    models: Object.fromEntries(
      [...models].sort(([a], [b]) => a.localeCompare(b)).map(([k, m]) => [k, { ...m, costUsd: round(m.costUsd) }]),
    ),
  };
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
  m: Metrics = {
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

  response(e: ResponseEvent, cost: number | null) {
    this.m.apiResponses++;
    addTokens(this.m.tokens, e.usage);
    if (cost === null) this.m.unpricedResponses++;
    else this.m.costUsd += cost;
  }

  finish(): Metrics {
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
