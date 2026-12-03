#!/usr/bin/env node
/**
 * Write made-up daily files and a config that points at them, to look at the screen without real logs.
 * Every value comes from a seeded random generator; nothing is read from the machine.
 *
 *   node scripts/demo-data.ts <dir> [--end YYYY-MM-DD] [--days 56] [--no-outcomes] [--no-limits]
 *   node src/cli.ts serve --config <dir>/config.json
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DAILY_SCHEMA_VERSION, emptyByStarter, type Metrics } from "../src/aggregate/daily.ts";
import type { SessionSource } from "../src/events.ts";
import { type LimitSample, limitsFile, WINDOW_MS } from "../src/limits.ts";
import { addDays } from "../src/time.ts";
import type { DailyFile } from "../src/web/model.ts";

const { values, positionals } = parseArgs({
  options: {
    end: { type: "string" },
    days: { type: "string", default: "56" },
    "no-outcomes": { type: "boolean", default: false },
    "no-limits": { type: "boolean", default: false },
  },
  allowPositionals: true,
});
const dir = positionals[0];
if (dir === undefined) {
  process.stderr.write(
    "usage: node scripts/demo-data.ts <dir> [--end YYYY-MM-DD] [--days 56] [--no-outcomes] [--no-limits]\n",
  );
  process.exit(2);
}
const end = values.end ?? new Date().toISOString().slice(0, 10);
const days = Number(values.days);
const start = addDays(end, -days + 1);
const initiativeA = addDays(start, Math.floor(days * 0.35));
const initiativeB = addDays(start, Math.floor(days * 0.7));

let seed = 20261113;
function rand(): number {
  // mulberry32
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

const PROJECTS: [string, string][] = [
  ["/home/demo/orca/workspaces/shop/dev-cart", "dev"],
  ["/home/demo/orca/workspaces/shop/dev-search", "dev"],
  ["/home/demo/orca/workspaces/shop/incident-checkout", "incident"],
  ["/home/demo/orca/workspaces/handbook/docs-onboarding", "docs"],
  ["/home/demo/orca/workspaces/data/research-latency", "research"],
  ["/home/demo/work/notes", "discussion"],
  ["/home/demo/work/scratch", "question"],
];
const CATEGORY_WEIGHTS = (phase: number): [string, number][] => [
  ["request", 0.38 + 0.08 * phase],
  ["operation", 0.2 - 0.03 * phase],
  ["ack", 0.24 - 0.04 * phase],
  ["pushback", 0.1 - 0.01 * phase],
  ["status", 0.08],
];

function pick(weights: [string, number][]): string {
  const total = weights.reduce((s, [, w]) => s + w, 0);
  let r = rand() * total;
  for (const [k, w] of weights) {
    r -= w;
    if (r <= 0) return k;
  }
  return (weights.at(-1) as [string, number])[0];
}

function emptyMetrics(): Metrics {
  return {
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
    byStarter: emptyByStarter(),
    tokens: { input: 0, output: 0, cacheCreation5m: 0, cacheCreation1h: 0, cacheRead: 0, total: 0 },
    costUsd: 0,
    unpricedResponses: 0,
  };
}

function addTokens(m: Metrics, starter: keyof Metrics["byStarter"], tokens: number) {
  for (const t of [m.tokens, m.byStarter[starter].tokens]) {
    t.cacheRead += Math.round(tokens * 0.9);
    t.input += Math.round(tokens * 0.02);
    t.output += Math.round(tokens * 0.03);
    t.cacheCreation5m += Math.round(tokens * 0.05);
    t.total = t.cacheRead + t.input + t.output + t.cacheCreation5m + t.cacheCreation1h;
  }
}

const HOURS = [9, 10, 10, 11, 11, 13, 14, 14, 15, 15, 16, 17, 20, 21];
/** Late hours, used less after each initiative. */
const LATE_HOURS = [22, 23, 23, 0, 1, 2];

mkdirSync(join(dir, "daily"), { recursive: true });
for (let date = start; date <= end; date = addDays(date, 1)) {
  const weekend = [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());
  const phase = date >= initiativeB ? 2 : date >= initiativeA ? 1 : 0;
  const base = weekend ? int(0, 12) : int(28, 52) - phase * 8;
  if (base === 0) continue;
  const totals = emptyMetrics();
  const projects: Record<string, Metrics> = {};
  const waits = new Map<string, number[]>();
  for (let i = 0; i < base; i++) {
    const [project, workType] = PROJECTS[
      Math.min(PROJECTS.length - 1, Math.floor(rand() ** 1.6 * PROJECTS.length))
    ] as [string, string];
    const category = pick(CATEGORY_WEIGHTS(phase));
    const late = rand() < 0.16 - 0.05 * phase;
    const hours = late ? LATE_HOURS : HOURS;
    const hour = hours[int(0, hours.length - 1)] as number;
    const turns = int(1, 5) + phase * 2;
    const waitMs = Math.round((30 + rand() ** 2 * (1800 - phase * 400)) * 1000);
    // More of the work is in sessions tools started after each initiative.
    const starter = (i * 37) % 100 < 12 + phase * 11 ? "auto" : "human";
    projects[project] ??= emptyMetrics();
    const m = projects[project];
    for (const t of [totals, m]) {
      t.interventions++;
      t.byCategory[category] = (t.byCategory[category] ?? 0) + 1;
      t.byWorkType[workType] ??= { interventions: 0, byCategory: {} };
      const w = t.byWorkType[workType];
      w.interventions++;
      w.byCategory[category] = (w.byCategory[category] ?? 0) + 1;
      t.byHour[hour] = (t.byHour[hour] ?? 0) + 1;
      t.agentTurns.count += turns;
      const durationMs = turns * int(20_000, 120_000);
      t.agentTurns.durationMs += durationMs;
      t.byStarter[starter].durationMs += durationMs;
    }
    for (const key of ["", project]) {
      const list = waits.get(key) ?? [];
      list.push(waitMs);
      waits.set(key, list);
    }
    const responses = int(4, 14) + phase * 3;
    const tokens = responses * int(30_000, 60_000);
    for (const t of [totals, m]) {
      t.apiResponses += responses;
      addTokens(t, starter, tokens);
      t.costUsd = Math.round(t.tokens.total * 0.0000006 * 100) / 100;
    }
  }
  for (const [key, list] of waits) {
    const t = key === "" ? totals : (projects[key] as Metrics);
    const sorted = list.sort((a, b) => a - b);
    t.wait.count = sorted.length;
    t.wait.medianMs = sorted[Math.floor(sorted.length / 2)] ?? null;
    t.wait.p90Ms = sorted[Math.floor(sorted.length * 0.9)] ?? null;
    t.apiResponsesPerIntervention = Math.round((t.apiResponses / t.interventions) * 100) / 100;
  }
  // A bot starts to work some days before the second initiative.
  if (date >= addDays(initiativeB, -5)) {
    const bot = emptyMetrics();
    const durationMs = 45 * 60_000;
    bot.agentTurns = { count: 20, durationMs };
    bot.byStarter.bot.durationMs = durationMs;
    addTokens(bot, "bot", 6_000_000);
    totals.agentTurns.count += 20;
    totals.agentTurns.durationMs += durationMs;
    totals.byStarter.bot.durationMs += durationMs;
    addTokens(totals, "bot", 6_000_000);
    projects["/home/demo/.orca/bots/helper"] = bot;
  }
  const daily: DailyFile = {
    schemaVersion: DAILY_SCHEMA_VERSION,
    date,
    timezone: "UTC",
    pricingSource: "bundled",
    totals,
    projects,
    models: {},
  };
  if (!values["no-outcomes"]) {
    // About 1 to 3 merged pull requests per 100 interventions, as in real use. Every merge is by hand until the
    // second initiative, after which some are left to auto-merge.
    const raw = weekend ? int(0, 1) : int(2, 6) + phase;
    const merged = weekend ? 0 : Math.max(0, raw - 5);
    const auto = Math.min(merged, int(0, 2));
    daily.outcomes = {
      github: { mergedPrs: merged, manualMerges: phase === 2 ? merged - auto : merged },
      orca: { itemsCompleted: int(0, 4), automationRuns: { completed: int(1, 6) } },
    };
  }
  writeFileSync(join(dir, "daily", `${date}.json`), `${JSON.stringify(daily, null, 2)}\n`);
}

/**
 * Readings of the plans' usage limits, about every 40 minutes: each window fills up with
 * use and starts again from 0 when it resets. The two sources reset on different days.
 */
function writeLimits(source: SessionSource, firstReset: number, perHour: { week: number; fiveHour: number }) {
  const until = Math.min(Date.now(), Date.parse(`${end}T23:59:59Z`));
  let weekReset = firstReset;
  let fiveReset = 0;
  let week = 0;
  let five = 0;
  mkdirSync(join(dir, "limits", source), { recursive: true });
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= until; t += 20 * 60_000) {
    while (t >= weekReset) {
      weekReset += WINDOW_MS.sevenDay;
      week = 0;
    }
    if (t >= fiveReset) {
      fiveReset = t + WINDOW_MS.fiveHour;
      five = 0;
    }
    if (rand() < 0.5) continue;
    week = Math.min(100, week + perHour.week * (0.3 + rand()));
    five = Math.min(100, five + perHour.fiveHour * (0.3 + rand()));
    const ts = new Date(t).toISOString();
    const sample: LimitSample = {
      id: `${source}:limits:${ts}`,
      ts,
      source,
      fiveHour: { usedPercent: Math.round(five), resetsAt: new Date(fiveReset).toISOString() },
      sevenDay: { usedPercent: Math.round(week), resetsAt: new Date(weekReset).toISOString() },
    };
    appendFileSync(limitsFile(dir, source, ts.slice(0, 10)), `${JSON.stringify(sample)}\n`);
  }
}
if (!values["no-limits"]) {
  const startMs = Date.parse(`${start}T00:00:00Z`);
  writeLimits("claude-code", startMs + 2.4 * 86_400_000, { week: 0.5, fiveHour: 4 });
  writeLimits("codex", startMs + 4.7 * 86_400_000, { week: 0.25, fiveHour: 2.5 });
}

writeFileSync(
  join(dir, "config.json"),
  `${JSON.stringify(
    {
      timezone: "UTC",
      dataDir: resolve(dir),
      initiatives: [
        { date: initiativeA, name: "作り物の施策 A：確認の要らない操作を許可した" },
        { date: initiativeB, name: "作り物の施策 B：完了の条件を依頼に書いた" },
      ],
    },
    null,
    2,
  )}\n`,
);
process.stdout.write(`wrote made-up data for ${start} to ${end} in ${resolve(dir)}\n`);
