import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DAILY_SCHEMA_VERSION, type Daily, type Metrics, STARTERS, type Starter } from "../aggregate/daily.ts";
import { checkDate, type Initiative } from "../config.ts";
import type { SessionSource } from "../events.ts";
import { type LimitSample, WINDOW_MS } from "../limits.ts";
import { addDays, localDateHour } from "../time.ts";

/**
 * Outcomes as the optional collectors (GitHub, Orca) write them into the daily file. The screen only reads the
 * fields below, and shows the outcome parts only when at least one day in view has them.
 */
export interface DailyOutcomes {
  github?: { mergedPrs?: number; manualMerges?: number } | null;
  orca?: { itemsCompleted?: number; automationRuns?: { completed?: number } | null } | null;
}

/** The screen reads only the parts of `outcomes` above, and does not need the per-source breakdown. */
export type DailyFile = Omit<Daily, "outcomes" | "sources"> & { sources?: Daily["sources"]; outcomes?: DailyOutcomes };

export interface LoadResult {
  days: Map<string, DailyFile>;
  /** Files that could not be read or have another schema. The screen lists them. */
  problems: string[];
}

const DAILY_FILE = /^(\d{4}-\d{2}-\d{2})\.json$/;

/** Read the daily files from `from` on (all when null). A missing directory is the same as no data. */
export function loadDaily(dataDir: string, from: string | null): LoadResult {
  const dir = join(dataDir, "daily");
  const days = new Map<string, DailyFile>();
  const problems: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { days, problems };
    return { days, problems: [`${dir}: ${(err as Error).message}`] };
  }
  for (const name of names.sort()) {
    const date = DAILY_FILE.exec(name)?.[1];
    if (date === undefined || (from !== null && date < from)) continue;
    try {
      checkDate(date, name);
    } catch {
      problems.push(`${name}: not a real date`);
      continue;
    }
    try {
      const d = JSON.parse(readFileSync(join(dir, name), "utf8")) as DailyFile;
      if (d?.schemaVersion !== DAILY_SCHEMA_VERSION) {
        problems.push(`${name}: unsupported schemaVersion ${JSON.stringify(d?.schemaVersion)}`);
        continue;
      }
      const broken = brokenPart(d);
      if (broken !== null) {
        problems.push(`${name}: missing or malformed ${broken}`);
        continue;
      }
      days.set(date, d);
    } catch (err) {
      problems.push(`${name}: ${(err as Error).message}`);
    }
  }
  return { days, problems };
}

/**
 * The parts of a daily file the screen reads, checked so that one damaged or hand-edited file is listed
 * as a problem instead of breaking the whole page. Returns the first bad part, or null.
 */
function brokenPart(d: DailyFile): string | null {
  if (!isMetrics(d.totals)) return "totals";
  if (!isRecord(d.projects)) return "projects";
  for (const [k, m] of Object.entries(d.projects)) if (!isMetrics(m)) return `projects[${JSON.stringify(k)}]`;
  if (d.outcomes !== undefined && d.outcomes !== null && !isRecord(d.outcomes)) return "outcomes";
  return null;
}

function isMetrics(m: unknown): m is Metrics {
  if (!isRecord(m)) return false;
  const counts = (o: unknown) => isRecord(o) && Object.values(o).every((v) => typeof v === "number");
  return (
    typeof m.interventions === "number" &&
    typeof m.costUsd === "number" &&
    counts(m.byCategory) &&
    (m.byWorkType === undefined ||
      (isRecord(m.byWorkType) &&
        Object.values(m.byWorkType).every(
          (w) => isRecord(w) && typeof w.interventions === "number" && counts(w.byCategory),
        ))) &&
    Array.isArray(m.byHour) &&
    m.byHour.every((v) => typeof v === "number") &&
    isRecord(m.wait) &&
    typeof m.wait.count === "number" &&
    typeof m.wait.away === "number" &&
    isRecord(m.tokens) &&
    typeof m.tokens.total === "number" &&
    isByStarter(m.byStarter) &&
    (m.unpricedResponses === undefined || typeof m.unpricedResponses === "number")
  );
}

function isByStarter(v: unknown): boolean {
  return (
    isRecord(v) &&
    STARTERS.every((s) => {
      const part = v[s];
      if (!isRecord(part) || typeof part.durationMs !== "number" || !isRecord(part.tokens)) return false;
      const t = part.tokens;
      return NEW_TOKEN_KINDS.every((k) => typeof t[k] === "number");
    })
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The kinds of tokens of the weekly chart: all but `cacheRead`, which is large and says little about the work done. */
const NEW_TOKEN_KINDS = ["input", "output", "cacheCreation5m", "cacheCreation1h"] as const;

/** Categories in the order of the legend and the stack, bottom first. Their colors follow this order. */
export const CATEGORY_ORDER = ["request", "operation", "ack", "pushback", "status"] as const;
export const WORK_TYPE_ORDER = ["dev", "docs", "research", "incident", "discussion", "question", "other"] as const;

export interface Delta {
  current: number | null;
  previous: number | null;
}

/** Categories that count as interventions a person should not have had to make: all but `request`. */
export const EXTRANEOUS_CATEGORIES = ["operation", "ack", "pushback", "status"] as const;

/** How the screen reads the data. From the `web` part of the config. */
export interface KpiOptions {
  lateNightHours: { from: number; to: number };
  lowDayInterventions: number;
}

/** Whether a local hour is in the late-night window, which may wrap past midnight. */
export function isLateNight(hour: number, w: KpiOptions["lateNightHours"]): boolean {
  return w.from < w.to ? hour >= w.from && hour < w.to : hour >= w.from || hour < w.to;
}

/**
 * The KPIs over a window of days. The ratios pool the days: the sum of the numerators over the sum of
 * the denominators, so a day weighs as much as it has interventions, or working time for the autonomy.
 */
export interface WindowStats {
  /** null when no day in the window has a daily file. Days without one count as 0. */
  interventionsPerDay: number | null;
  /** Interventions in an extraneous category over all interventions. null with no interventions. */
  extraneousShare: number | null;
  /** See `autonomyOf`. */
  autonomy: number | null;
  /** Interventions in the late-night hours over all interventions. null with no interventions. */
  lateNightShare: number | null;
}

/**
 * The share of sessions a tool started in the agent's working time. Bots are in neither the numerator nor the
 * denominator. null with no working time of the two.
 */
export function autonomyOf(workMs: Record<Starter, number>): number | null {
  const total = workMs.human + workMs.auto;
  return total === 0 ? null : workMs.auto / total;
}

function zeroByStarter(): Record<Starter, number> {
  return { human: 0, auto: 0, bot: 0 };
}

export interface Headline {
  /** The last 7 days, ending today, and the 7 days before them. */
  week: { from: string; to: string };
  /** Daily medians weighted by their counts. See `Weighted`. */
  waitMedianMs: Delta;
}

/**
 * One week, Monday to Sunday, pooled: each value is the sum of its numerator over the sum of its denominator
 * for the days of the week, not an average of daily values.
 */
export interface WeekPoint {
  /** The Monday. */
  from: string;
  /** The Sunday. */
  to: string;
  /** The week has today in it, so it is not over and its values still change. */
  partial: boolean;
  /** Days of the week with a daily file. */
  days: number;
  interventions: number;
  /** The agent's working time (ms), by who started the session. */
  workMs: Record<Starter, number>;
  /** Tokens without cache reads, by who started the session. */
  newTokens: Record<Starter, number>;
  /** See `autonomyOf`. */
  autonomy: number | null;
  /** Merged pull requests, from the days that have `outcomes.github` only. null when no day of the week has it. */
  pr: WeekPrs | null;
}

export interface WeekPrs {
  /** Days of the week with `outcomes.github`. */
  days: number;
  /** Interventions of those days only, so that days without GitHub data do not lower the ratio. */
  interventions: number;
  merged: number;
  manual: number;
  /** Merged pull requests per 100 interventions. 0 with no merges; null with merges but no interventions on those days. */
  per100: number | null;
  /** Merges that were not manual over all merges. null with no merges. */
  autoShare: number | null;
}

export interface TrendPoint {
  date: string;
  interventions: number;
  /** Fewer interventions than `lowDayInterventions`: the day's own values are drawn faded. */
  low: boolean;
  /** The day's own values. */
  day: WindowStats;
  /** The 7 days ending on this date, pooled as in `WindowStats`. */
  avg: WindowStats;
}

/** Tokens split as the plan screen shows them. `cache` is cache writes and cache reads together. */
export interface TokenKinds {
  input: number;
  output: number;
  cache: number;
  total: number;
}

export interface DayBar {
  date: string;
  /** Fewer interventions than `lowDayInterventions`. */
  low: boolean;
  byCategory: Record<string, number>;
  interventions: number;
  tokens: number;
  tokenKinds: TokenKinds;
  costUsd: number;
  unpricedResponses: number;
  outcomes: number | null;
}

export interface ProjectRow {
  project: string;
  interventions: number;
  waitCount: number;
  waitMedianMs: number | null;
  waitP90Ms: number | null;
  away: number;
  tokens: number;
  costUsd: number;
  unpricedResponses: number;
}

export interface WorkTypeRow {
  workType: string;
  interventions: number;
  pushback: number;
  byCategory: Record<string, number>;
}

export interface OutcomeTotals {
  /** What "an outcome" is on this screen: merged PRs when GitHub is on, else completed Orca items. */
  unit: "mergedPrs" | "itemsCompleted";
  mergedPrs: number | null;
  manualMerges: number | null;
  itemsCompleted: number | null;
  automationRunsCompleted: number | null;
}

/**
 * One window of a plan's usage limit as last read. Use within a window only grows, so `usedPercent` is the
 * highest reading of the window: a session that still reports an older value does not pull it down.
 */
export interface CurrentLimit {
  usedPercent: number;
  resetsAt: string;
  /** When the window was last read. */
  at: string;
  /** The window has reset since it was read, so the reading no longer holds. */
  reset: boolean;
}

/** One weekly window: its readings from start to reset, at their places on the date axis. */
export interface LimitSegment {
  resetsAt: string;
  /** The window has reset by now. */
  reset: boolean;
  /** `x` counts days from the start of the range: 2.5 is noon of the third day. */
  points: { x: number; usedPercent: number }[];
}

export interface SourceLimits {
  source: SessionSource;
  /**
   * The windows that have not reset yet, the earliest reset first. Two accounts of one agent each have a
   * window of their own, at the same time, told apart by their reset times. When every window has reset,
   * only the last one read, as reset. Empty without a reading.
   */
  fiveHour: CurrentLimit[];
  sevenDay: CurrentLimit[];
  /** A line per weekly window. Lines of two accounts' windows can overlap in time. */
  weekly: LimitSegment[];
}

export interface PlanUsage {
  /** Sources with at least one reading, Claude Code first. */
  sources: SourceLimits[];
  /**
   * The weekly window's use at the day's last reading, by source: one value per window read that day that
   * had not reset by then, the earliest reset first.
   */
  weeklyByDay: { date: string; bySource: Partial<Record<SessionSource, number[]>> }[];
  /** Tokens of this month up to today, and of the month before up to the same day. */
  month: { current: MonthTokens; previous: MonthTokens };
}

export interface MonthTokens {
  from: string;
  to: string;
  tokens: TokenKinds;
  /** Days in the span with a daily file. */
  daysWithData: number;
}

export interface Model {
  today: string;
  range: { from: string; to: string; days: RangeChoice };
  lastDataDate: string | null;
  timezone: string | null;
  headline: Headline;
  kpi: KpiOptions;
  categories: string[];
  bars: DayBar[];
  trend: TrendPoint[];
  /** The weeks of the range, at least `MIN_WEEKS`, without the leading weeks that have no daily file. */
  weeks: WeekPoint[];
  /** Initiatives from the first week shown on, for the weekly chart, which may reach back before the range. */
  weekInitiatives: NumberedInitiative[];
  /** Autonomy before and after each of `weekInitiatives`, in the same order. */
  effects: AutonomyEffect[];
  /** Initiatives in the settings, shown or not. */
  initiativeCount: number;
  /** Interventions by weekday (0 = Monday) and local hour. */
  heatmap: number[][];
  projects: ProjectRow[];
  workTypes: WorkTypeRow[];
  outcomes: OutcomeTotals | null;
  totals: {
    interventions: number;
    tokens: number;
    costUsd: number;
    /** Responses of models missing from the price table. Their cost is not in `costUsd`. */
    unpricedResponses: number;
    pushback: number;
    outcomes: number | null;
  };
  initiatives: NumberedInitiative[];
  /** False when the cost estimate is turned off: no cost is shown. */
  cost: boolean;
  plan: PlanUsage;
  problems: string[];
}

/** Finished weeks pooled: the autonomy over the working time of all of them. */
export interface WeekSpan {
  from: string;
  to: string;
  weeks: number;
  autonomy: number;
}

/**
 * Autonomy in the finished weeks before an initiative and in those after it. A week the initiative falls in the
 * middle of belongs to neither side; a week it starts on, its Monday, is after it. Each side takes up to `EFFECT_WEEKS` weeks nearest the initiative and stops at
 * the initiatives before and after it, so that the weeks after one initiative are the weeks before the next.
 * A side is null when it has no finished week with an autonomy.
 */
export interface AutonomyEffect {
  initiative: NumberedInitiative;
  before: WeekSpan | null;
  after: WeekSpan | null;
  /** No week on the after side has finished yet, so `after` may still come. */
  afterPending: boolean;
}

export const EFFECT_WEEKS = 4;

/**
 * A change counts as a change when it is at least this share of the earlier value. Below it the screen says the
 * value stayed about the same and shows no arrow, since a week's value moves this much with the mix of work alone.
 */
export const CLEAR_CHANGE = 0.1;

export function isClearChange(before: number, after: number): boolean {
  if (before === 0) return after !== 0;
  return Math.abs(after - before) / Math.abs(before) >= CLEAR_CHANGE;
}

export function autonomyEffects(weeks: WeekPoint[], initiatives: NumberedInitiative[]): AutonomyEffect[] {
  const usable = weeks.filter((w) => !w.partial && w.autonomy !== null);
  const finished = weeks.filter((w) => !w.partial);
  const pool = (list: WeekPoint[]): WeekSpan | null => {
    const first = list[0];
    const last = list.at(-1);
    if (!first || !last) return null;
    const work = zeroByStarter();
    for (const w of list) for (const s of STARTERS) work[s] += w.workMs[s];
    const autonomy = autonomyOf(work);
    return autonomy === null ? null : { from: first.from, to: last.to, weeks: list.length, autonomy };
  };
  return initiatives.map((initiative, i) => {
    const prev = initiatives[i - 1]?.date;
    const next = initiatives[i + 1]?.date;
    const before = usable
      .filter((w) => w.to < initiative.date && (prev === undefined || w.from >= prev))
      .slice(-EFFECT_WEEKS);
    const isAfter = (w: WeekPoint) => w.from >= initiative.date && (next === undefined || w.to < next);
    const after = usable.filter(isAfter).slice(0, EFFECT_WEEKS);
    // Without a next initiative, a week after this one may still finish; with one, the side is closed.
    const afterPending = next === undefined && !finished.some(isAfter);
    return { initiative, before: pool(before), after: pool(after), afterPending };
  });
}

/**
 * An initiative with the number it is drawn with. The numbers count from the first initiative on the screen, so
 * one initiative has the same number on the weekly chart and on the daily ones.
 */
export type NumberedInitiative = Initiative & { n: number };

export const RANGE_CHOICES = [14, 28, 90, "all"] as const;
export type RangeChoice = (typeof RANGE_CHOICES)[number];
export const DEFAULT_RANGE: RangeChoice = 28;

export function parseRange(v: string | null): RangeChoice {
  if (v === "all") return "all";
  const n = Number(v);
  return (RANGE_CHOICES as readonly unknown[]).includes(n) ? (n as RangeChoice) : DEFAULT_RANGE;
}

/** How the chart of interventions by category shows a day: as shares of 100%, or as counts. */
export const VIEW_CHOICES = ["share", "count"] as const;
export type ViewChoice = (typeof VIEW_CHOICES)[number];

export function parseView(v: string | null): ViewChoice {
  return v === "count" ? "count" : "share";
}

/** Days in a moving average and in each window of the wait times compared week on week. */
export const WINDOW_DAYS = 7;
/** The weekly chart shows at least this many weeks, also when the range is shorter. */
export const MIN_WEEKS = 12;

/**
 * The first date the screen needs for a range: the range itself with the 6 days before it for the moving
 * averages, the two weeks of the wait times, the weeks of the weekly chart, and the month before this one for
 * the tokens of the month.
 */
export function firstDateNeeded(today: string, range: RangeChoice): string | null {
  if (range === "all") return null;
  const forRange = addDays(today, -Math.max(range + WINDOW_DAYS - 1, 2 * WINDOW_DAYS) + 1);
  const forWeeks = firstWeekDay(today, addDays(today, -range + 1));
  const monthBefore = previousMonthSpan(today).from;
  return [forRange, forWeeks, monthBefore].sort()[0] as string;
}

/** The Monday of the week of `date`. */
export function mondayOf(date: string): string {
  return addDays(date, -weekdayMon0(date));
}

/** The Monday the weekly chart starts from: the week of `from`, or `MIN_WEEKS` weeks back when that is earlier. */
function firstWeekDay(today: string, from: string): string {
  const minWeeks = addDays(mondayOf(today), -7 * (MIN_WEEKS - 1));
  return [mondayOf(from), minWeeks].sort()[0] as string;
}

function weeklyPoints(days: Map<string, DailyFile>, today: string, from: string): WeekPoint[] {
  const out: WeekPoint[] = [];
  for (let monday = firstWeekDay(today, from); monday <= today; monday = addDays(monday, 7)) {
    const to = addDays(monday, 6);
    let seen = 0;
    let interventions = 0;
    const workMs = zeroByStarter();
    const newTokens = zeroByStarter();
    let pr: WeekPrs | null = null;
    for (const date of datesBetween(monday, to)) {
      const d = days.get(date);
      if (!d) continue;
      seen++;
      interventions += d.totals.interventions;
      for (const s of STARTERS) {
        const part = d.totals.byStarter[s];
        workMs[s] += part.durationMs;
        for (const k of NEW_TOKEN_KINDS) newTokens[s] += part.tokens[k];
      }
      const g = d.outcomes?.github;
      if (g) {
        pr ??= { days: 0, interventions: 0, merged: 0, manual: 0, per100: null, autoShare: null };
        pr.days++;
        pr.interventions += d.totals.interventions;
        pr.merged += num(g.mergedPrs);
        pr.manual += num(g.manualMerges);
      }
    }
    if (pr) {
      // No merges is 0 also without interventions; merges without interventions have no ratio.
      pr.per100 = pr.merged === 0 ? 0 : pr.interventions === 0 ? null : (pr.merged / pr.interventions) * 100;
      pr.autoShare = pr.merged === 0 ? null : (pr.merged - pr.manual) / pr.merged;
    }
    // Weeks before the first daily file are left out; empty weeks after it stay, as gaps.
    if (seen === 0 && out.length === 0) continue;
    out.push({
      from: monday,
      to,
      partial: to >= today,
      days: seen,
      interventions,
      workMs,
      newTokens,
      autonomy: autonomyOf(workMs),
      pr,
    });
  }
  return out;
}

/** From the first of the month before to the same day of it, or its last day when it is shorter. */
export function previousMonthSpan(today: string): { from: string; to: string } {
  const [y, m, d] = today.split("-").map(Number) as [number, number, number];
  const first = new Date(Date.UTC(y, m - 2, 1));
  const lastDay = new Date(Date.UTC(y, m - 1, 0)).getUTCDate();
  const from = first.toISOString().slice(0, 10);
  return { from, to: addDays(from, Math.min(d, lastDay) - 1) };
}

export function buildModel(input: {
  load: LoadResult;
  today: string;
  range: RangeChoice;
  initiatives: Initiative[];
  kpi: KpiOptions;
  /** Readings of the plans' usage limits. */
  limits?: LimitSample[];
  /** The time zone of the date axis and of the times shown. */
  timezone?: string;
  /** ISO 8601. Decides whether a window has reset. Defaults to the end of `today` in UTC. */
  now?: string;
  /** Show the cost estimate. On by default. */
  cost?: boolean;
}): Model {
  const { load, today, range, kpi } = input;
  // Files dated after today (a clock set back, a copied data directory) are not shown and must not decide anything.
  const days = new Map([...load.days].filter(([date]) => date <= today));
  const known = [...days.keys()].sort();
  const lastDataDate = known.at(-1) ?? null;
  const from =
    range === "all" ? (known[0] !== undefined && known[0] < today ? known[0] : today) : addDays(today, -range + 1);
  const dates = datesBetween(from, today);
  const weeks = weeklyPoints(days, today, from);
  const firstShown = [weeks[0]?.from ?? from, from].sort()[0] as string;
  const shown: NumberedInitiative[] = input.initiatives
    .filter((i) => i.date >= firstShown && i.date <= today)
    .map((i, k) => ({ ...i, n: k + 1 }));
  const weekInitiatives = shown.filter((i) => i.date >= (weeks[0]?.from ?? from));
  // Whether outcomes are shown and what counts as one are decided by the days in view only.
  const inView = dates.flatMap((date) => days.get(date) ?? []);
  const hasOutcomes = inView.some((d) => d.outcomes != null);
  const unit = outcomeUnit(inView);

  const outcomeOf = (d: DailyFile | undefined): number => {
    if (!d?.outcomes) return 0;
    return unit === "mergedPrs" ? num(d.outcomes.github?.mergedPrs) : num(d.outcomes.orca?.itemsCompleted);
  };

  const bars: DayBar[] = dates.map((date) => {
    const d = days.get(date);
    return {
      date,
      low: (d?.totals.interventions ?? 0) < kpi.lowDayInterventions,
      byCategory: { ...(d?.totals.byCategory ?? {}) },
      interventions: d?.totals.interventions ?? 0,
      tokens: d?.totals.tokens.total ?? 0,
      tokenKinds: tokenKinds(d),
      costUsd: d?.totals.costUsd ?? 0,
      unpricedResponses: d?.totals.unpricedResponses ?? 0,
      outcomes: hasOutcomes ? outcomeOf(d) : null,
    };
  });

  const categories = orderCategories(bars.flatMap((b) => Object.keys(b.byCategory)));

  const heatmap = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
  for (const date of dates) {
    const d = days.get(date);
    if (!d) continue;
    const row = heatmap[weekdayMon0(date)] as number[];
    (d.totals.byHour ?? []).forEach((n, h) => {
      if (h < 24) row[h] = (row[h] ?? 0) + n;
    });
  }

  const projects = new Map<string, { m: ProjectRow; med: Weighted; p90: Weighted }>();
  const workTypes = new Map<string, WorkTypeRow>();
  const outcomeTotals = {
    mergedPrs: null as number | null,
    manualMerges: null as number | null,
    itemsCompleted: null as number | null,
    automationRunsCompleted: null as number | null,
  };
  const addTo = (k: keyof typeof outcomeTotals, v: unknown) => {
    if (typeof v === "number") outcomeTotals[k] = (outcomeTotals[k] ?? 0) + v;
  };
  for (const date of dates) {
    const d = days.get(date);
    if (!d) continue;
    for (const [project, m] of Object.entries(d.projects ?? {})) {
      let p = projects.get(project);
      if (!p) {
        p = {
          m: {
            project,
            interventions: 0,
            waitCount: 0,
            waitMedianMs: null,
            waitP90Ms: null,
            away: 0,
            tokens: 0,
            costUsd: 0,
            unpricedResponses: 0,
          },
          med: new Weighted(),
          p90: new Weighted(),
        };
        projects.set(project, p);
      }
      p.m.interventions += m.interventions;
      p.m.waitCount += m.wait.count;
      p.m.away += m.wait.away;
      p.m.tokens += m.tokens.total;
      p.m.costUsd += m.costUsd;
      p.m.unpricedResponses += m.unpricedResponses ?? 0;
      p.med.add(m.wait.medianMs, m.wait.count);
      p.p90.add(m.wait.p90Ms, m.wait.count);
    }
    for (const [workType, w] of Object.entries(d.totals.byWorkType ?? {})) {
      let row = workTypes.get(workType);
      if (!row) {
        row = { workType, interventions: 0, pushback: 0, byCategory: {} };
        workTypes.set(workType, row);
      }
      row.interventions += w.interventions;
      for (const [c, n] of Object.entries(w.byCategory)) row.byCategory[c] = (row.byCategory[c] ?? 0) + n;
      row.pushback = row.byCategory.pushback ?? 0;
    }
    const o = d.outcomes;
    if (o?.github) {
      addTo("mergedPrs", o.github.mergedPrs);
      addTo("manualMerges", o.github.manualMerges);
    }
    if (o?.orca) {
      addTo("itemsCompleted", o.orca.itemsCompleted);
      addTo("automationRunsCompleted", o.orca.automationRuns?.completed);
    }
  }

  const projectRows = [...projects.values()]
    .map(({ m, med, p90 }) => ({ ...m, waitMedianMs: med.value(), waitP90Ms: p90.value(), costUsd: round(m.costUsd) }))
    .filter((p) => p.interventions > 0 || p.tokens > 0)
    .sort(
      (a, b) =>
        (b.waitMedianMs ?? -1) - (a.waitMedianMs ?? -1) ||
        b.interventions - a.interventions ||
        a.project.localeCompare(b.project),
    );

  const workTypeRows = [...workTypes.values()]
    .filter((w) => w.interventions > 0)
    .sort(
      (a, b) =>
        rank(WORK_TYPE_ORDER, a.workType) - rank(WORK_TYPE_ORDER, b.workType) || b.interventions - a.interventions,
    );

  const sum = (f: (b: DayBar) => number) => bars.reduce((s, b) => s + f(b), 0);
  const totalOutcomes = hasOutcomes ? sum((b) => b.outcomes ?? 0) : null;

  return {
    today,
    range: { from, to: today, days: range },
    lastDataDate,
    timezone: input.timezone ?? (lastDataDate === null ? null : (days.get(lastDataDate)?.timezone ?? null)),
    headline: headline(days, today),
    kpi,
    categories,
    bars,
    trend: dates.map((date) => {
      const d = days.get(date);
      const interventions = d?.totals.interventions ?? 0;
      return {
        date,
        interventions,
        low: interventions < kpi.lowDayInterventions,
        day: windowStats(days, [date], kpi),
        avg: windowStats(days, datesBetween(addDays(date, -WINDOW_DAYS + 1), date), kpi),
      };
    }),
    weeks,
    weekInitiatives,
    effects: autonomyEffects(weeks, weekInitiatives),
    initiativeCount: input.initiatives.length,
    heatmap,
    projects: projectRows,
    workTypes: workTypeRows,
    outcomes: hasOutcomes ? { unit, ...outcomeTotals } : null,
    totals: {
      interventions: sum((b) => b.interventions),
      tokens: sum((b) => b.tokens),
      costUsd: round(sum((b) => b.costUsd)),
      unpricedResponses: sum((b) => b.unpricedResponses),
      pushback: sum((b) => b.byCategory.pushback ?? 0),
      outcomes: totalOutcomes,
    },
    initiatives: shown.filter((i) => i.date >= from),
    cost: input.cost ?? true,
    plan: planUsage(days, dates, today, input.limits ?? [], input.timezone ?? "UTC", input.now ?? `${today}T23:59:59Z`),
    problems: load.problems,
  };
}

function tokenKinds(d: DailyFile | undefined): TokenKinds {
  const t = d?.totals.tokens;
  if (!t) return { input: 0, output: 0, cache: 0, total: 0 };
  const cache = num(t.cacheCreation5m) + num(t.cacheCreation1h) + num(t.cacheRead);
  return { input: num(t.input), output: num(t.output), cache, total: num(t.total) };
}

function monthTokens(days: Map<string, DailyFile>, span: { from: string; to: string }): MonthTokens {
  const tokens: TokenKinds = { input: 0, output: 0, cache: 0, total: 0 };
  let daysWithData = 0;
  for (const date of datesBetween(span.from, span.to)) {
    const d = days.get(date);
    if (!d) continue;
    daysWithData++;
    const k = tokenKinds(d);
    tokens.input += k.input;
    tokens.output += k.output;
    tokens.cache += k.cache;
    tokens.total += k.total;
  }
  return { ...span, tokens, daysWithData };
}

const SOURCE_ORDER: SessionSource[] = ["claude-code", "codex"];
/**
 * Readings of one window can differ by a few seconds in their reset time; farther apart, they are two
 * windows: one after the other, or two accounts' windows side by side.
 */
const SAME_WINDOW_MS = 10 * 60_000;

/** A reading of one window, with when it was taken. */
interface WindowReading {
  ts: string;
  usedPercent: number;
  resetsAt: string;
}

/** The readings of one window, oldest first. `resetsAt` is that of the last reading. */
interface WindowRun {
  resetsAt: string;
  readings: WindowReading[];
}

/**
 * Put the readings of one kind of window into windows by their reset time, not by what came just before:
 * two accounts' readings can come in turn. Each reading's use is the highest of its window so far, since
 * use only grows within a window and a session may report an older value. Windows are in the order of
 * their first reading.
 */
function windowRuns(samples: LimitSample[], key: "fiveHour" | "sevenDay"): WindowRun[] {
  const runs: WindowRun[] = [];
  for (const s of samples) {
    const w = s[key];
    if (w === null) continue;
    const at = Date.parse(w.resetsAt);
    let run = runs.find((r) => Math.abs(at - Date.parse(r.resetsAt)) <= SAME_WINDOW_MS);
    if (!run) {
      run = { resetsAt: w.resetsAt, readings: [] };
      runs.push(run);
    }
    const before = run.readings.at(-1)?.usedPercent ?? 0;
    run.resetsAt = w.resetsAt;
    run.readings.push({ ts: s.ts, usedPercent: Math.max(before, w.usedPercent), resetsAt: w.resetsAt });
  }
  return runs;
}

/** The windows that have not reset by now, the earliest reset first; or the last one read, as reset. */
function currentLimits(runs: WindowRun[], nowMs: number): CurrentLimit[] {
  const current = (r: WindowRun): CurrentLimit => {
    const last = r.readings.at(-1) as WindowReading;
    return { usedPercent: last.usedPercent, resetsAt: r.resetsAt, at: last.ts, reset: Date.parse(r.resetsAt) <= nowMs };
  };
  const live = runs
    .map(current)
    .filter((c) => !c.reset)
    .sort((a, b) => a.resetsAt.localeCompare(b.resetsAt));
  if (live.length > 0) return live;
  const last = runs.reduce<WindowRun | undefined>(
    (a, r) => (a === undefined || (r.readings.at(-1)?.ts ?? "") > (a.readings.at(-1)?.ts ?? "") ? r : a),
    undefined,
  );
  return last === undefined ? [] : [current(last)];
}

/**
 * The five-hour windows now: for each weekly window, the five-hour window of its last reading. Readings
 * of one weekly window come from one account, and an account has one five-hour window at a time. An
 * account that has not used its five hours reports a reset time five hours from the moment it is read, so
 * its readings would otherwise look like a new window every hour.
 */
function currentFiveHour(own: LimitSample[], weeklyRuns: WindowRun[], nowMs: number): CurrentLimit[] {
  const byWeek = new Map<WindowRun | null, LimitSample[]>();
  for (const s of own) {
    const week = s.sevenDay;
    const at = week === null ? null : Date.parse(week.resetsAt);
    const run =
      at === null ? null : (weeklyRuns.find((r) => Math.abs(at - Date.parse(r.resetsAt)) <= SAME_WINDOW_MS) ?? null);
    byWeek.set(run, [...(byWeek.get(run) ?? []), s]);
  }
  const runs = [...byWeek.values()].flatMap((list) => {
    const last = list.filter((s) => s.fiveHour !== null).at(-1)?.fiveHour;
    if (!last) return [];
    const at = Date.parse(last.resetsAt);
    return windowRuns(list, "fiveHour").filter((r) => Math.abs(at - Date.parse(r.resetsAt)) <= SAME_WINDOW_MS);
  });
  // An account's weekly window can reset in the middle of a five-hour window: its readings before and after
  // the weekly reset then name the same five-hour window, and count as one.
  const merged: WindowRun[] = [];
  for (const r of runs) {
    const at = Date.parse(r.resetsAt);
    const same = merged.find((m) => Math.abs(at - Date.parse(m.resetsAt)) <= SAME_WINDOW_MS);
    if (!same) {
      merged.push({ ...r, readings: [...r.readings] });
      continue;
    }
    const readings = [...same.readings, ...r.readings].sort((a, b) => a.ts.localeCompare(b.ts));
    let high = 0;
    same.readings = readings.map((x) => {
      high = Math.max(high, x.usedPercent);
      return { ...x, usedPercent: high };
    });
    same.resetsAt = (same.readings.at(-1) as WindowReading).resetsAt;
  }
  return currentLimits(merged, nowMs);
}

/**
 * Leave out the points inside a run of the same value: the line is the same without them. The first and
 * the last point of each run stay, so the line still reaches the last reading.
 */
function thin(points: LimitSegment["points"]): LimitSegment["points"] {
  return points.filter(
    (p, i) => p.usedPercent !== points[i - 1]?.usedPercent || p.usedPercent !== points[i + 1]?.usedPercent,
  );
}

function planUsage(
  days: Map<string, DailyFile>,
  dates: string[],
  today: string,
  samples: LimitSample[],
  timezone: string,
  now: string,
): PlanUsage {
  const index = new Map(dates.map((d, i) => [d, i]));
  /** Where a time falls on the date axis, or null outside the range. */
  const xOf = (ts: string): number | null => {
    const l = localDateHour(ts, timezone);
    const i = index.get(l.date);
    return i === undefined ? null : i + (l.hour + l.minute / 60) / 24;
  };
  const nowMs = Date.parse(now);
  const sorted = samples.filter((s) => s.ts <= now).sort((a, b) => a.ts.localeCompare(b.ts));
  const lastOfDay = new Map<string, Partial<Record<SessionSource, number[]>>>();
  const sources = SOURCE_ORDER.flatMap((source): SourceLimits[] => {
    const own = sorted.filter((s) => s.source === source);
    if (own.length === 0) return [];
    const weeklyRuns = windowRuns(own, "sevenDay");
    const weekly = weeklyRuns.flatMap((run): LimitSegment[] => {
      const points: LimitSegment["points"] = [];
      // The window starts empty: the line rises from 0 at its start, when that is in the range.
      const start = new Date(Date.parse(run.resetsAt) - WINDOW_MS.sevenDay).toISOString();
      const x0 = xOf(start);
      if (x0 !== null && start <= (run.readings[0] as WindowReading).ts) points.push({ x: x0, usedPercent: 0 });
      for (const r of run.readings) {
        const x = xOf(r.ts);
        if (x !== null) points.push({ x, usedPercent: r.usedPercent });
      }
      if (points.length === 0) return [];
      return [{ resetsAt: run.resetsAt, reset: Date.parse(run.resetsAt) <= nowMs, points: thin(points) }];
    });
    // A day's values: each window read that day, as of the day's last reading, unless it had reset by then.
    const byDay = new Map<string, { lastTs: string; byRun: Map<WindowRun, WindowReading> }>();
    for (const run of weeklyRuns) {
      for (const r of run.readings) {
        const date = localDateHour(r.ts, timezone).date;
        const d = byDay.get(date) ?? { lastTs: r.ts, byRun: new Map() };
        if (r.ts > d.lastTs) d.lastTs = r.ts;
        d.byRun.set(run, r);
        byDay.set(date, d);
      }
    }
    for (const [date, d] of byDay) {
      const values = [...d.byRun.values()]
        .filter((r) => r.resetsAt > d.lastTs)
        .sort((a, b) => a.resetsAt.localeCompare(b.resetsAt))
        .map((r) => r.usedPercent);
      if (values.length > 0) lastOfDay.set(date, { ...lastOfDay.get(date), [source]: values });
    }
    return [
      {
        source,
        fiveHour: currentFiveHour(own, weeklyRuns, nowMs),
        sevenDay: currentLimits(weeklyRuns, nowMs),
        weekly,
      },
    ];
  });
  const weeklyByDay = dates.map((date) => ({ date, bySource: lastOfDay.get(date) ?? {} }));
  const currentSpan = { from: `${today.slice(0, 8)}01`, to: today };
  return {
    sources,
    weeklyByDay,
    month: { current: monthTokens(days, currentSpan), previous: monthTokens(days, previousMonthSpan(today)) },
  };
}

function headline(days: Map<string, DailyFile>, today: string): Headline {
  const current = datesBetween(addDays(today, -WINDOW_DAYS + 1), today);
  const previous = datesBetween(addDays(today, -2 * WINDOW_DAYS + 1), addDays(today, -WINDOW_DAYS));
  const wait = (dates: string[]) => {
    const w = new Weighted();
    for (const date of dates) {
      const d = days.get(date);
      if (d) w.add(d.totals.wait.medianMs, d.totals.wait.count);
    }
    return w.value();
  };
  return {
    week: { from: current[0] as string, to: today },
    waitMedianMs: { current: wait(current), previous: wait(previous) },
  };
}

/** The KPIs over the given dates. See `WindowStats`. */
export function windowStats(days: Map<string, DailyFile>, dates: string[], kpi: KpiOptions): WindowStats {
  let interventions = 0;
  let extraneous = 0;
  const workMs = zeroByStarter();
  let lateNight = 0;
  let seen = 0;
  for (const date of dates) {
    const d = days.get(date);
    if (!d) continue;
    seen++;
    const t: Metrics = d.totals;
    interventions += t.interventions;
    for (const c of EXTRANEOUS_CATEGORIES) extraneous += num(t.byCategory[c]);
    for (const s of STARTERS) workMs[s] += t.byStarter[s].durationMs;
    t.byHour.forEach((n, h) => {
      if (h < 24 && isLateNight(h, kpi.lateNightHours)) lateNight += num(n);
    });
  }
  const share = (n: number) => (interventions === 0 ? null : n / interventions);
  return {
    // A window with no file at all has no data, which is not the same as a window with no interventions.
    interventionsPerDay: seen === 0 ? null : interventions / dates.length,
    extraneousShare: share(extraneous),
    autonomy: autonomyOf(workMs),
    lateNightShare: share(lateNight),
  };
}

/**
 * The daily files keep a median per day, not every wait, so a median over several days cannot be had exactly.
 * The screen uses the mean of the daily medians weighted by how many waits each had.
 */
export class Weighted {
  private sum = 0;
  private weight = 0;
  add(v: number | null | undefined, w: number) {
    if (typeof v !== "number" || !(w > 0)) return;
    this.sum += v * w;
    this.weight += w;
  }
  value(): number | null {
    return this.weight === 0 ? null : Math.round(this.sum / this.weight);
  }
}

function outcomeUnit(days: DailyFile[]): OutcomeTotals["unit"] {
  for (const d of days) if (d.outcomes?.github) return "mergedPrs";
  return "itemsCompleted";
}

function orderCategories(names: string[]): string[] {
  const set = new Set(names);
  const known = CATEGORY_ORDER.filter((c) => set.has(c));
  const others = [...set]
    .filter((c) => !(CATEGORY_ORDER as readonly string[]).includes(c) && c !== "unclassified")
    .sort();
  return [...known, ...others, ...(set.has("unclassified") ? ["unclassified"] : [])];
}

function rank(order: readonly string[], v: string): number {
  const i = order.indexOf(v);
  return i === -1 ? order.length : i;
}

export function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** 0 = Monday ... 6 = Sunday. */
export function weekdayMon0(date: string): number {
  return (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
