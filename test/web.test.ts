import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DAILY_SCHEMA_VERSION, emptyByStarter, type Metrics } from "../src/aggregate/daily.ts";
import { parseConfig } from "../src/config.ts";
import {
  autonomyEffects,
  buildModel,
  type DailyFile,
  firstDateNeeded,
  isClearChange,
  type LoadResult,
  loadDaily,
  type Model,
  parseRange,
  parseView,
  type WeekPoint,
} from "../src/web/model.ts";
import { autonomyAnswer, esc, fmtDuration, hoursLabel, niceScale, renderPage } from "../src/web/page.ts";
import { createWebServer } from "../src/web/server.ts";

function metrics(over: Partial<Metrics> = {}): Metrics {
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
    ...over,
  };
}

/** A made-up day: `n` interventions, `req` of them requests, the rest acks, all at 10 o'clock, in one project. */
function day(date: string, n: number, req: number, waitMs: number | null, extra: Partial<DailyFile> = {}): DailyFile {
  const byCategory: Record<string, number> = {};
  if (req > 0) byCategory.request = req;
  if (n - req > 0) byCategory.ack = n - req;
  const byHour = Array.from({ length: 24 }, () => 0);
  byHour[10] = n;
  const m = metrics({
    interventions: n,
    byCategory,
    byWorkType: { dev: { interventions: n, byCategory: { ...byCategory } } },
    byHour,
    wait: { count: waitMs === null ? 0 : n, medianMs: waitMs, p90Ms: waitMs, away: 0, noPriorReply: 0 },
    tokens: { input: 0, output: 0, cacheCreation5m: 0, cacheCreation1h: 0, cacheRead: n * 1000, total: n * 1000 },
    costUsd: n * 0.01,
  });
  return {
    schemaVersion: DAILY_SCHEMA_VERSION,
    date,
    timezone: "UTC",
    pricingSource: "bundled",
    totals: m,
    projects: { "/home/demo/work/alpha": m },
    models: {},
    ...extra,
  };
}

const KPI = { lateNightHours: { from: 22, to: 3 }, lowDayInterventions: 5 };

function loaded(...days: DailyFile[]): LoadResult {
  return { days: new Map(days.map((d) => [d.date, d])), problems: [] };
}

test("the web settings default to loopback and initiatives are checked", () => {
  const c = parseConfig({}, {});
  assert.deepEqual(c.web, {
    host: "127.0.0.1",
    port: 8787,
    lateNightHours: { from: 22, to: 3 },
    lowDayInterventions: 5,
  });
  assert.deepEqual(c.initiatives, []);
  const d = parseConfig(
    {
      web: { host: "0.0.0.0", port: 9000 },
      initiatives: [
        { date: "2026-11-20", name: " later " },
        { date: "2026-11-10", name: "earlier" },
      ],
    },
    {},
  );
  assert.deepEqual(d.web, { ...c.web, host: "0.0.0.0", port: 9000 });
  assert.deepEqual(
    d.initiatives.map((i) => i.name),
    ["earlier", "later"],
  );
  assert.throws(() => parseConfig({ web: { port: 70000 } }, {}), /web.port/);
  assert.deepEqual(parseConfig({ web: { lateNightHours: { from: 0, to: 5 }, lowDayInterventions: 0 } }, {}).web, {
    host: "127.0.0.1",
    port: 8787,
    lateNightHours: { from: 0, to: 5 },
    lowDayInterventions: 0,
  });
  assert.throws(() => parseConfig({ web: { lateNightHours: { from: 22, to: 24 } } }, {}), /lateNightHours.to/);
  assert.throws(() => parseConfig({ web: { lateNightHours: { from: 3, to: 3 } } }, {}), /must differ/);
  assert.throws(() => parseConfig({ web: { lateNightHours: { from: 22 } } }, {}), /lateNightHours.to/);
  assert.throws(() => parseConfig({ web: { lowDayInterventions: 2.5 } }, {}), /lowDayInterventions/);
  assert.throws(() => parseConfig({ web: { bind: "x" } }, {}), /unknown key/);
  assert.throws(() => parseConfig({ initiatives: [{ date: "2026-13-01", name: "x" }] }, {}), /YYYY-MM-DD/);
  assert.throws(() => parseConfig({ initiatives: [{ date: "2026-11-01", name: "" }] }, {}), /name/);
});

test("the wait times compare the last 7 days with the 7 days before", () => {
  const model = buildModel({
    load: loaded(
      day("2026-11-17", 20, 10, 60_000),
      day("2026-11-20", 8, 2, 120_000),
      day("2026-11-24", 7, 7, 30_000),
      day("2026-11-30", 7, 0, 90_000),
    ),
    today: "2026-11-30",
    range: 28,
    kpi: KPI,
    initiatives: [],
  });
  const h = model.headline;
  assert.deepEqual(h.week, { from: "2026-11-24", to: "2026-11-30" });
  // Medians weighted by their counts: (7*30s + 7*90s) / 14 and (20*60s + 8*120s) / 28.
  assert.deepEqual(h.waitMedianMs, { current: 60_000, previous: Math.round((20 * 60_000 + 8 * 120_000) / 28) });
  assert.equal(model.outcomes, null);
  const html = renderPage(model);
  assert.match(html, /<dt>待ち時間の中央値、直近 7 日（11\/24〜11\/30）<\/dt><dd>1 分<\/dd>/);
  // 60 s against 77 s is a clear change, so it gets an arrow and says which way.
  assert.match(html, /<span class="moved"><span aria-hidden="true">↓<\/span> 17 秒短い<\/span>（前の 7 日 1\.3 分）/);
  assert.doesNotMatch(html, /介入 1 回あたりのマージされた PR/);
});

/** Working time of the sessions a person, a tool and a bot started. */
type Work = [human: number, auto: number, bot: number];
function worked([human, auto, bot]: Work): Metrics["byStarter"] {
  const s = emptyByStarter();
  s.human.durationMs = human;
  s.auto.durationMs = auto;
  s.bot.durationMs = bot;
  return s;
}

/** A made-up day with every category, some working time and interventions at the given hours. */
function kpiDay(
  date: string,
  byCategory: Record<string, number>,
  work: Work,
  hours: Record<number, number>,
): DailyFile {
  const d = day(date, 0, 0, null);
  const n = Object.values(byCategory).reduce((a, b) => a + b, 0);
  const byHour = Array.from({ length: 24 }, (_, h) => hours[h] ?? 0);
  d.totals = metrics({ interventions: n, byCategory, byHour, byStarter: worked(work) });
  d.projects = { "/home/demo/work/alpha": d.totals };
  return d;
}

test("the 7-day ratios pool the numerators and the interventions of the 7 days", () => {
  const model = buildModel({
    load: loaded(
      // The week before: 2026-11-17 .. 2026-11-23.
      kpiDay("2026-11-18", { request: 6, operation: 2, ack: 2 }, [60, 30, 500], { 10: 8, 23: 2 }),
      kpiDay("2026-11-21", { request: 2, pushback: 1, status: 1 }, [10, 0, 0], { 1: 2, 14: 2 }),
      // The last week: 2026-11-24 .. 2026-11-30.
      kpiDay("2026-11-25", { request: 9, ack: 1, unclassified: 4 }, [30, 70, 900], { 9: 10, 22: 2, 3: 2 }),
      kpiDay("2026-11-30", { request: 3, operation: 3 }, [0, 6, 0], { 2: 1, 21: 5 }),
    ),
    today: "2026-11-30",
    range: 28,
    initiatives: [],
    kpi: KPI,
  });
  const avg = (date: string) => model.trend.find((p) => p.date === date)?.avg;
  // Extraneous: operation, ack, pushback and status. Unclassified ones are in the total only.
  // 22, 23, 0, 1 and 2 o'clock are late night; 3 o'clock is not. Days without a file count as 0 interventions.
  assert.deepEqual(avg("2026-11-30"), {
    interventionsPerDay: 20 / 7,
    extraneousShare: 4 / 20,
    // 70 + 6 of 100 + 6: bots are left out of both.
    autonomy: 76 / 106,
    lateNightShare: 3 / 20,
  });
  assert.deepEqual(avg("2026-11-23"), {
    interventionsPerDay: 14 / 7,
    extraneousShare: 6 / 14,
    autonomy: 30 / 100,
    lateNightShare: 4 / 14,
  });

  const early = buildModel({
    load: loaded(kpiDay("2026-11-30", { request: 2 }, [0, 0, 0], { 4: 1, 5: 1 })),
    today: "2026-11-30",
    range: 14,
    initiatives: [],
    kpi: { lateNightHours: { from: 0, to: 5 }, lowDayInterventions: 5 },
  });
  // A window that does not wrap: 0 to 5 o'clock takes 4 o'clock but not 5.
  assert.equal(early.trend.at(-1)?.avg.lateNightShare, 0.5);
});

/** A made-up day with interventions, working time and, unless `prs` is null, GitHub outcomes. */
function prDay(date: string, n: number, work: Work, prs: [merged: number, manual: number] | null): DailyFile {
  const d = day(date, n, n, null, prs ? { outcomes: { github: { mergedPrs: prs[0], manualMerges: prs[1] } } } : {});
  d.totals.byStarter = worked(work);
  return d;
}

test("the weekly chart pools each week from Monday, and marks the week in progress", () => {
  const model = buildModel({
    load: loaded(
      // The weeks of the request: 787 interventions with 13 PRs, then 707 with 20.
      prDay("2026-11-16", 400, [90, 10, 0], [6, 6]),
      prDay("2026-11-22", 387, [10, 90, 400], [7, 7]),
      prDay("2026-11-23", 707, [75, 25, 0], [20, 18]),
      // This week, in progress: a day without GitHub data is left out of the PR ratio only.
      prDay("2026-11-30", 50, [40, 0, 0], [1, 1]),
      prDay("2026-12-01", 30, [0, 10, 0], null),
    ),
    today: "2026-12-01",
    range: 14,
    kpi: KPI,
    initiatives: [
      { date: "2026-11-01", name: "before the first week" },
      { date: "2026-11-16", name: "before the range" },
      { date: "2026-11-25", name: "a Wednesday" },
    ],
  });
  const w = model.weeks;
  // At least 12 weeks are wanted, but the weeks before the first file are left out.
  assert.deepEqual(
    w.map((x) => [x.from, x.to, x.partial, x.days]),
    [
      ["2026-11-16", "2026-11-22", false, 2],
      ["2026-11-23", "2026-11-29", false, 1],
      ["2026-11-30", "2026-12-06", true, 2],
    ],
  );
  assert.equal(w[0]?.interventions, 787);
  assert.equal(w[0]?.pr?.merged, 13);
  assert.equal(w[0]?.pr?.per100?.toFixed(2), "1.65");
  assert.equal(w[1]?.pr?.per100?.toFixed(2), "2.83");
  assert.equal(w[0]?.autonomy?.toFixed(3), (100 / 200).toFixed(3));
  // All merges by hand: no merge was left to automation. 2 of 20 were not by hand.
  assert.equal(w[0]?.pr?.autoShare, 0);
  assert.equal(w[1]?.pr?.autoShare, 0.1);
  // 2026-12-01 has no GitHub data: 1 PR over the 50 interventions of 2026-11-30, but autonomy over both days.
  assert.deepEqual(w[2]?.pr && { days: w[2].pr.days, interventions: w[2].pr.interventions, per100: w[2].pr.per100 }, {
    days: 1,
    interventions: 50,
    per100: 2,
  });
  assert.equal(w[2]?.autonomy, 10 / 50);

  const html = renderPage(model);
  assert.match(html, /自動化の進み具合/);
  // The weekly chart reaches back before the range of 14 days, and so do its initiatives.
  assert.deepEqual(
    model.weekInitiatives.map((i) => i.name),
    ["before the range", "a Wednesday"],
  );
  assert.deepEqual(
    model.initiatives.map((i) => i.name),
    ["a Wednesday"],
  );
  // One initiative keeps its number on every chart.
  assert.deepEqual(
    model.initiatives.map((i) => i.n),
    [2],
  );
  // An initiative's line is at the start of its day: the second of three weeks, two days in.
  const weekly = html.slice(0, html.indexOf('aria-labelledby="h-cat"'));
  assert.match(weekly, /class="mark" style="left:0%"/);
  assert.match(weekly, /class="mark" style="left:42\.86%"/);
  assert.match(html, /<dt>介入 100 回あたりの PR、先週（11\/23〜11\/29）<\/dt><dd>2\.8<\/dd>/);
  assert.match(html, /<dt>その前の週（11\/16〜11\/22）<\/dt><dd>1\.7<\/dd>/);
  assert.match(html, /<dt>今週（途中、2 日分）<\/dt><dd>2<\/dd>/);
  assert.match(html, /<dt>先週の手動でないマージ<\/dt><dd>10%（2\/20 件）<\/dd>/);
  assert.match(html, /class="pt open"/);
  assert.match(html, /class="dash"/);
  assert.match(html, /資料作りや調査のように PR にならない仕事は入らない/);
  assert.match(html, /<th scope="row">2026-11-30（途中）<\/th><td class="n">2<\/td><td class="n">80<\/td>/);
});

/**
 * The pieces of line the paths of a chart draw, as [x1, y1, x2, y2], by the class of the path. A move draws
 * nothing, so however a path is written or split, only what it draws is compared.
 */
function drawnSegments(html: string): Record<string, number[][]> {
  const out: Record<string, number[][]> = {};
  for (const [tag] of html.matchAll(/<path\b[^>]*>/g)) {
    // Every path is read, whatever the order of its attributes; one without a line to read fails the test.
    const d = /\sd="([^"]*)"/.exec(tag)?.[1];
    assert.ok(d, `a path without d: ${tag}`);
    const key = /\sclass="([^"]*)"/.exec(tag)?.[1] ?? "solid";
    out[key] ??= [];
    const list = out[key];
    let at: [number, number] | null = null;
    const commands = [...d.matchAll(/([A-Za-z])([^A-Za-z]*)/g)];
    for (const [, cmd, args] of commands) {
      const n = (args as string)
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      assert.ok(
        (cmd === "M" || cmd === "L") && n.length >= 2 && n.length % 2 === 0 && n.every(Number.isFinite),
        `cannot read ${d}`,
      );
      // After the first pair, every further pair draws a line, also after M, as in SVG.
      for (let k = 0; k < n.length; k += 2) {
        const p: [number, number] = [n[k] as number, n[k + 1] as number];
        if ((cmd === "L" || k > 0) && at) list.push([...at, ...p]);
        at = p;
      }
    }
  }
  out.solid ??= [];
  return out;
}

test("a week without GitHub data has no PR value, and a week without PRs has no share of merges", () => {
  const model = buildModel({
    load: loaded(
      prDay("2026-11-09", 10, [5, 5, 0], [2, 2]),
      // No daily file at all in the week of 2026-11-16: a gap, not a zero.
      prDay("2026-11-23", 10, [5, 5, 0], null),
      // No interventions and no merges: still 0 merges per 100 interventions.
      prDay("2026-11-30", 0, [0, 0, 0], [0, 0]),
      prDay("2026-12-07", 10, [5, 5, 0], [1, 1]),
    ),
    today: "2026-12-08",
    range: 28,
    kpi: KPI,
    initiatives: [],
  });
  const w = model.weeks;
  assert.deepEqual(
    w.map((x) => [x.from, x.partial]),
    [
      ["2026-11-09", false],
      ["2026-11-16", false],
      ["2026-11-23", false],
      ["2026-11-30", false],
      ["2026-12-07", true],
    ],
  );
  assert.equal(w[1]?.days, 0);
  assert.equal(w[1]?.autonomy, null);
  assert.equal(w[1]?.pr, null);
  assert.equal(w[2]?.pr, null);
  assert.equal(w[3]?.pr?.per100, 0);
  assert.equal(w[3]?.pr?.autoShare, null);
  assert.equal(w[4]?.pr?.per100, 10);
  const html = renderPage(model);
  const prChart = html.slice(
    html.indexOf("介入 100 回あたりのマージされた PR</h3>"),
    html.indexOf("自走度（作業時間のうち、自動で始まったセッションの割合）</h3>"),
  );
  // Axis 0 to 20. The solid line breaks at the two weeks without a value: nothing is drawn from the week of
  // 11-09 to the one of 11-30, and the dashed piece goes from there into the week in progress.
  assert.deepEqual(drawnSegments(prChart), {
    solid: [],
    dash: [[3.5, 100, 4.5, 50]],
  });
  assert.match(
    html,
    /<th scope="row">2026-11-23<\/th><td class="n">1<\/td><td class="n">10<\/td><td class="n">—<\/td>/,
  );

  const noGithub = renderPage(
    buildModel({
      load: loaded(prDay("2026-11-30", 10, [5, 5, 0], null)),
      today: "2026-11-30",
      range: 14,
      kpi: KPI,
      initiatives: [],
    }),
  );
  assert.match(noGithub, /GitHub の成果がまだ記録されていない/);
  assert.match(noGithub, /自走度（作業時間のうち、自動で始まったセッションの割合）/);
});

test("the weekly tokens leave out cache reads, are stacked by starter, and share the weeks and initiatives with the autonomy", () => {
  const tokens = (d: DailyFile, starter: "human" | "auto" | "bot", n: number) => {
    const t = d.totals.byStarter[starter].tokens;
    Object.assign(t, {
      input: n,
      output: n,
      cacheCreation5m: n,
      cacheCreation1h: n,
      cacheRead: 1e9,
      total: 4 * n + 1e9,
    });
  };
  const a = prDay("2026-11-16", 10, [30, 10, 0], null);
  tokens(a, "human", 10);
  tokens(a, "auto", 5);
  const b = prDay("2026-11-18", 0, [0, 0, 60], null);
  tokens(b, "bot", 20);
  tokens(b, "auto", 5);
  const c = prDay("2026-11-30", 0, [0, 0, 60], null);
  tokens(c, "bot", 10);
  const model = buildModel({
    load: loaded(a, b, c),
    today: "2026-12-01",
    range: 14,
    kpi: KPI,
    initiatives: [{ date: "2026-11-25", name: "a Wednesday" }],
  });
  assert.deepEqual(model.weeks[0]?.newTokens, { human: 40, auto: 40, bot: 80 });
  assert.deepEqual(model.weeks[0]?.workMs, { human: 30, auto: 10, bot: 60 });
  assert.equal(model.weeks[0]?.autonomy, 0.25);
  // Only a bot worked in the last week: tokens, but no autonomy.
  assert.equal(model.weeks[2]?.autonomy, null);

  const page = renderPage(model);
  const lead = page.slice(page.indexOf('aria-labelledby="h-weekly-trend"'), page.indexOf('aria-labelledby="h-cat"'));
  const from = (title: string) => lead.indexOf(`${title}</h3>`);
  const split = from("トークン（キャッシュの読み込みを除く）");
  const autonomy = lead.slice(from("自走度（作業時間のうち、自動で始まったセッションの割合）"), split);
  const stacked = lead.slice(split);
  const marks = (html: string) => html.match(/class="mark"[^>]*>/g);
  const axis = (html: string) => html.match(/<div class="xaxis".*?<\/div>/)?.[0];
  assert.equal(marks(autonomy)?.length, 1);
  assert.deepEqual(marks(stacked), marks(autonomy));
  assert.ok(axis(stacked));
  assert.equal(axis(stacked), axis(autonomy));
  assert.match(stacked, /11\/16〜11\/22の週 160 トークン\n人が始めた 40\n自動 40\nbot 80/);
  // The axis goes to 200: 40, 40 and 80 of it, then the week in progress, faded, with the bot's 40.
  assert.deepEqual(
    [...stacked.matchAll(/class="seg" style="height:([\d.]+)%/g)].map((m) => Number(m[1])),
    [20, 20, 40, 20],
  );
  assert.equal((stacked.match(/class="col part"/g) ?? []).length, 1);
  assert.match(lead, /<td class="n">25%<\/td>/);
});

test("the trend has each day's values and the 7-day moving average, and marks days with few interventions", () => {
  const model = buildModel({
    load: loaded(
      // Before the range: still part of the first moving averages.
      kpiDay("2026-11-16", { request: 2, ack: 8 }, [90, 10, 0], { 23: 10 }),
      kpiDay("2026-11-17", { request: 8, ack: 2 }, [60, 40, 300], { 10: 10 }),
      kpiDay("2026-11-20", { request: 1, operation: 1 }, [0, 100, 0], { 0: 2 }),
      kpiDay("2026-11-23", { request: 4, status: 6 }, [100, 0, 0], { 11: 10 }),
    ),
    today: "2026-11-30",
    range: 14,
    initiatives: [],
    kpi: KPI,
  });
  const at = (date: string) => model.trend.find((p) => p.date === date);
  assert.equal(model.trend.length, 14);
  assert.equal(model.trend[0]?.date, "2026-11-17");

  // 2026-11-17: the window 11-11 .. 11-17 holds 11-16 and 11-17.
  assert.deepEqual(at("2026-11-17")?.day, {
    interventionsPerDay: 10,
    extraneousShare: 0.2,
    autonomy: 40 / 100,
    lateNightShare: 0,
  });
  assert.deepEqual(at("2026-11-17")?.avg, {
    interventionsPerDay: 20 / 7,
    extraneousShare: 10 / 20,
    autonomy: 50 / 200,
    lateNightShare: 10 / 20,
  });
  assert.equal(at("2026-11-17")?.low, false);

  // 2026-11-20 has 2 interventions, under the threshold of 5.
  assert.equal(at("2026-11-20")?.low, true);
  assert.deepEqual(at("2026-11-20")?.avg, {
    interventionsPerDay: 22 / 7,
    extraneousShare: 11 / 22,
    autonomy: 150 / 300,
    lateNightShare: 12 / 22,
  });

  // A day without a file has no value of its own, and is low.
  assert.deepEqual(at("2026-11-21")?.day, {
    interventionsPerDay: null,
    extraneousShare: null,
    autonomy: null,
    lateNightShare: null,
  });
  assert.equal(at("2026-11-21")?.low, true);

  // 2026-11-23: the window 11-17 .. 11-23; 11-16 has dropped out.
  assert.deepEqual(at("2026-11-23")?.avg, {
    interventionsPerDay: 22 / 7,
    extraneousShare: 9 / 22,
    autonomy: 140 / 300,
    lateNightShare: 2 / 22,
  });
  // 2026-11-30: the window 11-24 .. 11-30 has no file at all.
  assert.deepEqual(at("2026-11-30")?.avg, {
    interventionsPerDay: null,
    extraneousShare: null,
    autonomy: null,
    lateNightShare: null,
  });

  const page = renderPage(model);
  // The section of the trend only: the weekly chart above it has points of its own.
  const html = page.slice(page.indexOf('aria-labelledby="h-trend"'), page.indexOf('aria-labelledby="h-more"'));
  // One point per series on each day with interventions; the low day's points are faded.
  assert.equal((html.match(/class="pt"/g) ?? []).length, 2 * 3);
  assert.equal((html.match(/class="pt low"/g) ?? []).length, 3);
  assert.match(html, /<path d="M0\.5 /);
});

test("the chart of categories shows shares by default and counts with ?view=count", () => {
  const model = buildModel({
    load: loaded(
      kpiDay("2026-11-30", { request: 6, ack: 2 }, [0, 0, 0], {}),
      kpiDay("2026-11-29", { request: 1 }, [0, 0, 0], {}),
    ),
    today: "2026-11-30",
    range: 14,
    initiatives: [],
    kpi: KPI,
  });
  const share = renderPage(model);
  assert.match(share, /介入の内訳（日ごと、区分ごとの割合）/);
  assert.match(share, /class="seg" style="height:75%;background:var\(--ink\)"/);
  assert.match(share, /class="seg" style="height:25%;background:var\(--x2\)"/);
  // The day with 1 intervention is faded.
  assert.match(share, /<div class="col low" title="2026-11-29/);
  assert.match(
    share,
    /<th scope="row">2026-11-30<\/th><td class="n">75%<\/td><td class="n">25%<\/td><td class="n">8<\/td>/,
  );
  assert.match(share, /<a aria-current="page" href="\?days=14">割合<\/a><a href="\?days=14&amp;view=count">件数<\/a>/);

  const count = renderPage(model, { view: "count" });
  assert.match(count, /介入の内訳（日ごと、件数）/);
  assert.doesNotMatch(count, /class="col low"/);
  assert.match(
    count,
    /<th scope="row">2026-11-30<\/th><td class="n">6<\/td><td class="n">2<\/td><td class="n">8<\/td>/,
  );
  // The range links keep the view, and the view links keep the range.
  assert.match(count, /<a href="\?days=28&amp;view=count">28 日<\/a>/);
  assert.match(count, /<a href="\?days=14">割合<\/a><a aria-current="page" href="\?days=14&amp;view=count">件数<\/a>/);
});

test("a week without any daily file has no value rather than zero", () => {
  const model = buildModel({
    load: loaded(day("2026-11-30", 7, 7, null)),
    today: "2026-11-30",
    range: 14,
    kpi: KPI,
    initiatives: [],
  });
  assert.equal(model.trend.at(-1)?.avg.interventionsPerDay, 1);
  assert.equal(model.trend.at(-8)?.avg.interventionsPerDay, null);
  assert.equal(model.headline.waitMedianMs.current, null);
});

test("charts, heatmap, work types and projects are built from the days in range", () => {
  const model = buildModel({
    load: loaded(day("2026-11-01", 99, 99, 1), day("2026-11-23", 4, 1, 60_000), day("2026-11-30", 6, 3, 180_000)),
    today: "2026-11-30",
    range: 14,
    kpi: KPI,
    initiatives: [
      { date: "2026-11-02", name: "out of range" },
      { date: "2026-11-25", name: "in range" },
    ],
  });
  assert.equal(model.bars.length, 14);
  assert.equal(model.range.from, "2026-11-17");
  assert.deepEqual(model.categories, ["request", "ack"]);
  assert.equal(model.totals.interventions, 10);
  // 2026-11-23 and 2026-11-30 are Mondays.
  assert.equal(model.heatmap[0]?.[10], 10);
  assert.deepEqual(model.workTypes, [
    { workType: "dev", interventions: 10, pushback: 0, byCategory: { request: 4, ack: 6 } },
  ]);
  assert.equal(model.projects[0]?.waitMedianMs, Math.round((4 * 60_000 + 6 * 180_000) / 10));
  assert.deepEqual(
    model.initiatives.map((i) => i.name),
    ["in range"],
  );
});

test("outcomes appear only when the daily data has them", () => {
  const withGithub = buildModel({
    load: loaded(
      day("2026-11-29", 10, 5, 1000, { outcomes: { github: { mergedPrs: 2, manualMerges: 1 } } }),
      day("2026-11-30", 10, 5, 1000),
    ),
    today: "2026-11-30",
    range: 14,
    kpi: KPI,
    initiatives: [],
  });
  assert.equal(withGithub.outcomes?.unit, "mergedPrs");
  assert.equal(withGithub.outcomes?.mergedPrs, 2);
  assert.equal(withGithub.outcomes?.itemsCompleted, null);
  const html = renderPage(withGithub);
  assert.match(html, /介入 100 回あたりのマージされた PR/);
  assert.match(html, /成果（期間の合計）/);
  assert.doesNotMatch(html, /完了した項目</);

  const orcaOnly = buildModel({
    load: loaded(day("2026-11-30", 4, 4, 1000, { outcomes: { orca: { itemsCompleted: 3 } } })),
    today: "2026-11-30",
    range: 14,
    kpi: KPI,
    initiatives: [],
  });
  assert.equal(orcaOnly.outcomes?.unit, "itemsCompleted");
  assert.equal(orcaOnly.totals.outcomes, 3);

  const none = renderPage(
    buildModel({
      load: loaded(day("2026-11-30", 4, 4, 1000)),
      today: "2026-11-30",
      range: 14,
      kpi: KPI,
      initiatives: [],
    }),
  );
  // The weekly chart says how to start counting PRs; the totals and the tokens per PR are not shown.
  assert.match(none, /GitHub の成果がまだ記録されていない/);
  assert.doesNotMatch(none, /成果（期間の合計）/);
  assert.doesNotMatch(none, /PR 1 件あたり/);
});

test("the cost says when some responses had no price", () => {
  const d = day("2026-11-30", 2, 2, 1000);
  d.totals.unpricedResponses = 3;
  d.projects = { "/home/demo/work/alpha": { ...d.totals, unpricedResponses: 3 } };
  const model = buildModel({ load: loaded(d), today: "2026-11-30", range: 14, kpi: KPI, initiatives: [] });
  assert.equal(model.totals.unpricedResponses, 3);
  const html = renderPage(model);
  assert.match(html, /\$0\.02 以上/);
  assert.match(html, /価格表に無いモデルの応答が 3 件/);
  assert.doesNotMatch(
    renderPage(
      buildModel({
        load: loaded(day("2026-11-30", 2, 2, 1000)),
        today: "2026-11-30",
        range: 14,
        kpi: KPI,
        initiatives: [],
      }),
    ),
    /以上|価格表に無い/,
  );
});

test("days after today are ignored, also when deciding what an outcome is", () => {
  const model = buildModel({
    load: loaded(
      day("2026-11-30", 4, 4, 1000, { outcomes: { orca: { itemsCompleted: 2 } } }),
      day("2026-12-05", 9, 9, 1000, { outcomes: { github: { mergedPrs: 5 } } }),
    ),
    today: "2026-11-30",
    range: "all",
    kpi: KPI,
    initiatives: [],
  });
  assert.equal(model.lastDataDate, "2026-11-30");
  assert.equal(model.range.to, "2026-11-30");
  assert.equal(model.outcomes?.unit, "itemsCompleted");
  assert.equal(model.totals.outcomes, 2);
  assert.equal(model.totals.interventions, 4);
});

test("the page shows every chart and table, escapes names and loads nothing from elsewhere", () => {
  const evil = "/home/demo/<script>alert(1)</script>";
  const d = day("2026-11-30", 5, 2, 120_000);
  d.totals.byCategory[evil] = 1;
  d.totals.byCategory.pushback = 1;
  d.totals.byCategory.mystery = 1;
  const html = renderPage(
    buildModel({
      load: loaded(d),
      today: "2026-11-30",
      range: 28,
      kpi: KPI,
      initiatives: [{ date: "2026-11-30", name: "Allow <b>bold</b> ops" }],
    }),
  );
  for (const title of [
    "自動化の進み具合",
    "深夜（22 時〜翌 3 時）の介入の割合",
    "待ち時間の中央値",
    "読み方",
    "介入の内訳（日ごと、区分ごとの割合）",
    "比率と自走度の推移",
    "仕事の種類ごとの介入と差し戻し",
    "曜日 × 時刻の介入",
    "トークンの推移（日ごと）",
  ]) {
    assert.ok(html.includes(title), title);
  }
  assert.doesNotMatch(html, /<script/i);
  assert.match(html, /&#60;script&#62;/);
  assert.match(html, /Allow &#60;b&#62;bold&#60;\/b&#62; ops/);
  assert.match(html, /class="mark"/);
  assert.match(html, /mystery/);
  assert.doesNotMatch(html, /(?:src|href)="(?:https?:)?\/\//);
  assert.doesNotMatch(html, /@import|url\(/);
});

test("with no data the page says how to make it", () => {
  const html = renderPage(buildModel({ load: loaded(), today: "2026-11-30", range: 28, kpi: KPI, initiatives: [] }));
  assert.match(html, /データがありません/);
  assert.match(html, /kanten collect/);
});

test("loadDaily reads daily files from a date on and reports broken ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "kanten-web-"));
  assert.deepEqual(loadDaily(dir, null), { days: new Map(), problems: [] });
  mkdirSync(join(dir, "daily"));
  writeFileSync(join(dir, "daily", "2026-11-01.json"), JSON.stringify(day("2026-11-01", 1, 1, null)));
  writeFileSync(join(dir, "daily", "2026-11-29.json"), JSON.stringify(day("2026-11-29", 1, 1, null)));
  writeFileSync(join(dir, "daily", "2026-11-30.json"), "{not json");
  writeFileSync(join(dir, "daily", "2026-11-28.json"), JSON.stringify({ schemaVersion: 99 }));
  writeFileSync(join(dir, "daily", "notes.txt"), "ignored");
  const noTokens = day("2026-11-27", 1, 1, null);
  delete (noTokens.totals as Partial<Metrics>).tokens;
  writeFileSync(join(dir, "daily", "2026-11-27.json"), JSON.stringify(noTokens));
  const noStarter = day("2026-11-24", 1, 1, null);
  delete (noStarter.totals as Partial<Metrics>).byStarter;
  writeFileSync(join(dir, "daily", "2026-11-24.json"), JSON.stringify(noStarter));
  const badProject = day("2026-11-26", 1, 1, null);
  badProject.projects["/x"] = { interventions: 1 } as Metrics;
  writeFileSync(join(dir, "daily", "2026-11-26.json"), JSON.stringify(badProject));
  writeFileSync(join(dir, "daily", "2026-11-25.json"), "null");
  writeFileSync(join(dir, "daily", "2026-11-31.json"), JSON.stringify(day("2026-11-31", 1, 1, null)));
  const r = loadDaily(dir, "2026-11-10");
  assert.deepEqual([...r.days.keys()], ["2026-11-29"]);
  assert.equal(r.problems.length, 7);
  assert.match(r.problems.join("\n"), /2026-11-24\.json: missing or malformed totals/);
  assert.match(r.problems.join("\n"), /2026-11-31\.json: not a real date/);
  assert.match(r.problems.join("\n"), /2026-11-27\.json: missing or malformed totals/);
  assert.match(r.problems.join("\n"), /2026-11-26\.json: missing or malformed projects\["\/x"\]/);
  assert.match(r.problems.join("\n"), /2026-11-28\.json: unsupported schemaVersion 99/);
  assert.match(r.problems.join("\n"), /2026-11-30\.json/);
});

test("small helpers", () => {
  assert.equal(parseRange("90"), 90);
  assert.equal(parseRange("all"), "all");
  assert.equal(parseRange("7"), 28);
  assert.equal(parseRange(null), 28);
  // The range, the 6 days before it for the moving averages, the two weeks of the wait times, the 12 weeks of
  // the weekly chart and the month before for the tokens of the month; a longer range reaches further back.
  assert.equal(firstDateNeeded("2026-11-30", 14), "2026-09-14");
  assert.equal(firstDateNeeded("2026-12-02", 14), "2026-09-14");
  assert.equal(firstDateNeeded("2026-11-30", 90), "2026-08-27");
  assert.equal(firstDateNeeded("2026-11-30", "all"), null);
  assert.equal(parseView("count"), "count");
  assert.equal(parseView(null), "share");
  assert.equal(hoursLabel({ from: 22, to: 3 }), "22 時〜翌 3 時");
  assert.equal(hoursLabel({ from: 0, to: 5 }), "0 時〜5 時");
  assert.deepEqual(niceScale(42), { max: 60, ticks: [0, 20, 40, 60] });
  assert.deepEqual(niceScale(50), { max: 60, ticks: [0, 20, 40, 60] });
  assert.deepEqual(niceScale(0), { max: 1, ticks: [0, 1] });
  assert.equal(fmtDuration(45_000), "45 秒");
  assert.equal(fmtDuration(4.25 * 60_000), "4.3 分");
  assert.equal(fmtDuration(90 * 60_000), "1.5 時間");
  assert.equal(esc(`a&"'<>`), "a&#38;&#34;&#39;&#60;&#62;");
});

test("the server answers the page, a health check, and nothing else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kanten-web-"));
  mkdirSync(join(dir, "daily"));
  writeFileSync(join(dir, "daily", "2026-11-30.json"), JSON.stringify(day("2026-11-30", 3, 1, 1000)));
  const server = createWebServer({
    cost: true,
    dataDir: dir,
    timezone: "UTC",
    kpi: KPI,
    initiatives: [],
    now: () => Date.parse("2026-11-30T12:00:00Z"),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const page = await fetch(`${base}/?days=14`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    const html = await page.text();
    assert.match(html, /期間 2026-11-17 〜 2026-11-30/);
    assert.match(html, /aria-current="page" href="\?days=14"/);
    assert.match(await (await fetch(`${base}/?days=14&view=count`)).text(), /介入の内訳（日ごと、件数）/);
    assert.match(await (await fetch(`${base}/?view=bogus`)).text(), /介入の内訳（日ごと、区分ごとの割合）/);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/daily/2026-11-30.json`)).status, 404);
    assert.equal((await fetch(`${base}/`, { method: "POST" })).status, 405);
    // A request target that is not a valid URL gets a 400 and the server keeps running.
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = connect((server.address() as AddressInfo).port, "127.0.0.1", () => {
        socket.end("GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
      });
      let out = "";
      socket.on("data", (b) => {
        out += b;
      });
      socket.on("end", () => resolve(out));
      socket.on("error", reject);
    });
    assert.match(raw, /^HTTP\/1\.1 400/);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("kanten serve listens on loopback by default and stops on SIGTERM", async () => {
  const root = mkdtempSync(join(tmpdir(), "kanten-web-"));
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ timezone: "UTC", dataDir: join(root, "data"), web: { port: 0 } }));
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const child = spawn(process.execPath, [cli, "serve", "--config", config], { stdio: ["ignore", "pipe", "pipe"] });
  const line = await new Promise<string>((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (b) => {
      out += b;
      if (out.includes("\n")) resolve(out);
    });
    child.once("exit", (code) => reject(new Error(`exited with ${code}`)));
  });
  const url = /on (http:\/\/127\.0\.0\.1:\d+\/)/.exec(line)?.[1];
  assert.ok(url, line);
  const res = await fetch(url);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /データがありません/);
  const code = await new Promise<number | null>((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGTERM");
  });
  assert.equal(code, 0);
});

/** A finished week from the given Monday with the given working time of a person's and a tool's sessions. */
function week(from: string, human: number, auto: number, partial = false): WeekPoint {
  const to = new Date(Date.parse(`${from}T00:00:00Z`) + 6 * 86_400_000).toISOString().slice(0, 10);
  return {
    from,
    to,
    partial,
    days: 7,
    interventions: 10,
    workMs: { human, auto, bot: 0 },
    newTokens: { human: 0, auto: 0, bot: 0 },
    autonomy: human + auto === 0 ? null : auto / (human + auto),
    pr: null,
  };
}

test("an initiative's effect compares the finished weeks on each side, up to the initiatives next to it", () => {
  const weeks = [
    week("2026-10-05", 70, 30),
    week("2026-10-12", 250, 50),
    // Initiative 1 falls on this Wednesday, so this week is on neither side.
    week("2026-10-19", 10, 90),
    week("2026-10-26", 40, 60),
    week("2026-11-02", 0, 0),
    week("2026-11-09", 20, 80),
    // Initiative 2 is on this Monday: the week is after it.
    week("2026-11-16", 10, 40),
    week("2026-11-23", 30, 70, true),
  ];
  const ini = [
    { date: "2026-10-21", name: "a", n: 1 },
    { date: "2026-11-16", name: "b", n: 2 },
  ];
  const [a, b] = autonomyEffects(weeks, ini);
  // Two weeks before, pooled: 80 of 400, not the mean of 30% and 17%.
  assert.deepEqual(a?.before, { from: "2026-10-05", to: "2026-10-18", weeks: 2, autonomy: 0.2 });
  // After it up to initiative 2, leaving out the week with no working time.
  assert.deepEqual(a?.after, { from: "2026-10-26", to: "2026-11-15", weeks: 2, autonomy: 0.7 });
  // The weeks after initiative 1 are the weeks before initiative 2; the week in progress is left out.
  assert.deepEqual(b?.before, { from: "2026-10-26", to: "2026-11-15", weeks: 2, autonomy: 0.7 });
  assert.deepEqual(b?.after, { from: "2026-11-16", to: "2026-11-22", weeks: 1, autonomy: 0.8 });
  // Initiative 1 has a next one, so its side is closed; initiative 2 has a finished week after it.
  assert.equal(a?.afterPending, false);
  assert.equal(b?.afterPending, false);
  // With only the weeks before it, the side after the last initiative is still to come.
  const early = autonomyEffects(weeks.slice(0, 2), ini.slice(0, 1))[0];
  assert.equal(early?.after, null);
  assert.equal(early?.afterPending, true);
  // A finished week after it with no working time does not count as still to come.
  const empty = autonomyEffects([...weeks.slice(0, 2), week("2026-10-26", 0, 0)], ini.slice(0, 1))[0];
  assert.equal(empty?.after, null);
  assert.equal(empty?.afterPending, false);
});

test("the lead sentence answers whether autonomy went up after the last initiative it can compare", () => {
  const ini = (n: number, date: string) => ({ date, name: `施策 ${n} の名前`, n });
  const span = (from: string, to: string, autonomy: number) => ({ from, to, weeks: 2, autonomy });
  const effect = (
    n: number,
    date: string,
    before: number | null,
    after: number | null,
    afterPending = false,
  ): Model["effects"][number] => ({
    initiative: ini(n, date),
    before: before === null ? null : span("2026-11-02", "2026-11-15", before),
    after: after === null ? null : span("2026-11-16", "2026-11-29", after),
    afterPending,
  });
  const answer = (effects: Model["effects"], weeks: WeekPoint[] = [], initiativeCount = effects.length) =>
    autonomyAnswer({ effects, weeks, initiativeCount } as unknown as Model);

  const up = answer([effect(1, "2026-11-16", 0.164, 0.376), effect(2, "2026-12-01", 0.376, null, true)]);
  assert.equal(up.main, "施策 1 のあと、自走度は 16% から 38% に上がった。");
  assert.match(up.sub, /前の 2 週（11\/2〜11\/15）と、あとの 2 週（11\/16〜11\/29）を比べた。/);
  assert.match(up.sub, /施策 2（12\/1）は、あとの週がまだ終わっていないので比べていない。/);

  assert.equal(
    answer([effect(1, "2026-11-16", 0.5, 0.54)]).main,
    "施策 1 のあと、自走度はほぼ変わらない（50% から 54%）。",
  );
  assert.equal(answer([effect(1, "2026-11-16", 0.6, 0.4)]).main, "施策 1 のあと、自走度は 60% から 40% に下がった。");
  // A clear change that whole percents would hide shows a decimal.
  assert.equal(
    answer([effect(1, "2026-11-16", 0.0111, 0.0144)]).main,
    "施策 1 のあと、自走度は 1.1% から 1.4% に上がった。",
  );

  assert.equal(
    answer([effect(1, "2026-12-01", 7, null, true)]).main,
    "施策 1（12/1）は、あとの週がまだ終わっていないので自走度の前後をまだ比べられない。",
  );
  assert.equal(
    answer([effect(1, "2026-11-16", null, 7)]).main,
    "施策 1（11/16）は、前に作業時間のある終わった週が無いので自走度の前後を比べられない。",
  );
  const closed = answer([effect(1, "2026-11-16", 7, null), effect(2, "2026-11-18", null, null)]);
  assert.equal(
    closed.main,
    "施策 2（11/18）は、前にもあとにも作業時間のある終わった週が無いので自走度の前後を比べられない。",
  );
  assert.equal(closed.sub, "施策 1（11/16）は、次の施策までに、作業時間のある終わった週が無いので比べていない。");
  assert.equal(
    answer([effect(1, "2026-11-16", 7, null)]).main,
    "施策 1（11/16）は、あとに作業時間のある終わった週が無いので自走度の前後を比べられない。",
  );
  assert.equal(
    answer([effect(1, "2026-11-16", 0, 0.00001)]).main,
    "施策 1 のあと、自走度は 0% から 0.001% に上がった。",
  );
  assert.equal(
    answer([effect(1, "2026-12-01", null, null, true)]).main,
    "施策 1（12/1）は、前に作業時間のある終わった週が無いので自走度の前後を比べられない。",
  );
  assert.equal(
    answer([effect(1, "2026-11-16", 0.00011, 0.00014)]).main,
    "施策 1 のあと、自走度は 0.011% から 0.014% に上がった。",
  );

  const weeks = [week("2026-11-16", 30, 70), week("2026-11-23", 20, 80), week("2026-11-30", 5, 5, true)];
  const none = answer([], weeks);
  assert.equal(none.main, "施策が登録されていない。直近の終わった週（11/23〜11/29）の自走度は 80%。");
  assert.match(none.sub, /initiatives/);
  const outside = answer([], weeks, 2);
  assert.equal(outside.main, "表示している週には施策が無い。直近の終わった週（11/23〜11/29）の自走度は 80%。");
  assert.match(outside.sub, /期間を長くすると/);
  assert.equal(answer([]).main, "施策が登録されていない。終わった週のデータもまだ無い。");
});

test("a change is a change from a tenth of the earlier value on", () => {
  assert.equal(isClearChange(5, 5.4), false);
  assert.equal(isClearChange(5, 5.5), true);
  assert.equal(isClearChange(5, 4.5), true);
  assert.equal(isClearChange(0, 0), false);
  assert.equal(isClearChange(0, 1), true);
});
