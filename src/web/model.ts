import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DAILY_SCHEMA_VERSION, type Daily, type Metrics } from "../aggregate/daily.ts";
import { checkDate, type Initiative } from "../config.ts";
import { addDays } from "../time.ts";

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
    (m.unpricedResponses === undefined || typeof m.unpricedResponses === "number")
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Categories in the order of the legend and the stack, bottom first. Their colors follow this order. */
export const CATEGORY_ORDER = ["request", "operation", "ack", "pushback", "status"] as const;
export const WORK_TYPE_ORDER = ["dev", "docs", "research", "incident", "discussion", "question", "other"] as const;

export interface Delta {
  current: number | null;
  previous: number | null;
}

export interface Headline {
  /** The last 7 days, ending today, and the 7 days before them. */
  week: { from: string; to: string };
  interventionsPerDay: Delta;
  /** Daily medians weighted by their counts. See `weightedWait`. */
  waitMedianMs: Delta;
  /** null when no day in view has outcome data. */
  outcomesPerIntervention: Delta | null;
  requestShare: Delta;
}

export interface DayBar {
  date: string;
  byCategory: Record<string, number>;
  interventions: number;
  tokens: number;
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

export interface Model {
  today: string;
  range: { from: string; to: string; days: RangeChoice };
  lastDataDate: string | null;
  timezone: string | null;
  headline: Headline;
  categories: string[];
  bars: DayBar[];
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
  initiatives: Initiative[];
  problems: string[];
}

export const RANGE_CHOICES = [14, 28, 90, "all"] as const;
export type RangeChoice = (typeof RANGE_CHOICES)[number];
export const DEFAULT_RANGE: RangeChoice = 28;

export function parseRange(v: string | null): RangeChoice {
  if (v === "all") return "all";
  const n = Number(v);
  return (RANGE_CHOICES as readonly unknown[]).includes(n) ? (n as RangeChoice) : DEFAULT_RANGE;
}

/** The first date the screen needs for a range: the range itself and the two weeks of the headline. */
export function firstDateNeeded(today: string, range: RangeChoice): string | null {
  if (range === "all") return null;
  return addDays(today, -Math.max(range, 14) + 1);
}

export function buildModel(input: {
  load: LoadResult;
  today: string;
  range: RangeChoice;
  initiatives: Initiative[];
}): Model {
  const { load, today, range } = input;
  // Files dated after today (a clock set back, a copied data directory) are not shown and must not decide anything.
  const days = new Map([...load.days].filter(([date]) => date <= today));
  const known = [...days.keys()].sort();
  const lastDataDate = known.at(-1) ?? null;
  const from =
    range === "all" ? (known[0] !== undefined && known[0] < today ? known[0] : today) : addDays(today, -range + 1);
  const dates = datesBetween(from, today);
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
      byCategory: { ...(d?.totals.byCategory ?? {}) },
      interventions: d?.totals.interventions ?? 0,
      tokens: d?.totals.tokens.total ?? 0,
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
    timezone: lastDataDate === null ? null : (days.get(lastDataDate)?.timezone ?? null),
    headline: headline(days, today, hasOutcomes, outcomeOf),
    categories,
    bars,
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
    initiatives: input.initiatives.filter((i) => i.date >= from && i.date <= today),
    problems: load.problems,
  };
}

function headline(
  days: Map<string, DailyFile>,
  today: string,
  hasOutcomes: boolean,
  outcomeOf: (d: DailyFile | undefined) => number,
): Headline {
  const current = datesBetween(addDays(today, -6), today);
  const previous = datesBetween(addDays(today, -13), addDays(today, -7));
  const stats = (dates: string[]) => {
    let interventions = 0;
    let request = 0;
    let outcomes = 0;
    let seen = 0;
    const wait = new Weighted();
    for (const date of dates) {
      const d = days.get(date);
      if (!d) continue;
      seen++;
      const t: Metrics = d.totals;
      interventions += t.interventions;
      request += t.byCategory.request ?? 0;
      outcomes += outcomeOf(d);
      wait.add(t.wait.medianMs, t.wait.count);
    }
    return {
      // A week with no file at all has no data, which is not the same as a week with no interventions.
      perDay: seen === 0 ? null : interventions / dates.length,
      wait: wait.value(),
      outcomes: interventions === 0 ? null : outcomes / interventions,
      request: interventions === 0 ? null : request / interventions,
    };
  };
  const c = stats(current);
  const p = stats(previous);
  return {
    week: { from: current[0] as string, to: today },
    interventionsPerDay: { current: c.perDay, previous: p.perDay },
    waitMedianMs: { current: c.wait, previous: p.wait },
    outcomesPerIntervention: hasOutcomes ? { current: c.outcomes, previous: p.outcomes } : null,
    requestShare: { current: c.request, previous: p.request },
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
