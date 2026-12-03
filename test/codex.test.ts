import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { Daily } from "../src/aggregate/daily.ts";
import { collect } from "../src/collect.ts";
import { type Config, parseConfig } from "../src/config.ts";
import { codexUsage } from "../src/sources/codex/parse.ts";

// Made-up rollout files in the shape Codex CLI 0.164 writes. Only the fields kanten reads are filled in.

type Row = Record<string, unknown>;
const at = (hms: string) => `2026-11-13T${hms}.000Z`;
const line = (ts: string, type: string, payload: Row) => JSON.stringify({ timestamp: ts, type, payload });
const meta = (ts: string, id: string, cwd: string, source: unknown = "cli") =>
  line(ts, "session_meta", { id, cwd, source, originator: "codex-tui" });
const context = (ts: string, model: string, cwd: string) => line(ts, "turn_context", { model, cwd });
const event = (ts: string, payload: Row) => line(ts, "event_msg", payload);
const started = (ts: string, turn: string, trigger?: string) =>
  event(ts, {
    type: "task_started",
    turn_id: turn,
    ...(trigger === undefined ? {} : { turn_attribution: { turn_id: turn, turn_trigger: trigger } }),
  });
const userMessage = (ts: string, turn: string, text: string) =>
  event(ts, {
    type: "item_completed",
    turn_id: turn,
    item: { type: "UserMessage", content: [{ type: "text", text }] },
  });
const complete = (ts: string, turn: string, durationMs: number) =>
  event(ts, { type: "task_complete", turn_id: turn, duration_ms: durationMs });
const aborted = (ts: string, turn: string) => event(ts, { type: "turn_aborted", turn_id: turn, reason: "interrupted" });
const usage = (input: number, cached: number, output: number) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  cache_write_input_tokens: 0,
  output_tokens: output,
  reasoning_output_tokens: Math.floor(output / 2),
  total_tokens: input + output,
});
const record = (ts: string, turn: string, responseId: string, u: Row) =>
  line(ts, "token_usage_record", { turn_id: turn, response_id: responseId, usage: u });
const tokenCount = (ts: string, last: Row, total: Row) =>
  event(ts, { type: "token_count", info: { last_token_usage: last, total_token_usage: total } });

/** A person's thread: a turn, an injected prompt, an interrupted turn and one after it. */
const PERSON = [
  meta(at("16:00:00"), "thread-p", "/work/alpha"),
  context(at("16:00:00"), "gpt-made-up", "/work/alpha"),
  started(at("16:00:01"), "t1", "user"),
  userMessage(at("16:00:01"), "t1", "Fix the parser please"),
  record(at("16:00:10"), "t1", "resp_1", usage(1000, 800, 50)),
  tokenCount(at("16:00:10"), usage(1000, 800, 50), usage(1000, 800, 50)),
  complete(at("16:00:30"), "t1", 29_000),
  started(at("16:10:30"), "t2", "user"),
  userMessage(at("16:10:30"), "t2", "[Orca: made-up coordinator note]"),
  record(at("16:10:40"), "t2", "resp_2", usage(500, 0, 10)),
  complete(at("16:11:00"), "t2", 30_000),
  started(at("16:20:00"), "t3", "user"),
  userMessage(at("16:20:00"), "t3", "Now the tests"),
  aborted(at("16:20:30"), "t3"),
  started(at("16:21:00"), "t4", "user"),
  userMessage(at("16:21:00"), "t4", "Only the unit tests"),
  record(at("16:21:30"), "t4", "resp_3", usage(300, 100, 20)),
  complete(at("16:22:00"), "t4", 60_000),
];

/** Started by `codex exec` from a script. */
const EXEC = [
  meta(at("17:00:00"), "thread-e", "/work/beta", "exec"),
  context(at("17:00:00"), "gpt-made-up", "/work/beta"),
  started(at("17:00:01"), "e1", "exec"),
  record(at("17:00:05"), "e1", "resp_9", usage(100, 0, 5)),
  complete(at("17:00:06"), "e1", 5_000),
];

/** A review subagent: its turn is not a person's, but its tokens count. */
const SUBAGENT = [
  meta(at("18:00:00"), "thread-s", "/work/alpha", { subagent: "review" }),
  context(at("18:00:00"), "gpt-made-up", "/work/alpha"),
  started(at("18:00:01"), "s1", "user"),
  record(at("18:00:05"), "s1", "resp_10", usage(200, 0, 5)),
  complete(at("18:00:06"), "s1", 5_000),
];

/** An older file with running token counts only; the second count repeats the first. */
const OLD = [
  meta(at("19:00:00"), "thread-o", "/work/beta"),
  context(at("19:00:00"), "gpt-older", "/work/beta"),
  started(at("19:00:01"), "o1"),
  userMessage(at("19:00:01"), "o1", "Hello"),
  tokenCount(at("19:00:05"), usage(100, 50, 10), usage(100, 50, 10)),
  tokenCount(at("19:00:06"), usage(100, 50, 10), usage(100, 50, 10)),
  tokenCount(at("19:00:09"), usage(200, 100, 20), usage(300, 150, 30)),
  complete(at("19:00:10"), "o1", 9_000),
];

function write(file: string, rows: string[]) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${rows.join("\n")}\n`);
}

function setup(codex: Row = {}): { root: string; config: Config } {
  const root = mkdtempSync(join(tmpdir(), "kanten-codex-"));
  const sessions = join(root, "codex", "sessions");
  write(join(sessions, "2026/11/13/rollout-2026-11-13T16-00-00-thread-p.jsonl"), PERSON);
  write(join(sessions, "2026/11/13/rollout-2026-11-13T17-00-00-thread-e.jsonl"), EXEC);
  write(join(sessions, "2026/11/13/rollout-2026-11-13T18-00-00-thread-s.jsonl"), SUBAGENT);
  write(join(sessions, "2026/11/13/rollout-2026-11-13T19-00-00-thread-o.jsonl"), OLD);
  // The same thread moved to the archive must not count twice.
  const archived = join(root, "codex", "archived_sessions");
  write(join(archived, "rollout-2026-11-13T17-00-00-thread-e.jsonl"), EXEC);
  mkdirSync(join(root, "claude"));
  const config = parseConfig({
    timezone: "UTC",
    dataDir: join(root, "data"),
    pricing: { fetch: false },
    claudeCode: { projectsDirs: [join(root, "claude")] },
    codex: { enabled: true, sessionsDirs: [sessions, archived], ...codex },
  });
  return { root, config };
}

function daily(config: Config, date: string): Daily {
  return JSON.parse(readFileSync(join(config.dataDir, "daily", `${date}.json`), "utf8"));
}

test("Codex sessions become interventions, waits, turns and tokens", async () => {
  const { config } = setup();
  const result = await collect(config);
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.deepEqual(result.days, ["2026-11-13"]);

  const d = daily(config, "2026-11-13");
  const cx = d.sources.codex;
  assert.ok(cx);
  assert.deepEqual(Object.keys(d.sources), ["codex"]);
  assert.equal(cx.sessions, 4); // thread-p, thread-e, thread-s, thread-o; the archived copy is the same thread
  // t1, t3, t4 and o1. t2 matched the Orca rule, e1 came from codex exec, s1 from a subagent.
  assert.equal(cx.interventions, 4);
  assert.equal(cx.injectedPrompts, 2);
  assert.equal(cx.interrupts, 1);
  assert.deepEqual(cx.byCategory, { unclassified: 4 });
  // t3 waited from t2's end (16:11:00) to 16:20:00. t1, o1 had no reply before; t4 came after an interruption.
  assert.deepEqual(cx.wait, { count: 1, medianMs: 540_000, p90Ms: 540_000, away: 0, noPriorReply: 3 });
  assert.deepEqual(cx.agentTurns, { count: 6, durationMs: 29_000 + 30_000 + 60_000 + 5_000 + 5_000 + 9_000 });
  // resp_1..3, resp_9, resp_10, and the two distinct running counts of the old file.
  assert.equal(cx.apiResponses, 7);
  assert.deepEqual(cx.tokens, {
    input: 200 + 500 + 200 + 100 + 200 + 50 + 100,
    output: 50 + 10 + 20 + 5 + 5 + 10 + 20,
    cacheCreation5m: 0,
    cacheCreation1h: 0,
    cacheRead: 800 + 100 + 50 + 100,
    total: 1000 + 500 + 300 + 100 + 200 + 100 + 200 + 50 + 10 + 20 + 5 + 5 + 10 + 20,
  });
  // OpenAI models are not in the price table yet.
  assert.equal(cx.unpricedResponses, 7);
  assert.deepEqual(d.totals, cx);
  assert.deepEqual(Object.keys(d.projects), ["/work/alpha", "/work/beta"]);
  assert.deepEqual(Object.keys(d.models), ["gpt-made-up", "gpt-older"]);
  assert.equal(d.outcomes, undefined);

  const all = readdirSync(join(config.dataDir, "events"))
    .map((f) => readFileSync(join(config.dataDir, "events", f), "utf8"))
    .join("\n");
  for (const text of ["Fix the parser", "Now the tests", "made-up coordinator"]) {
    assert.ok(!all.includes(text), `"${text}" was written to the data directory`);
  }
});

test("Codex logs read in two runs give the same result as one run", async () => {
  const once = setup();
  await collect(once.config);

  const twice = setup();
  const file = join(dirname(twice.config.codex.sessionsDirs[0] as string), "sessions/2026/11/13");
  const person = join(file, "rollout-2026-11-13T16-00-00-thread-p.jsonl");
  // Stop between the start of t3 and its user message, so the pending turn has to survive in the state.
  const cut = PERSON.findIndex((l) => l.includes("Now the tests"));
  write(person, PERSON.slice(0, cut));
  await collect(twice.config);
  appendFileSync(person, `${PERSON.slice(cut).join("\n")}\n`);
  const second = await collect(twice.config);
  assert.equal(second.filesRead, 1);

  assert.deepEqual(daily(twice.config, "2026-11-13"), daily(once.config, "2026-11-13"));
});

test("Codex is read only when enabled, and a missing sessions directory fails the run", async () => {
  const { root, config } = setup();
  const off = { ...config, codex: { ...config.codex, enabled: false } };
  const result = await collect(off);
  assert.equal(result.ok, true);
  assert.deepEqual(result.days, []);

  const missing = join(root, "nowhere");
  const broken = { ...config, codex: { ...config.codex, sessionsDirs: [missing] } };
  const failed = await collect(broken);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.errors, [`codex: log directory not found: ${missing}`]);
});

test("Codex work is split by who started the thread; a review thread is a tool's", async () => {
  const { root, config } = setup();
  write(join(root, "codex/sessions/2026/11/13/rollout-2026-11-13T20-00-00-thread-n.jsonl"), [
    meta(at("20:00:00"), "thread-n", "/work/alpha"),
    started(at("20:00:01"), "n1", "user"),
    userMessage(at("20:00:01"), "n1", "親から: made-up note"),
    complete(at("20:00:03"), "n1", 2_000),
  ]);
  await collect(config);
  const t = daily(config, "2026-11-13").totals;
  assert.equal(t.injectedPrompts, 3); // t2, e1 and the parent's note
  // thread-p and thread-o; its injected t2 does not change who started thread-p.
  assert.equal(t.byStarter.human.durationMs, 29_000 + 30_000 + 60_000 + 9_000);
  // codex exec, the review thread and the thread a parent agent's note started.
  assert.equal(t.byStarter.auto.durationMs, 5_000 + 5_000 + 2_000);
  assert.equal(t.byStarter.bot.durationMs, 0);
  assert.equal(t.byStarter.auto.tokens.total, 105 + 205);
});

test("injected-prompt rules for Codex come from its own setting", async () => {
  const { config } = setup({ injectedPrompts: ["Only the"], useDefaultInjectedPrompts: false });
  await collect(config);
  const cx = daily(config, "2026-11-13").sources.codex;
  // t2 is a person's turn now that the Orca rule is off; t4 matches the new rule.
  assert.equal(cx?.interventions, 4);
  assert.equal(cx?.injectedPrompts, 2);
});

test("cached input is part of Codex's input tokens, so it is taken out of the input", () => {
  assert.deepEqual(codexUsage(usage(1000, 800, 50)), {
    input: 200,
    output: 50,
    cacheCreation5m: 0,
    cacheCreation1h: 0,
    cacheRead: 800,
  });
});

test("a running count written before the first per-response record is not counted twice", async () => {
  const { config } = setup();
  const sessions = config.codex.sessionsDirs[0] as string;
  write(join(sessions, "2026/11/13/rollout-2026-11-13T20-00-00-thread-r.jsonl"), [
    meta(at("20:00:00"), "thread-r", "/work/gamma"),
    context(at("20:00:00"), "gpt-made-up", "/work/gamma"),
    started(at("20:00:01"), "r1", "user"),
    userMessage(at("20:00:01"), "r1", "Go"),
    tokenCount(at("20:00:05"), usage(100, 0, 10), usage(100, 0, 10)),
    record(at("20:00:05"), "r1", "resp_r1", usage(100, 0, 10)),
    record(at("20:00:08"), "r1", "resp_r2", usage(50, 0, 5)),
    tokenCount(at("20:00:08"), usage(50, 0, 5), usage(150, 0, 15)),
    complete(at("20:00:09"), "r1", 8_000),
  ]);
  await collect(config);
  const gamma = daily(config, "2026-11-13").projects["/work/gamma"];
  assert.equal(gamma?.apiResponses, 2);
  assert.equal(gamma?.tokens.total, 165);
});
