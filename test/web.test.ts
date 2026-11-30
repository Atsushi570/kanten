import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DAILY_SCHEMA_VERSION, type Metrics } from "../src/aggregate/daily.ts";
import { parseConfig } from "../src/config.ts";
import { buildModel, type DailyFile, type LoadResult, loadDaily, parseRange } from "../src/web/model.ts";
import { esc, fmtDuration, niceScale, renderPage, shortPath } from "../src/web/page.ts";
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

function loaded(...days: DailyFile[]): LoadResult {
  return { days: new Map(days.map((d) => [d.date, d])), problems: [] };
}

test("the web settings default to loopback and initiatives are checked", () => {
  const c = parseConfig({}, {});
  assert.deepEqual(c.web, { host: "127.0.0.1", port: 8787 });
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
  assert.deepEqual(d.web, { host: "0.0.0.0", port: 9000 });
  assert.deepEqual(
    d.initiatives.map((i) => i.name),
    ["earlier", "later"],
  );
  assert.throws(() => parseConfig({ web: { port: 70000 } }, {}), /web.port/);
  assert.throws(() => parseConfig({ web: { bind: "x" } }, {}), /unknown key/);
  assert.throws(() => parseConfig({ initiatives: [{ date: "2026-13-01", name: "x" }] }, {}), /YYYY-MM-DD/);
  assert.throws(() => parseConfig({ initiatives: [{ date: "2026-11-01", name: "" }] }, {}), /name/);
});

test("the headline compares the last 7 days with the 7 days before", () => {
  const model = buildModel({
    load: loaded(
      day("2026-11-17", 20, 10, 60_000),
      day("2026-11-20", 8, 2, 120_000),
      day("2026-11-24", 7, 7, 30_000),
      day("2026-11-30", 7, 0, 90_000),
    ),
    today: "2026-11-30",
    range: 28,
    initiatives: [],
  });
  const h = model.headline;
  assert.deepEqual(h.week, { from: "2026-11-24", to: "2026-11-30" });
  assert.deepEqual(h.interventionsPerDay, { current: 2, previous: 4 });
  // Medians weighted by their counts: (7*30s + 7*90s) / 14 and (20*60s + 8*120s) / 28.
  assert.deepEqual(h.waitMedianMs, { current: 60_000, previous: Math.round((20 * 60_000 + 8 * 120_000) / 28) });
  assert.deepEqual(h.requestShare, { current: 0.5, previous: 12 / 28 });
  assert.equal(h.outcomesPerIntervention, null);
  assert.equal(model.outcomes, null);
});

test("a week without any daily file has no value rather than zero", () => {
  const model = buildModel({
    load: loaded(day("2026-11-30", 7, 7, null)),
    today: "2026-11-30",
    range: 14,
    initiatives: [],
  });
  assert.equal(model.headline.interventionsPerDay.current, 1);
  assert.equal(model.headline.interventionsPerDay.previous, null);
  assert.equal(model.headline.waitMedianMs.current, null);
});

test("charts, heatmap, work types and projects are built from the days in range", () => {
  const model = buildModel({
    load: loaded(day("2026-11-01", 99, 99, 1), day("2026-11-23", 4, 1, 60_000), day("2026-11-30", 6, 3, 180_000)),
    today: "2026-11-30",
    range: 14,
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
    initiatives: [],
  });
  assert.equal(withGithub.outcomes?.unit, "mergedPrs");
  assert.equal(withGithub.outcomes?.mergedPrs, 2);
  assert.equal(withGithub.outcomes?.itemsCompleted, null);
  assert.equal(withGithub.headline.outcomesPerIntervention?.current, 0.1);
  const html = renderPage(withGithub);
  assert.match(html, /介入 1 回あたりのマージされた PR/);
  assert.match(html, /成果（期間の合計）/);
  assert.doesNotMatch(html, /完了した項目</);

  const orcaOnly = buildModel({
    load: loaded(day("2026-11-30", 4, 4, 1000, { outcomes: { orca: { itemsCompleted: 3 } } })),
    today: "2026-11-30",
    range: 14,
    initiatives: [],
  });
  assert.equal(orcaOnly.outcomes?.unit, "itemsCompleted");
  assert.equal(orcaOnly.totals.outcomes, 3);

  const none = renderPage(
    buildModel({ load: loaded(day("2026-11-30", 4, 4, 1000)), today: "2026-11-30", range: 14, initiatives: [] }),
  );
  assert.doesNotMatch(none, /成果/);
  assert.doesNotMatch(none, /マージされた PR/);
});

test("the cost says when some responses had no price", () => {
  const d = day("2026-11-30", 2, 2, 1000);
  d.totals.unpricedResponses = 3;
  d.projects = { "/home/demo/work/alpha": { ...d.totals, unpricedResponses: 3 } };
  const model = buildModel({ load: loaded(d), today: "2026-11-30", range: 14, initiatives: [] });
  assert.equal(model.totals.unpricedResponses, 3);
  const html = renderPage(model);
  assert.match(html, /\$0\.02 以上/);
  assert.match(html, /価格表に無いモデルの応答が 3 件/);
  assert.match(html, /価格表に無いモデルの応答 3 件を含まない">\$0\.02 以上/);
  assert.doesNotMatch(
    renderPage(
      buildModel({ load: loaded(day("2026-11-30", 2, 2, 1000)), today: "2026-11-30", range: 14, initiatives: [] }),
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
  d.projects = { [evil]: d.totals };
  d.totals.byCategory.pushback = 1;
  d.totals.byCategory.mystery = 1;
  const html = renderPage(
    buildModel({
      load: loaded(d),
      today: "2026-11-30",
      range: 28,
      initiatives: [{ date: "2026-11-30", name: "Allow <b>bold</b> ops" }],
    }),
    { home: "/home/demo" },
  );
  for (const title of [
    "1 日の介入数",
    "待ち時間（中央値）",
    "新規依頼・判断の割合",
    "介入の内訳（日ごと）",
    "仕事の種類ごとの介入と差し戻し",
    "曜日 × 時刻の介入",
    "待ち時間の長いプロジェクト・ワークスペース",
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
  const html = renderPage(buildModel({ load: loaded(), today: "2026-11-30", range: 28, initiatives: [] }));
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
  const badProject = day("2026-11-26", 1, 1, null);
  badProject.projects["/x"] = { interventions: 1 } as Metrics;
  writeFileSync(join(dir, "daily", "2026-11-26.json"), JSON.stringify(badProject));
  writeFileSync(join(dir, "daily", "2026-11-25.json"), "null");
  writeFileSync(join(dir, "daily", "2026-11-31.json"), JSON.stringify(day("2026-11-31", 1, 1, null)));
  const r = loadDaily(dir, "2026-11-10");
  assert.deepEqual([...r.days.keys()], ["2026-11-29"]);
  assert.equal(r.problems.length, 6);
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
  assert.deepEqual(niceScale(42), { max: 60, ticks: [0, 20, 40, 60] });
  assert.deepEqual(niceScale(50), { max: 60, ticks: [0, 20, 40, 60] });
  assert.deepEqual(niceScale(0), { max: 1, ticks: [0, 1] });
  assert.equal(fmtDuration(45_000), "45 秒");
  assert.equal(fmtDuration(4.25 * 60_000), "4.3 分");
  assert.equal(fmtDuration(90 * 60_000), "1.5 時間");
  assert.equal(shortPath("/home/demo/work", "/home/demo"), "~/work");
  assert.equal(shortPath("/home/demolition", "/home/demo"), "/home/demolition");
  assert.equal(esc(`a&"'<>`), "a&#38;&#34;&#39;&#60;&#62;");
});

test("the server answers the page, a health check, and nothing else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kanten-web-"));
  mkdirSync(join(dir, "daily"));
  writeFileSync(join(dir, "daily", "2026-11-30.json"), JSON.stringify(day("2026-11-30", 3, 1, 1000)));
  const server = createWebServer({
    dataDir: dir,
    timezone: "UTC",
    initiatives: [],
    now: () => Date.parse("2026-11-30T12:00:00Z"),
    home: "/home/demo",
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
