import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Daily } from "../src/aggregate/daily.ts";
import { type Classifier, unclassified } from "../src/classify/index.ts";
import { collect } from "../src/collect.ts";
import { type Config, parseConfig } from "../src/config.ts";
import { RowParser } from "../src/sources/claude-code/parse.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/claude-code", import.meta.url));
const ALPHA = "-work-alpha/sess-a.jsonl";

/** A copy of the fixtures and an empty data directory, so tests can change files freely. */
function setup(overrides: Record<string, unknown> = {}): { logs: string; config: Config } {
  const root = mkdtempSync(join(tmpdir(), "kanten-test-"));
  const logs = join(root, "projects");
  cpSync(FIXTURES, logs, { recursive: true });
  const config = parseConfig({
    // UTC-7 with no daylight saving in November, so 2026-11-14T02:42Z is still the 13th locally.
    timezone: "America/Denver",
    dataDir: join(root, "data"),
    excludeProjects: ["/work/secret"],
    pricing: { fetch: false },
    ...overrides,
    claudeCode: { projectsDirs: [logs], ...(overrides.claudeCode as object | undefined) },
  });
  return { logs, config };
}

function daily(config: Config, date: string): Daily {
  return JSON.parse(readFileSync(join(config.dataDir, "daily", `${date}.json`), "utf8"));
}

function dailyFiles(config: Config): Record<string, string> {
  const dir = join(config.dataDir, "daily");
  return Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
}

test("counts interventions, waits, responses and tokens per day", async () => {
  const { config } = setup();
  const warnings: string[] = [];
  const result = await collect(config, { warn: (m) => warnings.push(m) });

  assert.equal(result.ok, true);
  assert.deepEqual(result.days, ["2026-11-13", "2026-11-14"]);
  assert.equal(result.malformedLines, 1);
  assert.ok(warnings.some((w) => w.includes("not valid JSON")));

  const d = daily(config, "2026-11-13");
  const t = d.totals;
  // alpha: a01, a07, a11 (slash command), a14, a17. beta: b01, b04 (shell), b08 (old slash command).
  assert.equal(t.interventions, 8);
  // The bundled keywords: a07 "OK" is a plain OK, b04 (shell) and b08 (/clear) are operations.
  assert.deepEqual(t.byCategory, { request: 5, ack: 1, operation: 2 });
  // Both sessions start with development: "Fix the login bug" and "Please refactor the parser".
  assert.deepEqual(t.byWorkType, { dev: { interventions: 8, byCategory: { request: 5, ack: 1, operation: 2 } } });
  assert.equal(t.injectedPrompts, 1); // a09, Orca's orchestration notice
  assert.equal(t.interrupts, 1); // a13
  const hours = Array.from({ length: 24 }, () => 0);
  hours[9] = 4;
  hours[11] = 3;
  hours[19] = 1;
  assert.deepEqual(t.byHour, hours);
  // Waits: a07 10 min, a11 30 min (from a10, after the injected prompt), b04 5 min.
  // a17 waited 10 h, above the 8 h threshold. a01, a14 (after an interrupt), b01 and b08 had no reply before them.
  assert.deepEqual(t.wait, { count: 3, medianMs: 600_000, p90Ms: 1_560_000, away: 1, noPriorReply: 4 });
  // msg_1..msg_7, msg_sub1 and msg_o1. Duplicate rows, the subagent's copy of msg_2 and <synthetic> are dropped.
  assert.equal(t.apiResponses, 9);
  assert.equal(t.apiResponsesPerIntervention, 1.13);
  assert.deepEqual(t.agentTurns, { count: 1, durationMs: 11_000 });
  assert.deepEqual(t.tokens, {
    input: 149,
    output: 318,
    cacheCreation5m: 1000,
    cacheCreation1h: 500,
    cacheRead: 2100,
    total: 4067,
  });
  assert.equal(t.unpricedResponses, 1); // claude-unknown-9
  assert.ok(t.costUsd > 0);

  assert.deepEqual(Object.keys(d.projects), ["/work/alpha", "/work/beta"]);
  const alpha = d.projects["/work/alpha"];
  assert.ok(alpha);
  assert.equal(alpha.interventions, 5);
  assert.deepEqual(alpha.wait, { count: 2, medianMs: 1_200_000, p90Ms: 1_680_000, away: 1, noPriorReply: 2 });
  assert.equal(alpha.apiResponses, 8);
  assert.equal(alpha.apiResponsesPerIntervention, 1.6);

  assert.deepEqual(Object.keys(d.models), [
    "claude-haiku-4-5",
    "claude-sonnet-4-5",
    "claude-sonnet-4-5-20250929",
    "claude-unknown-9",
  ]);
  assert.equal(d.models["claude-unknown-9"]?.priced, false);
  assert.equal(d.models["claude-sonnet-4-5"]?.apiResponses, 6);

  const d2 = daily(config, "2026-11-14").totals;
  assert.equal(d2.interventions, 1); // a19; a20 came from the SDK
  assert.equal(d2.injectedPrompts, 1);
  // From msg_7 at 02:42:10 to 08:00:00, under the threshold.
  assert.deepEqual(d2.wait, { count: 1, medianMs: 19_070_000, p90Ms: 19_070_000, away: 0, noPriorReply: 0 });
});

test("no message text reaches the data directory; the classifier sees it in memory", async () => {
  const { config } = setup();
  const seen: string[] = [];
  const classifier: Classifier = {
    classify: ({ text, kind }) => {
      seen.push(text);
      return kind === "message" && text === "OK" ? "ok-only" : kind;
    },
    workType: ({ project }) => project.split("/").at(-1) ?? "",
  };
  await collect(config, { classifier });
  assert.ok(seen.includes("Fix the login bug"));
  assert.deepEqual(daily(config, "2026-11-13").totals.byCategory, {
    "ok-only": 1,
    message: 4,
    command: 2,
    shell: 1,
  });
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(daily(config, "2026-11-13").totals.byWorkType).map(([k, v]) => [k, v.interventions]),
    ),
    { alpha: 5, beta: 3 },
  );

  const texts = ["Fix the login bug", "Next task", "Please refactor", "Private work", "login handler", "orchestration"];
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : [readFileSync(join(dir, e.name), "utf8")],
    );
  const all = walk(config.dataDir).join("\n");
  for (const text of texts) assert.ok(!all.includes(text), `"${text}" was written to the data directory`);
  assert.ok(!all.includes("/work/secret"), "an excluded project was written to the data directory");
});

test("reading in two runs gives the same result as reading once", async () => {
  const once = setup();
  await collect(once.config);

  const twice = setup();
  const file = join(twice.logs, ALPHA);
  const full = readFileSync(file, "utf8");
  const lines = full.split("\n");
  const cut = lines.findIndex((l) => l.includes('"uuid":"a11"'));
  // The first run ends in the middle of a line, as when Claude Code is still writing it.
  const head = `${lines.slice(0, cut).join("\n")}\n`;
  const partial = lines[cut]?.slice(0, 40) ?? "";
  writeFileSync(file, head + partial);
  const first = await collect(twice.config);
  assert.equal(first.ok, true);

  appendFileSync(file, full.slice(head.length + partial.length));
  const second = await collect(twice.config);
  assert.equal(second.ok, true);
  assert.equal(second.filesRead, 1, "only the file that grew is read again");

  const third = await collect(twice.config);
  assert.equal(third.filesRead, 0);
  assert.equal(third.newEvents, 0);

  assert.deepEqual(dailyFiles(twice.config), dailyFiles(once.config));
});

test("a file that shrank is read again without counting anything twice", async () => {
  const { logs, config } = setup();
  await collect(config);
  const before = dailyFiles(config);
  const file = join(logs, "-work-beta/old.jsonl");
  const content = readFileSync(file, "utf8");
  writeFileSync(file, content.split("\n").slice(0, 3).join("\n").concat("\n"));
  await collect(config);
  writeFileSync(file, content);
  await collect(config);
  assert.deepEqual(dailyFiles(config), before);
});

test("--since drops earlier days, judged by the events and not by the file's modification time", async () => {
  const { logs, config } = setup({ since: "2026-11-14" });
  const old = new Date("2026-01-01T00:00:00Z");
  utimesSync(join(logs, ALPHA), old, old);
  const result = await collect(config);
  assert.deepEqual(result.days, ["2026-11-14"]);
  assert.equal(daily(config, "2026-11-14").totals.interventions, 1);
});

test("since does not change the counts of the days it keeps", async () => {
  const response = (uuid: string, ts: string, requestId: string, sidechain: boolean) =>
    JSON.stringify({
      type: "assistant",
      uuid,
      sessionId: "sess-n",
      cwd: "/work/gamma",
      timestamp: ts,
      isSidechain: sidechain,
      requestId,
      message: { id: "msg_n", model: "claude-sonnet-4-5", stop_reason: "end_turn", usage: { input_tokens: 10 } },
    });
  // The parent is on the day before `since`, its subagent copy on the first day.
  const log = `${response("n1", "2026-11-20T23:59:59.000Z", "req_parent", false)}\n${response("n2", "2026-11-21T00:00:01.000Z", "req_copy", true)}\n`;
  const all = setup({ timezone: "UTC" });
  writeFileSync(join(all.logs, "-work-beta/boundary.jsonl"), log);
  await collect(all.config);
  const from = setup({ timezone: "UTC", since: "2026-11-21" });
  writeFileSync(join(from.logs, "-work-beta/boundary.jsonl"), log);
  const result = await collect(from.config);
  assert.deepEqual(result.days, ["2026-11-21"]);
  assert.deepEqual(readdirSync(join(from.config.dataDir, "daily")), ["2026-11-21.json"]);
  assert.equal(daily(from.config, "2026-11-21").totals.apiResponses, 0);
  assert.equal(daily(all.config, "2026-11-21").totals.apiResponses, 0);
});

test("a message from another session is not an interruption, whatever its text", async () => {
  const parser = new RowParser({
    injectedPrompts: [],
    ignoredPrefixes: [],
    countSdkPrompts: false,
    classifier: unclassified,
  });
  const row = {
    type: "user",
    uuid: "p1",
    sessionId: "sess-p",
    timestamp: "2026-11-20T10:00:00.000Z",
    cwd: "/work/gamma",
    origin: { kind: "peer" },
    message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
  };
  assert.equal(await parser.parse(row, "p1"), null);
});

test("a subdirectory that cannot be read fails the run; the files beside it are still read", {
  skip: process.getuid?.() === 0 && "root can read anything",
}, async () => {
  const { logs, config } = setup();
  // Many locked directories, so that the walk meets one before the readable ones whatever order readdir uses.
  const locked = Array.from({ length: 20 }, (_, i) => join(logs, `-work-locked-${i}`));
  for (const dir of locked) {
    mkdirSync(dir);
    chmodSync(dir, 0o000);
  }
  try {
    const result = await collect(config);
    assert.equal(result.ok, false);
    assert.equal(result.errors.length, 20);
    assert.deepEqual(result.days, ["2026-11-13", "2026-11-14"]);
  } finally {
    for (const dir of locked) chmodSync(dir, 0o755);
  }
});

test("changing a setting that affects counting writes the daily files again from the events kept", async () => {
  const first = setup();
  await collect(first.config);
  // The logs are gone, as when the agent has deleted its old ones.
  rmSync(join(first.logs, ALPHA));
  const changed = { ...first.config, awayThresholdMinutes: 12 * 60 };
  const warnings: string[] = [];
  const result = await collect(changed, { warn: (m) => warnings.push(m) });
  assert.equal(result.rebuilt, true);
  assert.ok(warnings.some((w) => w.includes("settings changed")));
  // a17's 10 h wait is now under the threshold.
  assert.equal(daily(changed, "2026-11-13").totals.wait.away, 0);
  assert.equal(daily(changed, "2026-11-13").totals.wait.count, 4);
});

test("injected-prompt rules from the config are applied on top of the defaults", async () => {
  const { config } = setup({
    claudeCode: { injectedPrompts: ["OK", { regex: "^Good (morning|evening)" }] },
  });
  await collect(config);
  assert.equal(daily(config, "2026-11-13").totals.interventions, 7);
  assert.equal(daily(config, "2026-11-13").totals.injectedPrompts, 2);
  assert.equal(daily(config, "2026-11-14").totals.interventions, 0);
});

test("a log directory that cannot be found makes the run fail; the others are still read", async () => {
  const { logs, config } = setup();
  const nope = join(config.dataDir, "nope");
  const partly = { ...config, claudeCode: { ...config.claudeCode, projectsDirs: [logs, nope] } };
  const result = await collect(partly);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, [`claude-code: log directory not found: ${nope}`]);
  assert.deepEqual(result.days, ["2026-11-13", "2026-11-14"]);
});

test("a message right after an interruption has no wait, even if a reply finished before it", async () => {
  const { logs, config } = setup({ timezone: "UTC" });
  const row = (r: Record<string, unknown>) => JSON.stringify({ sessionId: "sess-i", cwd: "/work/gamma", ...r });
  writeFileSync(
    join(logs, "-work-beta/interrupt.jsonl"),
    `${[
      row({
        type: "assistant",
        uuid: "i1",
        timestamp: "2026-11-20T10:00:00.000Z",
        requestId: "req_i1",
        message: { id: "msg_i1", model: "claude-sonnet-4-5", stop_reason: "end_turn", usage: { input_tokens: 1 } },
      }),
      row({
        type: "user",
        uuid: "i2",
        timestamp: "2026-11-20T10:00:30.000Z",
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
      }),
      row({
        type: "user",
        uuid: "i3",
        timestamp: "2026-11-20T10:01:00.000Z",
        origin: { kind: "human" },
        promptSource: "typed",
        message: { role: "user", content: "Try again" },
      }),
    ].join("\n")}\n`,
  );
  await collect(config);
  const t = daily(config, "2026-11-20").totals;
  assert.equal(t.interrupts, 1);
  assert.deepEqual(t.wait, { count: 0, medianMs: null, p90Ms: null, away: 0, noPriorReply: 1 });
});

for (const sameRequest of [false, true]) {
  test(`a parent response read after its subagent copy, across midnight, is counted once (same requestId: ${sameRequest})`, async () => {
    const response = (uuid: string, ts: string, requestId: string, sidechain: boolean) =>
      JSON.stringify({
        type: "assistant",
        uuid,
        sessionId: "sess-m",
        cwd: "/work/gamma",
        timestamp: ts,
        isSidechain: sidechain,
        requestId,
        message: { id: "msg_m", model: "claude-sonnet-4-5", stop_reason: "end_turn", usage: { input_tokens: 10 } },
      });
    const copy = `${response("m1", "2026-11-20T23:59:59.000Z", sameRequest ? "req_parent" : "req_copy", true)}\n`;
    const parent = `${response("m2", "2026-11-21T00:00:01.000Z", "req_parent", false)}\n`;
    const responsesOn = (config: Config) =>
      readdirSync(join(config.dataDir, "daily"))
        .map((f) => [f, (JSON.parse(readFileSync(join(config.dataDir, "daily", f), "utf8")) as Daily).totals])
        .filter(([f]) => String(f) >= "2026-11-20")
        .map(([f, t]) => [f, (t as Daily["totals"]).apiResponses]);

    const inc = setup({ timezone: "UTC" });
    const file = join(inc.logs, "-work-beta/midnight.jsonl");
    writeFileSync(file, copy);
    await collect(inc.config);
    appendFileSync(file, parent);
    await collect(inc.config);

    const once = setup({ timezone: "UTC" });
    writeFileSync(join(once.logs, "-work-beta/midnight.jsonl"), copy + parent);
    await collect(once.config);

    assert.deepEqual(responsesOn(inc.config), [
      ["2026-11-20.json", 0],
      ["2026-11-21.json", 1],
    ]);
    assert.deepEqual(dailyFiles(inc.config), dailyFiles(once.config));
  });
}

test("changing the initiatives or the server settings does not read the logs again", async () => {
  const { config } = setup();
  await collect(config);
  const warnings: string[] = [];
  const result = await collect(
    {
      ...config,
      initiatives: [{ date: "2026-11-13", name: "made up" }],
      web: { host: "0.0.0.0", port: 9000, lateNightHours: { from: 0, to: 6 }, lowDayInterventions: 1 },
    },
    { warn: (m) => warnings.push(m) },
  );
  assert.equal(result.rebuilt, false);
  assert.equal(result.newEvents, 0);
  assert.deepEqual(warnings, []);
});

// ---- who started the session ----

const row = (session: string, uuid: string, ts: string, cwd: string, rest: object) =>
  JSON.stringify({ uuid, sessionId: session, timestamp: ts, cwd, ...rest });
const prompt = (session: string, uuid: string, ts: string, cwd: string, text: string) =>
  row(session, uuid, ts, cwd, { type: "user", origin: { kind: "human" }, message: { role: "user", content: text } });
const worked = (session: string, uuid: string, ts: string, cwd: string, durationMs: number) =>
  row(session, uuid, ts, cwd, { type: "system", subtype: "turn_duration", durationMs });
const replied = (session: string, uuid: string, ts: string, cwd: string, output: number) =>
  row(session, uuid, ts, cwd, {
    type: "assistant",
    requestId: `req_${uuid}`,
    message: {
      id: `msg_${uuid}`,
      model: "claude-sonnet-4-5",
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: output, cache_read_input_tokens: 1000 },
    },
  });

const RULES = { claudeCode: { injectedPrompts: ["[tool]"] } };
/** An empty log directory with the given files, in UTC. */
function starterSetup(files: Record<string, string[]>, overrides: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "kanten-starter-"));
  const logs = join(root, "projects");
  mkdirSync(join(logs, "p"), { recursive: true });
  const write = (name: string, lines: string[]) =>
    writeFileSync(join(logs, "p", `${name}.jsonl`), `${lines.join("\n")}\n`);
  for (const [name, lines] of Object.entries(files)) write(name, lines);
  const config = parseConfig({
    timezone: "UTC",
    dataDir: join(root, "data"),
    pricing: { fetch: false },
    ...overrides,
    claudeCode: { projectsDirs: [logs], ...RULES.claudeCode },
  });
  return { config, write };
}
const workOf = (config: Config, date: string) =>
  Object.fromEntries(Object.entries(daily(config, date).totals.byStarter).map(([k, v]) => [k, v.durationMs]));

test("working time and tokens are split by who started the session", async () => {
  const bot = "/home/demo/.orca/bots/helper";
  const { config } = starterSetup({
    human: [
      prompt("h", "h1", "2026-11-13T10:00:00.000Z", "/work/a", "Please do this"),
      replied("h", "h2", "2026-11-13T10:01:00.000Z", "/work/a", 10),
      worked("h", "h3", "2026-11-13T10:01:01.000Z", "/work/a", 100),
      // A tool's prompt later in the session does not change who started it.
      prompt("h", "h4", "2026-11-13T11:00:00.000Z", "/work/a", "[tool] go on"),
      worked("h", "h5", "2026-11-13T11:01:00.000Z", "/work/a", 200),
    ],
    auto: [
      prompt("a", "a1", "2026-11-13T10:00:00.000Z", "/work/a", "[tool] start"),
      replied("a", "a2", "2026-11-13T10:01:00.000Z", "/work/a", 20),
      worked("a", "a3", "2026-11-13T10:01:01.000Z", "/work/a", 1000),
      prompt("a", "a4", "2026-11-13T11:00:00.000Z", "/work/a", "Looks wrong"),
      worked("a", "a5", "2026-11-13T11:01:00.000Z", "/work/a", 2000),
    ],
    // The directory of the first event counts: a person's message to a bot is the bot's session, and stays so.
    bot: [
      prompt("b", "b1", "2026-11-13T10:00:00.000Z", bot, "Hello bot"),
      replied("b", "b2", "2026-11-13T10:01:00.000Z", "/work/a", 40),
      worked("b", "b3", "2026-11-13T10:01:01.000Z", "/work/a", 10_000),
    ],
    nobody: [worked("n", "n1", "2026-11-13T10:00:00.000Z", "/work/a", 4000)],
  });
  await collect(config);
  assert.deepEqual(workOf(config, "2026-11-13"), { human: 300, auto: 7000, bot: 10_000 });
  const d = daily(config, "2026-11-13");
  const s = d.totals.byStarter;
  assert.deepEqual(
    [s.human.tokens, s.auto.tokens, s.bot.tokens].map((t) => [t.output, t.cacheRead, t.total]),
    [
      [10, 1000, 1011],
      [20, 1000, 1021],
      [40, 1000, 1041],
    ],
  );
  // The parts add up to the whole.
  assert.equal(d.totals.agentTurns.durationMs, 17_300);
  assert.equal(d.totals.tokens.total, 1011 + 1021 + 1041);
  assert.equal(d.projects["/work/a"]?.byStarter.bot.durationMs, 10_000);
});

test("botProjects replaces the default pattern of bots", async () => {
  const files = {
    x: [
      prompt("x", "x1", "2026-11-13T10:00:00.000Z", "/srv/robot/one", "Hello"),
      worked("x", "x2", "2026-11-13T10:01:00.000Z", "/srv/robot/one", 1),
    ],
    y: [
      prompt("y", "y1", "2026-11-13T10:00:00.000Z", "/home/demo/.orca/bots/one", "Hello"),
      worked("y", "y2", "2026-11-13T10:01:00.000Z", "/home/demo/.orca/bots/one", 10),
    ],
  };
  const { config } = starterSetup(files, { botProjects: ["/srv/robot"] });
  await collect(config);
  assert.deepEqual(workOf(config, "2026-11-13"), { human: 10, auto: 0, bot: 1 });
});

test("a session over several days keeps its starter, and each event counts on its own day", async () => {
  const lines = [
    prompt("l", "l1", "2026-11-10T23:00:00.000Z", "/work/a", "[tool] start"),
    worked("l", "l2", "2026-11-10T23:10:00.000Z", "/work/a", 1),
    // Far from the first day, so not in the files around that day, and after a person's message.
    prompt("l", "l3", "2026-11-16T10:00:00.000Z", "/work/a", "And this"),
    worked("l", "l4", "2026-11-16T10:10:00.000Z", "/work/a", 10),
  ];
  const once = starterSetup({ l: lines });
  await collect(once.config);
  assert.deepEqual(workOf(once.config, "2026-11-10"), { human: 0, auto: 1, bot: 0 });
  assert.deepEqual(workOf(once.config, "2026-11-16"), { human: 0, auto: 10, bot: 0 });

  // Also when the later day is read in a later run.
  const twice = starterSetup({ l: lines.slice(0, 2) });
  await collect(twice.config);
  twice.write("l", lines);
  const second = await collect(twice.config);
  assert.deepEqual(second.days, ["2026-11-16"]);
  assert.deepEqual(dailyFiles(twice.config), dailyFiles(once.config));
});

test("a session that started before since keeps its starter, read at once or in two runs", async () => {
  const bot = "/home/demo/.orca/bots/helper";
  const lines = [
    prompt("h", "h1", "2026-11-01T10:00:00.000Z", "/work/a", "Please start"),
    prompt("b", "b1", "2026-11-01T10:00:00.000Z", bot, "Hello"),
    prompt("h", "h2", "2026-11-05T10:00:00.000Z", "/work/a", "[tool] go on"),
    worked("h", "h3", "2026-11-05T10:10:00.000Z", "/work/a", 100),
    worked("b", "b2", "2026-11-05T10:10:00.000Z", "/work/a", 7),
  ];
  const once = starterSetup({ l: lines }, { since: "2026-11-04" });
  await collect(once.config);
  assert.deepEqual(workOf(once.config, "2026-11-05"), { human: 100, auto: 0, bot: 7 });
  const twice = starterSetup({ l: lines.slice(0, 2) }, { since: "2026-11-04" });
  await collect(twice.config);
  twice.write("l", lines);
  await collect(twice.config);
  assert.deepEqual(dailyFiles(twice.config), dailyFiles(once.config));
  // A rebuild without `since` does not make days of the starts alone.
  await collect({ ...once.config, since: null }, { rebuild: true });
  assert.deepEqual(Object.keys(dailyFiles(once.config)), ["2026-11-05.json"]);
  assert.deepEqual(workOf(once.config, "2026-11-05"), { human: 100, auto: 0, bot: 7 });
});

test("when the start of a session is read only later, its other days are written again", async () => {
  const start = [prompt("s", "s1", "2026-11-10T10:00:00.000Z", "/work/a", "Please start")];
  const rest = [
    prompt("s", "s2", "2026-11-12T10:00:00.000Z", "/work/a", "[tool] go on"),
    worked("s", "s3", "2026-11-12T10:10:00.000Z", "/work/a", 7),
  ];
  const { config, write } = starterSetup({ rest });
  await collect(config);
  assert.deepEqual(workOf(config, "2026-11-12"), { human: 0, auto: 7, bot: 0 });
  write("start", start);
  const result = await collect(config);
  assert.deepEqual(result.days, ["2026-11-10", "2026-11-12"]);
  assert.deepEqual(workOf(config, "2026-11-12"), { human: 7, auto: 0, bot: 0 });
});

test("a note a parent agent sent with orca terminal send is an injected prompt", async () => {
  const notes = [
    "親から: made-up note",
    "親より：made-up note",
    '<pasted_content id="ab12">\n親から: made-up note\n</pasted_content id="ab12">',
  ];
  const people = [
    "親からの連絡を読んで",
    "この件は親から: と書かれていた",
    '<pasted_content id="ab12">\nmade-up log\n親から: note\n</pasted_content id="ab12">',
  ];
  const { config } = starterSetup({
    notes: [...notes, ...people].map((text, i) => prompt("n", `n${i}`, `2026-11-13T10:0${i}:00.000Z`, "/work/a", text)),
  });
  await collect(config);
  const t = daily(config, "2026-11-13").totals;
  assert.equal(t.injectedPrompts, notes.length);
  assert.equal(t.interventions, people.length);
});

// ---- what was read is never dropped ----

const eventsOf = (config: Config) => {
  const dir = join(config.dataDir, "events");
  return Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
};

test("no setting, upgrade or --rebuild drops events or days whose logs are gone", async () => {
  const { logs, config } = setup();
  await collect(config);
  const events = eventsOf(config);
  const files = dailyFiles(config);
  rmSync(logs, { recursive: true });
  mkdirSync(logs);

  const changes: [string, Config][] = [
    ["--rebuild", config],
    ["awayThresholdMinutes", { ...config, awayThresholdMinutes: 1 }],
    ["botProjects", { ...config, botProjects: ["/work/alpha"] }],
    ["pricing.enabled", { ...config, pricing: { enabled: false, fetch: false } }],
    ["excludeProjects", { ...config, excludeProjects: [...config.excludeProjects, "/work/beta"] }],
    ["since", { ...config, since: "2026-11-14" }],
    ["timezone", { ...config, timezone: "UTC" }],
    ["classify", { ...config, classify: parseConfig({ classify: { categories: { ack: { only: ["x"] } } } }).classify }],
    ["codex", { ...config, codex: { ...config.codex, injectedPrompts: ["x"] } }],
    ["claudeCode", { ...config, claudeCode: { ...config.claudeCode, injectedPrompts: ["x"], countSdkPrompts: true } }],
    ["projectsDirs", { ...config, claudeCode: { ...config.claudeCode, projectsDirs: [join(logs, "other")] } }],
  ];
  for (const [name, changed] of changes) {
    await collect(changed, { rebuild: name === "--rebuild" });
    assert.deepEqual(eventsOf(config), events, name);
    for (const f of Object.keys(files)) assert.ok(f in dailyFiles(config), `${name}: ${f}`);
    // Back to the first settings: every day comes back as it was.
    await collect(config, { rebuild: true });
    const now = dailyFiles(config);
    for (const [f, content] of Object.entries(files)) assert.equal(now[f], content, `${name}: ${f}`);
  }

  // An upgrade: the state and the days were written by an older version.
  const statePath = join(config.dataDir, "state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  writeFileSync(statePath, JSON.stringify({ ...state, fingerprint: "older" }));
  for (const f of Object.keys(files)) {
    const d = JSON.parse(files[f] as string);
    delete d.totals.byStarter;
    writeFileSync(join(config.dataDir, "daily", f), JSON.stringify({ ...d, schemaVersion: 1 }));
  }
  const upgraded = await collect(config);
  assert.equal(upgraded.rebuilt, true);
  assert.equal(upgraded.filesRead, 0);
  assert.deepEqual(eventsOf(config), events);
  for (const [f, content] of Object.entries(files)) assert.equal(dailyFiles(config)[f], content, f);
  assert.equal((await collect(config)).rebuilt, false);

  // A day with no events left to make it from stays as it is, and so do the events when the state is lost.
  rmSync(join(config.dataDir, "events", "2026-11-14.jsonl"));
  const left = eventsOf(config);
  rmSync(statePath);
  writeFileSync(join(config.dataDir, "daily", "2026-11-01.json"), "{}");
  await collect(config, { rebuild: true });
  assert.deepEqual(eventsOf(config), left);
  assert.equal(dailyFiles(config)["2026-11-01.json"], "{}");
});

test("a new injected-prompt rule counts for the rows read from then on", async () => {
  const before = prompt("r", "r1", "2026-11-13T10:00:00.000Z", "/work/a", "Nightly run");
  const { config, write } = starterSetup({ r: [before] });
  await collect(config);
  const changed = { ...config, claudeCode: { ...config.claudeCode, injectedPrompts: ["Nightly"] } };
  write("r", [before, prompt("r", "r2", "2026-11-14T10:00:00.000Z", "/work/a", "Nightly run")]);
  await collect(changed, { rebuild: true });
  assert.equal(daily(config, "2026-11-13").totals.interventions, 1);
  assert.equal(daily(config, "2026-11-14").totals.injectedPrompts, 1);
});

test("after a change of time zone no day counts events of another day", async () => {
  const { config, write } = starterSetup({
    z: [prompt("z", "z1", "2026-11-13T23:30:00.000Z", "/work/a", "Late")],
  });
  await collect(config);
  write("z", []);
  const tokyo = { ...config, timezone: "Asia/Tokyo" };
  await collect(tokyo);
  assert.equal(daily(config, "2026-11-13").totals.interventions, 0);
  assert.equal(daily(config, "2026-11-14").totals.interventions, 1);
});

test("a day whose events are gone keeps its counts, whatever makes its daily file be written again", async () => {
  const { config, write } = starterSetup({
    z: [
      prompt("z", "z1", "2026-11-13T10:00:00.000Z", "/work/a", "One"),
      prompt("z", "z2", "2026-11-14T10:00:00.000Z", "/work/a", "Two"),
    ],
  });
  await collect(config);
  const lost = dailyFiles(config)["2026-11-13.json"];
  write("z", []);
  rmSync(join(config.dataDir, "events", "2026-11-13.jsonl"));
  // An outcome on that day makes it be written again too.
  const merge = { id: "github:pr:x", ts: "2026-11-13T12:00:00Z", type: "merge", source: "github", repo: "o/r" };
  mkdirSync(join(config.dataDir, "outcomes"));
  writeFileSync(
    join(config.dataDir, "outcomes", "2026-11-13.jsonl"),
    `${JSON.stringify({ ...merge, manual: true, checkToMergeMs: null })}\n`,
  );
  const warnings: string[] = [];
  const result = await collect({ ...config, timezone: "Asia/Tokyo" }, { warn: (m) => warnings.push(m) });
  assert.equal(result.rebuilt, true);
  await collect(config, { rebuild: true });
  assert.equal(dailyFiles(config)["2026-11-13.json"], lost);
  assert.equal(daily(config, "2026-11-14").totals.interventions, 1);
  assert.ok(warnings.some((w) => w.startsWith("2026-11-13: kept")));
});
