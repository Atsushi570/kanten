import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DAILY_SCHEMA_VERSION, type Daily, emptyByStarter, type Metrics } from "../src/aggregate/daily.ts";
import { collect } from "../src/collect.ts";
import { parseConfig } from "../src/config.ts";
import { type LimitSample, limitsFile, readLimitSamples, recordClaudeCodeLimits } from "../src/limits.ts";
import { buildModel, type DailyFile, previousMonthSpan } from "../src/web/model.ts";
import { renderPage } from "../src/web/page.ts";

// Made-up logs and status line input. The numbers and times mean nothing.

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const FIXTURES = fileURLToPath(new URL("./fixtures/claude-code", import.meta.url));
const KPI = { lateNightHours: { from: 22, to: 3 }, lowDayInterventions: 5 };

/** Epoch seconds of a made-up UTC time. */
const epoch = (iso: string) => Date.parse(iso) / 1000;

type Row = Record<string, unknown>;
const line = (ts: string, type: string, payload: Row) => JSON.stringify({ timestamp: ts, type, payload });
const limits = (five: number, week: number, limitId: string | null = "codex") => ({
  limit_id: limitId,
  primary: { used_percent: five, window_minutes: 300, resets_at: epoch("2026-11-13T20:00:00Z") },
  secondary: { used_percent: week, window_minutes: 10080, resets_at: epoch("2026-11-18T09:00:00Z") },
  plan_type: "made-up",
});
const tokenCount = (ts: string, rateLimits: Row) =>
  line(ts, "event_msg", {
    type: "token_count",
    info: { last_token_usage: { input_tokens: 10, output_tokens: 1 }, total_token_usage: { total_tokens: 11 } },
    rate_limits: rateLimits,
  });

const ROLLOUT = [
  line("2026-11-13T16:00:00.000Z", "session_meta", { id: "thread-l", cwd: "/work/alpha", source: "cli" }),
  line("2026-11-13T16:00:00.000Z", "turn_context", { model: "gpt-made-up", cwd: "/work/alpha" }),
  line("2026-11-13T16:00:01.000Z", "event_msg", {
    type: "task_started",
    turn_id: "t1",
    turn_attribution: { turn_trigger: "user" },
  }),
  line("2026-11-13T16:00:05.000Z", "token_usage_record", {
    turn_id: "t1",
    response_id: "resp_l1",
    usage: { input_tokens: 10, output_tokens: 1 },
  }),
  tokenCount("2026-11-13T16:00:05.000Z", limits(10, 30)),
  // The same values again: kept, so the screen knows they still held then.
  tokenCount("2026-11-13T16:00:06.000Z", limits(10, 30)),
  // Another kind of limit is not Codex's own and is left out.
  tokenCount("2026-11-13T16:00:07.000Z", limits(99, 99, "premium")),
  tokenCount("2026-11-13T16:00:09.000Z", limits(12, 31)),
  line("2026-11-13T16:00:10.000Z", "event_msg", { type: "task_complete", turn_id: "t1", duration_ms: 9000 }),
];

function codexSetup(overrides: Row = {}) {
  const root = mkdtempSync(join(tmpdir(), "kanten-limits-"));
  const sessions = join(root, "codex", "sessions");
  const file = join(sessions, "2026/11/13/rollout-2026-11-13T16-00-00-thread-l.jsonl");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${ROLLOUT.join("\n")}\n`);
  mkdirSync(join(root, "claude"));
  const config = parseConfig({
    timezone: "UTC",
    dataDir: join(root, "data"),
    pricing: { fetch: false },
    claudeCode: { projectsDirs: [join(root, "claude")] },
    codex: { enabled: true, sessionsDirs: [sessions] },
    ...overrides,
  });
  return { root, config };
}

test("Codex's usage limits are kept with their reset times, repeats included", async () => {
  const { config } = codexSetup();
  const result = await collect(config);
  assert.equal(result.ok, true, result.errors.join("\n"));
  const samples = readLimitSamples(config.dataDir, null);
  assert.deepEqual(
    samples.map((s) => [s.source, s.ts, s.fiveHour, s.sevenDay]),
    [
      [
        "codex",
        "2026-11-13T16:00:05.000Z",
        { usedPercent: 10, resetsAt: "2026-11-13T20:00:00.000Z" },
        { usedPercent: 30, resetsAt: "2026-11-18T09:00:00.000Z" },
      ],
      [
        "codex",
        "2026-11-13T16:00:06.000Z",
        { usedPercent: 10, resetsAt: "2026-11-13T20:00:00.000Z" },
        { usedPercent: 30, resetsAt: "2026-11-18T09:00:00.000Z" },
      ],
      [
        "codex",
        "2026-11-13T16:00:09.000Z",
        { usedPercent: 12, resetsAt: "2026-11-13T20:00:00.000Z" },
        { usedPercent: 31, resetsAt: "2026-11-18T09:00:00.000Z" },
      ],
    ],
  );
  // The working directory is not kept with them.
  const raw = readFileSync(join(config.dataDir, "limits", "codex", "2026-11-13.jsonl"), "utf8");
  assert.doesNotMatch(raw, /alpha/);

  // The readings are not events: the day still has one session and one response.
  const daily = JSON.parse(readFileSync(join(config.dataDir, "daily", "2026-11-13.json"), "utf8")) as Daily;
  assert.equal(daily.totals.sessions, 1);
  assert.equal(daily.totals.apiResponses, 1);

  // Reading again adds nothing, and a rebuild writes Codex's readings again without touching Claude Code's.
  await collect(config);
  assert.equal(readLimitSamples(config.dataDir, null).length, 3);
  const claude: LimitSample = {
    id: "claude-code:limits:2026-11-13T15:00:00.000Z",
    ts: "2026-11-13T15:00:00.000Z",
    source: "claude-code",
    fiveHour: { usedPercent: 5, resetsAt: "2026-11-13T19:00:00.000Z" },
    sevenDay: null,
  };
  const claudeFile = limitsFile(config.dataDir, "claude-code", "2026-11-13");
  mkdirSync(dirname(claudeFile), { recursive: true });
  writeFileSync(claudeFile, `${JSON.stringify(claude)}\n`);
  await collect(config, { rebuild: true });
  // Claude Code's file is not rewritten, so a reading appended meanwhile cannot be lost.
  assert.equal(readFileSync(claudeFile, "utf8"), `${JSON.stringify(claude)}\n`);
  assert.deepEqual(
    readLimitSamples(config.dataDir, null).map((s) => s.id),
    [
      claude.id,
      "codex:thread-l:limits:2026-11-13T16:00:05.000Z",
      "codex:thread-l:limits:2026-11-13T16:00:06.000Z",
      "codex:thread-l:limits:2026-11-13T16:00:09.000Z",
    ],
  );
});

test("Codex readings are compared across threads in time order, read at once or in two runs", async () => {
  const thread = (id: string, rows: [string, number][]) => [
    line("2026-11-13T15:00:00.000Z", "session_meta", { id, cwd: "/work/alpha", source: "cli" }),
    ...rows.map(([ts, five]) => tokenCount(ts, limits(five, 30))),
  ];
  // A says 10%, B 20%, then A 10% again; B also repeats A's first value. All four are kept in time order.
  const a1 = thread("thread-a", [["2026-11-13T16:00:00.000Z", 10]]);
  const a2: string[] = [tokenCount("2026-11-13T16:02:00.000Z", limits(10, 30))];
  const b = thread("thread-b", [
    ["2026-11-13T16:00:30.000Z", 10],
    ["2026-11-13T16:01:00.000Z", 20],
  ]);
  const run = async (twoRuns: boolean) => {
    const { root, config } = codexSetup();
    const sessions = join(root, "codex", "sessions", "2026", "11", "13");
    writeFileSync(join(sessions, "rollout-2026-11-13T16-00-00-thread-l.jsonl"), "");
    writeFileSync(join(sessions, "rollout-a.jsonl"), `${a1.join("\n")}\n`);
    writeFileSync(join(sessions, "rollout-b.jsonl"), `${b.join("\n")}\n`);
    if (twoRuns) await collect(config);
    appendFileSync(join(sessions, "rollout-a.jsonl"), `${a2.join("\n")}\n`);
    await collect(config);
    return readLimitSamples(config.dataDir, null).map((s) => [s.ts, s.fiveHour?.usedPercent]);
  };
  const expected = [
    ["2026-11-13T16:00:00.000Z", 10],
    ["2026-11-13T16:00:30.000Z", 10],
    ["2026-11-13T16:01:00.000Z", 20],
    ["2026-11-13T16:02:00.000Z", 10],
  ];
  assert.deepEqual(await run(false), expected);
  assert.deepEqual(await run(true), expected);

  // A reading older than ones already kept arrives in a later run, between two equal readings.
  const { root, config } = codexSetup();
  const sessions = join(root, "codex", "sessions", "2026", "11", "13");
  writeFileSync(join(sessions, "rollout-2026-11-13T16-00-00-thread-l.jsonl"), "");
  const late = thread("thread-c", [
    ["2026-11-13T10:00:00.000Z", 10],
    ["2026-11-13T12:00:00.000Z", 10],
  ]);
  writeFileSync(join(sessions, "rollout-c.jsonl"), `${late.join("\n")}\n`);
  await collect(config);
  writeFileSync(
    join(sessions, "rollout-d.jsonl"),
    `${thread("thread-d", [["2026-11-13T11:00:00.000Z", 20]]).join("\n")}\n`,
  );
  await collect(config);
  assert.deepEqual(
    readLimitSamples(config.dataDir, null).map((s) => [s.ts, s.fiveHour?.usedPercent]),
    [
      ["2026-11-13T10:00:00.000Z", 10],
      ["2026-11-13T11:00:00.000Z", 20],
      ["2026-11-13T12:00:00.000Z", 10],
    ],
  );
});

test("a value that holds for hours shows when it was last read, on the line and in the day's table", () => {
  const w = (used: number) => ({ usedPercent: used, resetsAt: "2026-12-03T00:00:00.000Z" });
  const s = (ts: string, used: number): LimitSample => ({
    id: `codex:t:limits:${ts}`,
    ts,
    source: "codex",
    fiveHour: null,
    sevenDay: w(used),
  });
  const model = buildModel({
    load: { days: new Map(), problems: [] },
    today: "2026-11-30",
    range: 14,
    initiatives: [],
    kpi: KPI,
    limits: [
      s("2026-11-29T10:00:00.000Z", 10),
      s("2026-11-29T18:00:00.000Z", 10),
      s("2026-11-30T06:00:00.000Z", 10),
      s("2026-11-30T12:00:00.000Z", 10),
    ],
    timezone: "UTC",
    now: "2026-11-30T13:00:00.000Z",
  });
  const codex = model.plan.sources[0];
  assert.equal(codex?.sevenDay[0]?.at, "2026-11-30T12:00:00.000Z");
  assert.deepEqual(model.plan.weeklyByDay.at(-1), { date: "2026-11-30", bySource: { codex: [10] } });
  // The window started on 11/26 00:00 (day 9 of the range): 0 there, then the first and last reading of the run.
  assert.deepEqual(codex?.weekly[0]?.points, [
    { x: 9, usedPercent: 0 },
    { x: 12 + 10 / 24, usedPercent: 10 },
    { x: 13.5, usedPercent: 10 },
  ]);
});

function statuslineSetup(configBody: Row | string) {
  const root = mkdtempSync(join(tmpdir(), "kanten-statusline-"));
  const config = join(root, "config.json");
  writeFileSync(
    config,
    typeof configBody === "string" ? configBody : JSON.stringify({ dataDir: join(root, "data"), ...configBody }),
  );
  // A made-up earlier status line command: it reads the input and prints a line of its own.
  const script = join(root, "statusline.mjs");
  writeFileSync(
    script,
    `let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => { const j = JSON.parse(s); process.stdout.write("model " + j.model.display_name + " | " + j.cwd + "\\n"); process.exitCode = Number(process.argv[2] ?? 0); });`,
  );
  return { root, config, script, dataDir: join(root, "data") };
}

const STATUS_INPUT = {
  hook_event_name: "Status",
  session_id: "made-up-session",
  transcript_path: "/home/demo/.claude/projects/made-up/transcript.jsonl",
  cwd: "/home/demo/work/alpha",
  model: { id: "made-up-model", display_name: "Made Up" },
  workspace: { current_dir: "/home/demo/work/alpha", project_dir: "/home/demo/work/alpha" },
  rate_limits: {
    five_hour: { used_percentage: 23.5, resets_at: epoch("2026-11-30T18:00:00Z") },
    seven_day: { used_percentage: 41, resets_at: epoch("2026-12-03T09:00:00Z") },
  },
};

function statusline(config: string, input: unknown, ...command: string[]) {
  return spawnSync(process.execPath, [cli, "statusline-record", "--config", config, ...command], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
  });
}

test("statusline-record keeps only the usage limits and returns what the earlier command printed", () => {
  const { config, script, dataDir } = statuslineSetup({});
  const r = statusline(config, STATUS_INPUT, "--", process.execPath, script, "0");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "model Made Up | /home/demo/work/alpha\n");
  assert.equal(r.stderr, "");

  const samples = readLimitSamples(dataDir, null);
  assert.equal(samples.length, 1);
  assert.deepEqual(
    { source: samples[0]?.source, fiveHour: samples[0]?.fiveHour, sevenDay: samples[0]?.sevenDay },
    {
      source: "claude-code",
      fiveHour: { usedPercent: 23.5, resetsAt: "2026-11-30T18:00:00.000Z" },
      sevenDay: { usedPercent: 41, resetsAt: "2026-12-03T09:00:00.000Z" },
    },
  );
  const dir = join(dataDir, "limits", "claude-code");
  const raw = readdirSync(dir)
    .map((f) => readFileSync(join(dir, f), "utf8"))
    .join("");
  assert.doesNotMatch(raw, /demo|alpha|made-up|transcript|Made Up/);

  // The same limits again are not written again; the command's exit code comes back as it is.
  const again = statusline(config, STATUS_INPUT, "--", process.execPath, script, "3");
  assert.equal(again.status, 3);
  assert.equal(again.stdout, "model Made Up | /home/demo/work/alpha\n");
  assert.equal(readLimitSamples(dataDir, null).length, 1);

  const changed = structuredClone(STATUS_INPUT);
  changed.rate_limits.five_hour.used_percentage = 24;
  statusline(config, changed);
  assert.equal(readLimitSamples(dataDir, null).length, 2);
});

const limitsModel = (limits: LimitSample[], today: string, now: string, timezone: string) =>
  buildModel({
    load: { days: new Map(), problems: [] },
    today,
    range: 14,
    initiatives: [],
    kpi: KPI,
    limits,
    timezone,
    now,
  });

test("a repeated Claude Code reading is written again in a new 15-minute slot, so each day in the page's time zone has values", () => {
  const dataDir = join(mkdtempSync(join(tmpdir(), "kanten-limits-")), "data");
  const windows = {
    fiveHour: { usedPercent: 20, resetsAt: "2026-12-01T18:00:00.000Z" },
    sevenDay: { usedPercent: 40, resetsAt: "2026-12-05T21:00:00.000Z" },
  };
  // 23:59 and 00:01 in Tokyo: two minutes apart, the same UTC day, two days on the page.
  assert.equal(recordClaudeCodeLimits(dataDir, windows, new Date("2026-12-01T14:59:00Z")), true);
  assert.equal(recordClaudeCodeLimits(dataDir, windows, new Date("2026-12-01T14:59:30Z")), false);
  assert.equal(recordClaudeCodeLimits(dataDir, windows, new Date("2026-12-01T15:01:00Z")), true);
  assert.equal(recordClaudeCodeLimits(dataDir, windows, new Date("2026-12-01T15:02:00Z")), false);
  const model = limitsModel(readLimitSamples(dataDir, null), "2026-12-02", "2026-12-01T17:00:00.000Z", "Asia/Tokyo");
  assert.deepEqual(
    model.plan.weeklyByDay.slice(-2).map((d) => d.bySource),
    [{ "claude-code": [40] }, { "claude-code": [40] }],
  );
});

test("a window read again after another window reset keeps its last reading time, so the reset window leaves the day", () => {
  const dataDir = join(mkdtempSync(join(tmpdir(), "kanten-limits-")), "data");
  const a = {
    fiveHour: { usedPercent: 20, resetsAt: "2026-12-01T05:00:00.000Z" },
    sevenDay: { usedPercent: 40, resetsAt: "2026-12-05T21:00:00.000Z" },
  };
  const b = {
    fiveHour: { usedPercent: 5, resetsAt: "2026-12-01T06:00:00.000Z" },
    sevenDay: { usedPercent: 90, resetsAt: "2026-12-01T02:20:00.000Z" },
  };
  // All in the slot from 02:15 to 02:30; B resets at 02:20, between the last two readings.
  assert.equal(recordClaudeCodeLimits(dataDir, a, new Date("2026-12-01T02:16:00Z")), true);
  assert.equal(recordClaudeCodeLimits(dataDir, b, new Date("2026-12-01T02:17:00Z")), true);
  assert.equal(recordClaudeCodeLimits(dataDir, a, new Date("2026-12-01T02:18:00Z")), false);
  assert.equal(recordClaudeCodeLimits(dataDir, a, new Date("2026-12-01T02:21:00Z")), true);
  const model = limitsModel(readLimitSamples(dataDir, null), "2026-12-01", "2026-12-01T04:00:00.000Z", "UTC");
  assert.deepEqual(model.plan.weeklyByDay.at(-1)?.bySource, { "claude-code": [40] });
});

test("the same Claude Code limits are not written again when two accounts' readings come in turn", () => {
  const dataDir = join(mkdtempSync(join(tmpdir(), "kanten-limits-")), "data");
  const a = {
    fiveHour: { usedPercent: 20, resetsAt: "2026-12-01T12:00:00.000Z" },
    sevenDay: { usedPercent: 90, resetsAt: "2026-12-01T23:00:00.000Z" },
  };
  const b = {
    fiveHour: { usedPercent: 5, resetsAt: "2026-12-01T13:50:00.000Z" },
    sevenDay: { usedPercent: 3, resetsAt: "2026-12-05T21:00:00.000Z" },
  };
  const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 9, m));
  assert.equal(recordClaudeCodeLimits(dataDir, a, at(0)), true);
  assert.equal(recordClaudeCodeLimits(dataDir, b, at(1)), true);
  assert.equal(recordClaudeCodeLimits(dataDir, a, at(2)), false);
  assert.equal(recordClaudeCodeLimits(dataDir, b, at(3)), false);
  const grown = { ...b, sevenDay: { ...b.sevenDay, usedPercent: 4 } };
  assert.equal(recordClaudeCodeLimits(dataDir, grown, at(4)), true);
  assert.equal(readLimitSamples(dataDir, null).length, 3);
});

test("statusline-record never blanks the status line: no limits, no command, a broken config", () => {
  const { config, script, dataDir } = statuslineSetup({});
  const { rate_limits: _, ...noLimits } = STATUS_INPUT;
  const r = statusline(config, noLimits, "--", process.execPath, script);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "model Made Up | /home/demo/work/alpha\n");
  assert.equal(existsSync(join(dataDir, "limits")), false);

  // Without a command it prints nothing and still keeps the limits.
  const bare = statusline(config, STATUS_INPUT);
  assert.equal(bare.status, 0);
  assert.equal(bare.stdout, "");
  assert.equal(readLimitSamples(dataDir, null).length, 1);

  const broken = statuslineSetup("{ not json");
  const b = statusline(broken.config, STATUS_INPUT, "--", process.execPath, broken.script);
  assert.equal(b.status, 0);
  assert.equal(b.stdout, "model Made Up | /home/demo/work/alpha\n");
  assert.match(b.stderr, /invalid JSON/);

  const notJson = statusline(config, "not json", "--", process.execPath, "-e", "process.stdout.write('still here')");
  assert.equal(notJson.stdout, "still here");
  assert.match(notJson.stderr, /could not keep the usage limits/);
});

test("with pricing.enabled false no price table is fetched and no cost is written or shown", async () => {
  const root = mkdtempSync(join(tmpdir(), "kanten-nocost-"));
  const logs = join(root, "projects");
  cpSync(FIXTURES, logs, { recursive: true });
  const config = parseConfig({
    timezone: "UTC",
    dataDir: join(root, "data"),
    pricing: { enabled: false, fetch: true },
    claudeCode: { projectsDirs: [logs] },
  });
  let fetched = 0;
  const warnings: string[] = [];
  const result = await collect(config, {
    fetchImpl: (() => {
      fetched++;
      throw new Error("must not be called");
    }) as typeof fetch,
    warn: (m) => warnings.push(m),
  });
  assert.ok(result.days.length > 0);
  assert.equal(fetched, 0);
  assert.deepEqual(
    warnings.filter((w) => /price/.test(w)),
    [],
  );
  for (const day of result.days) {
    const d = JSON.parse(readFileSync(join(config.dataDir, "daily", `${day}.json`), "utf8")) as Daily;
    assert.equal(d.pricingSource, null);
    assert.equal(d.totals.costUsd, 0);
    assert.equal(d.totals.unpricedResponses, 0);
    assert.ok(d.totals.tokens.total > 0);
  }

  // Turning it on again reads everything again, so the days get their cost back.
  const again = await collect({ ...config, pricing: { enabled: true, fetch: false } }, { warn: () => {} });
  assert.equal(again.rebuilt, true);
  const d = JSON.parse(readFileSync(join(config.dataDir, "daily", `${again.days[0]}.json`), "utf8")) as Daily;
  assert.equal(d.pricingSource, "bundled");
});

function metrics(tokens: Partial<Metrics["tokens"]>, costUsd = 1.5): Metrics {
  const t = { input: 0, output: 0, cacheCreation5m: 0, cacheCreation1h: 0, cacheRead: 0, ...tokens };
  return {
    sessions: 1,
    interventions: 2,
    interrupts: 0,
    injectedPrompts: 0,
    byCategory: { request: 2 },
    byWorkType: {},
    byHour: Array.from({ length: 24 }, () => 0),
    wait: { count: 0, medianMs: null, p90Ms: null, away: 0, noPriorReply: 0 },
    apiResponses: 3,
    apiResponsesPerIntervention: 1.5,
    agentTurns: { count: 2, durationMs: 1000 },
    byStarter: emptyByStarter(),
    tokens: { ...t, total: t.input + t.output + t.cacheCreation5m + t.cacheCreation1h + t.cacheRead },
    costUsd,
    unpricedResponses: 1,
  };
}

function day(date: string, tokens: Partial<Metrics["tokens"]>): DailyFile {
  const m = metrics(tokens);
  return {
    schemaVersion: DAILY_SCHEMA_VERSION,
    date,
    timezone: "UTC",
    pricingSource: "bundled",
    totals: m,
    projects: { "/home/demo/work/alpha": m },
    models: {},
  };
}

const sample = (source: LimitSample["source"], ts: string, week: number | null, resetsAt: string): LimitSample => ({
  id: `${source}:limits:${ts}`,
  ts,
  source,
  fiveHour: { usedPercent: 7, resetsAt: "2026-11-30T14:00:00.000Z" },
  sevenDay: week === null ? null : { usedPercent: week, resetsAt },
});

test("the plan part shows each window's use and reset, the weekly trend and the tokens of the month", () => {
  const days = new Map(
    [
      day("2026-10-02", { input: 100, output: 10, cacheRead: 1000 }),
      day("2026-10-31", { input: 999_999 }),
      day("2026-11-01", { input: 200, output: 20, cacheCreation5m: 50, cacheRead: 2000 }),
      day("2026-11-30", { input: 300, output: 30, cacheCreation1h: 100, cacheRead: 3000 }),
    ].map((d) => [d.date, d]),
  );
  const limits = [
    // Codex's last reading is from a weekly window that has reset since.
    sample("codex", "2026-11-20T10:00:00.000Z", 70, "2026-11-25T00:00:00.000Z"),
    // Claude Code: a window that resets on the 27th, then the next one, with a few seconds of jitter.
    sample("claude-code", "2026-11-25T12:00:00.000Z", 60, "2026-11-27T06:00:00.000Z"),
    sample("claude-code", "2026-11-28T12:00:00.000Z", 10, "2026-12-04T06:00:00.000Z"),
    sample("claude-code", "2026-11-30T06:00:00.000Z", 35, "2026-12-04T06:00:03.000Z"),
    // A reading after now is not shown.
    sample("claude-code", "2026-11-30T23:00:00.000Z", 99, "2026-12-04T06:00:00.000Z"),
  ];
  const model = buildModel({
    load: { days, problems: [] },
    today: "2026-11-30",
    range: 14,
    initiatives: [],
    kpi: KPI,
    limits,
    timezone: "UTC",
    now: "2026-11-30T12:00:00.000Z",
  });
  const plan = model.plan;
  assert.deepEqual(
    plan.sources.map((s) => s.source),
    ["claude-code", "codex"],
  );
  const [claude, codex] = plan.sources;
  assert.deepEqual(claude?.sevenDay, [
    { usedPercent: 35, resetsAt: "2026-12-04T06:00:03.000Z", at: "2026-11-30T06:00:00.000Z", reset: false },
  ]);
  assert.deepEqual(
    codex?.sevenDay.map((w) => w.reset),
    [true],
  );
  assert.deepEqual(
    codex?.fiveHour.map((w) => w.reset),
    [false],
  );
  // Two windows for Claude Code. The second starts at 0 on 11/27 06:00, day 10.25 of the range from 11/17.
  assert.equal(claude?.weekly.length, 2);
  assert.deepEqual(claude?.weekly[1]?.points, [
    { x: 10.25, usedPercent: 0 },
    { x: 11.5, usedPercent: 10 },
    { x: 13.25, usedPercent: 35 },
  ]);
  assert.deepEqual(plan.weeklyByDay.at(-1), { date: "2026-11-30", bySource: { "claude-code": [35] } });

  assert.deepEqual(plan.month.current.tokens, { input: 500, output: 50, cache: 5150, total: 5700 });
  assert.equal(plan.month.current.daysWithData, 2);
  // The month before only up to the same day: the 31st of October is left out.
  assert.deepEqual(plan.month.previous, {
    from: "2026-10-01",
    to: "2026-10-30",
    tokens: { input: 100, output: 10, cache: 1000, total: 1110 },
    daysWithData: 1,
  });

  const html = renderPage(model);
  for (const text of [
    "プランの利用状況",
    "Claude Code の週の枠",
    "35%",
    "<strong>35%</strong>、12/4（金）06:00 にリセット",
    "Codex の 5 時間の枠",
    "リセット済み",
    "週の枠の使用率の推移",
    "前の月の同じ日まで",
    "514%",
    "$",
    "費用",
  ]) {
    assert.ok(html.includes(text), text);
  }

  // With the cost estimate off, no cost and no note about unpriced responses.
  const noCost = renderPage({ ...model, cost: false });
  assert.doesNotMatch(noCost, /費用|\$\d|価格表/);
});

test("two accounts' weekly windows read in turn make a line each, and a window's line does not go down", () => {
  const A = "2026-12-01T23:00:00.000Z";
  const B = "2026-12-05T21:00:00.000Z";
  const five = (resetsAt: string, used: number) => ({ usedPercent: used, resetsAt });
  const s = (ts: string, week: number, resetsAt: string, fiveHour = five("2026-12-01T13:50:00.000Z", 10)) => ({
    ...sample("claude-code", ts, week, resetsAt),
    fiveHour,
  });
  const limits = [
    // Account A alone until 11/30, then both in turn. A's sessions also report older values: 85 after 90.
    s("2026-11-29T12:00:00.000Z", 80, A, five("2026-11-29T15:00:00.000Z", 30)),
    s("2026-12-01T08:58:00.000Z", 90, A, five("2026-12-01T12:00:00.000Z", 40)),
    s("2026-12-01T09:00:00.000Z", 1, B),
    s("2026-12-01T09:02:00.000Z", 85, A, five("2026-12-01T12:00:00.000Z", 35)),
    s("2026-12-01T09:04:00.000Z", 3, B, five("2026-12-01T13:50:03.000Z", 12)),
    s("2026-12-01T09:06:00.000Z", 95, A, five("2026-12-01T12:00:00.000Z", 45)),
    s("2026-12-01T09:08:00.000Z", 2, B),
  ];
  const model = buildModel({
    load: { days: new Map([["2026-12-01", day("2026-12-01", { input: 1 })]]), problems: [] },
    today: "2026-12-01",
    range: 14,
    initiatives: [],
    kpi: KPI,
    limits,
    timezone: "UTC",
    now: "2026-12-01T10:00:00.000Z",
  });
  const claude = model.plan.sources[0];
  // One line per window, each from 0 at its start (A: 11/24 23:00, B: 11/28 21:00), never going down.
  assert.deepEqual(
    claude?.weekly.map((seg) => [seg.resetsAt, seg.reset, seg.points]),
    [
      [
        A,
        false,
        [
          { x: 6 + 23 / 24, usedPercent: 0 },
          { x: 11.5, usedPercent: 80 },
          { x: 13 + (8 + 58 / 60) / 24, usedPercent: 90 },
          { x: 13 + (9 + 2 / 60) / 24, usedPercent: 90 },
          { x: 13 + (9 + 6 / 60) / 24, usedPercent: 95 },
        ],
      ],
      [
        B,
        false,
        [
          { x: 10 + 21 / 24, usedPercent: 0 },
          { x: 13 + 9 / 24, usedPercent: 1 },
          { x: 13 + (9 + 4 / 60) / 24, usedPercent: 3 },
          { x: 13 + (9 + 8 / 60) / 24, usedPercent: 3 },
        ],
      ],
    ],
  );
  // Both windows are current, the earliest reset first, with the highest value and the last time read.
  assert.deepEqual(claude?.sevenDay, [
    { usedPercent: 95, resetsAt: A, at: "2026-12-01T09:06:00.000Z", reset: false },
    { usedPercent: 3, resetsAt: B, at: "2026-12-01T09:08:00.000Z", reset: false },
  ]);
  // The five-hour window of 11/29 has reset and is left out; the two of today stay, jitter merged.
  assert.deepEqual(claude?.fiveHour, [
    { usedPercent: 45, resetsAt: "2026-12-01T12:00:00.000Z", at: "2026-12-01T09:06:00.000Z", reset: false },
    { usedPercent: 12, resetsAt: "2026-12-01T13:50:00.000Z", at: "2026-12-01T09:08:00.000Z", reset: false },
  ]);
  assert.deepEqual(model.plan.weeklyByDay.at(-1), { date: "2026-12-01", bySource: { "claude-code": [95, 3] } });
  assert.deepEqual(model.plan.weeklyByDay.at(-3), { date: "2026-11-29", bySource: { "claude-code": [80] } });

  const html = renderPage(model);
  assert.ok(html.includes("Claude Code の週の枠 1"));
  assert.ok(html.includes("Claude Code の週の枠 2"));
  assert.ok(html.includes("別のアカウントでも使っている"));
  assert.ok(html.includes('<td class="n">95% / 3%</td>'));
  // A dot at the end of each window's line.
  const weekly = html.slice(html.indexOf('id="h-weekly"'));
  assert.equal(weekly.slice(0, weekly.indexOf("</section>")).match(/class="pt"/g)?.length, 2);
});

test("an unused five-hour window, reported as resetting five hours after each reading, counts once", () => {
  const week = { usedPercent: 99, resetsAt: "2026-12-01T23:00:00.000Z" };
  const s = (ts: string, used: number, resetsAt: string): LimitSample => ({
    id: `claude-code:limits:${ts}`,
    ts,
    source: "claude-code",
    fiveHour: { usedPercent: used, resetsAt },
    sevenDay: week,
  });
  const model = buildModel({
    load: { days: new Map(), problems: [] },
    today: "2026-12-01",
    range: 14,
    initiatives: [],
    kpi: KPI,
    limits: [
      s("2026-12-01T08:56:00.000Z", 19, "2026-12-01T09:20:00.000Z"),
      s("2026-12-01T09:30:00.000Z", 0, "2026-12-01T14:30:00.000Z"),
      s("2026-12-01T10:58:00.000Z", 0, "2026-12-01T15:50:00.000Z"),
    ],
    timezone: "UTC",
    now: "2026-12-01T11:00:00.000Z",
  });
  assert.deepEqual(model.plan.sources[0]?.fiveHour, [
    { usedPercent: 0, resetsAt: "2026-12-01T15:50:00.000Z", at: "2026-12-01T10:58:00.000Z", reset: false },
  ]);
});

test("a five-hour window read on both sides of its account's weekly reset counts once", () => {
  const s = (ts: string, used: number, weekResetsAt: string, week: number): LimitSample => ({
    id: `claude-code:limits:${ts}`,
    ts,
    source: "claude-code",
    fiveHour: { usedPercent: used, resetsAt: "2026-12-01T12:00:00.000Z" },
    sevenDay: { usedPercent: week, resetsAt: weekResetsAt },
  });
  const model = buildModel({
    load: { days: new Map(), problems: [] },
    today: "2026-12-01",
    range: 14,
    initiatives: [],
    kpi: KPI,
    limits: [
      s("2026-12-01T08:59:00.000Z", 20, "2026-12-01T09:00:00.000Z", 97),
      s("2026-12-01T09:01:00.000Z", 25, "2026-12-08T09:00:00.000Z", 0),
    ],
    timezone: "UTC",
    now: "2026-12-01T10:00:00.000Z",
  });
  assert.deepEqual(model.plan.sources[0]?.fiveHour, [
    { usedPercent: 25, resetsAt: "2026-12-01T12:00:00.000Z", at: "2026-12-01T09:01:00.000Z", reset: false },
  ]);
});

test("on the day a weekly window resets, the day's value is that of the new window only", () => {
  const model = buildModel({
    load: { days: new Map(), problems: [] },
    today: "2026-11-30",
    range: 14,
    initiatives: [],
    kpi: KPI,
    limits: [
      sample("claude-code", "2026-11-30T05:00:00.000Z", 97, "2026-11-30T06:00:00.000Z"),
      sample("claude-code", "2026-11-30T08:00:00.000Z", 2, "2026-12-07T06:00:00.000Z"),
    ],
    timezone: "UTC",
    now: "2026-11-30T12:00:00.000Z",
  });
  const claude = model.plan.sources[0];
  assert.deepEqual(model.plan.weeklyByDay.at(-1)?.bySource, { "claude-code": [2] });
  assert.deepEqual(
    claude?.sevenDay.map((w) => w.usedPercent),
    [2],
  );
  assert.deepEqual(
    claude?.weekly.map((seg) => seg.reset),
    [true, false],
  );
});

test("without readings the plan part says how to start them", () => {
  const html = renderPage(
    buildModel({
      load: { days: new Map([["2026-11-30", day("2026-11-30", { input: 1 })]]), problems: [] },
      today: "2026-11-30",
      range: 14,
      initiatives: [],
      kpi: KPI,
    }),
  );
  assert.match(html, /使用率の記録がまだ無い/);
  assert.doesNotMatch(html, /週の枠の使用率の推移/);
});

test("the month before is cut at its last day", () => {
  assert.deepEqual(previousMonthSpan("2026-03-31"), { from: "2026-02-01", to: "2026-02-28" });
  assert.deepEqual(previousMonthSpan("2026-01-15"), { from: "2025-12-01", to: "2025-12-15" });
});
