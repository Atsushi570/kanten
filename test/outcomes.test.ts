import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Daily } from "../src/aggregate/daily.ts";
import { collect } from "../src/collect.ts";
import { type Config, parseConfig } from "../src/config.ts";
import type { RunCommand } from "../src/sources/command.ts";
import { collectGithub } from "../src/sources/github/index.ts";

// Every answer of `gh` and `orca` here is made up, in the shape those commands return.

type Row = Record<string, unknown>;

function setup(extra: Row): Config {
  const root = mkdtempSync(join(tmpdir(), "kanten-outcomes-"));
  mkdirSync(join(root, "claude"));
  return parseConfig({
    timezone: "UTC",
    dataDir: join(root, "data"),
    excludeProjects: ["/work/secret"],
    pricing: { fetch: false },
    claudeCode: { projectsDirs: [join(root, "claude")] },
    ...extra,
  });
}

function daily(config: Config, date: string): Daily {
  return JSON.parse(readFileSync(join(config.dataDir, "daily", `${date}.json`), "utf8"));
}

/** Answers each call with the first handler whose key the joined arguments contain, and records the calls. */
function fakeRun(handlers: [string, (args: string[]) => unknown][]): { run: RunCommand; calls: string[][] } {
  const calls: string[][] = [];
  const run: RunCommand = async (_command, args) => {
    calls.push(args);
    const joined = args.join(" ");
    const handler = handlers.find(([key]) => joined.includes(key));
    if (!handler) throw new Error(`unexpected call: ${joined}`);
    return JSON.stringify(handler[1](args));
  };
  return { run, calls };
}

const pr = (id: string, repo: string, mergedAt: string, mergedBy: string, autoMerge = 0) => ({
  id,
  repository: { nameWithOwner: repo },
  mergedAt,
  headRefOid: `sha-${id}`,
  mergedBy: { __typename: mergedBy },
  timelineItems: { filteredCount: autoMerge },
});

const search = (nodes: Row[], next: string | null = null) => ({
  data: {
    search: { issueCount: nodes.length, pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes },
  },
});

const workflowRun = (workflowId: number, conclusion: string, updatedAt: string, event = "pull_request") => ({
  workflow_id: workflowId,
  event,
  status: "completed",
  conclusion,
  updated_at: updatedAt,
});

function githubHandlers(): [string, (args: string[]) => unknown][] {
  return [
    // Two pages for the author search; the second page of results is asked with the cursor.
    ["cursor=page2", () => search([pr("PR_2", "made-up/app", "2026-11-20T12:00:00Z", "User", 1)])],
    ["author:@me", () => search([pr("PR_1", "made-up/app", "2026-11-20T10:00:00Z", "User")], "page2")],
    // PR_1 again as assignee, and one merged by a bot in a repository the config leaves out.
    [
      "assignee:@me",
      () =>
        search([
          pr("PR_1", "made-up/app", "2026-11-20T10:00:00Z", "User"),
          pr("PR_3", "made-up/excluded", "2026-11-20T11:00:00Z", "Bot"),
          pr("PR_4", "made-up/lib", "2026-11-21T09:00:00Z", "Bot"),
        ]),
    ],
    [
      "head_sha=sha-PR_1",
      () => ({
        workflow_runs: [
          workflowRun(1, "failure", "2026-11-20T09:30:00Z"),
          // A rerun of workflow 1 passed later; it replaces the failure.
          workflowRun(1, "success", "2026-11-20T09:40:00Z"),
          workflowRun(2, "skipped", "2026-11-20T09:50:00Z"),
          // Runs that ended after the merge (the push to main) do not count.
          workflowRun(1, "success", "2026-11-20T10:05:00Z", "push"),
        ],
      }),
    ],
    ["head_sha=sha-PR_2", () => ({ workflow_runs: [workflowRun(1, "failure", "2026-11-20T11:00:00Z")] })],
    ["head_sha=sha-PR_3", () => ({ workflow_runs: [] })],
    ["head_sha=sha-PR_4", () => ({ workflow_runs: [] })],
  ];
}

test("GitHub: merged pull requests, manual merges and the time from checks to merge", async () => {
  const config = setup({ github: { enabled: true, excludeRepos: ["made-up/excluded"], lookbackDays: 7 } });
  const { run, calls } = fakeRun(githubHandlers());
  const result = await collect(config, { runCommand: run, now: () => new Date("2026-11-22T00:00:00Z") });
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.deepEqual(result.days, ["2026-11-20", "2026-11-21"]);

  const searches = calls.filter((a) => a[1] === "graphql").map((a) => a.find((x) => x.startsWith("q=")));
  assert.deepEqual(searches, [
    "q=is:pr is:merged author:@me merged:>=2026-11-15",
    "q=is:pr is:merged author:@me merged:>=2026-11-15",
    "q=is:pr is:merged assignee:@me merged:>=2026-11-15",
  ]);
  assert.ok(!calls.some((a) => a.join(" ").includes("sha-PR_3")), "an excluded repository was asked about");

  assert.deepEqual(daily(config, "2026-11-20").outcomes, {
    github: {
      mergedPrs: 2,
      manualMerges: 1, // PR_2 used auto-merge
      // PR_1: checks passed at 09:50, merged at 10:00. PR_2's checks failed.
      checkToMerge: { count: 1, medianMs: 600_000, p90Ms: 600_000 },
    },
  });
  assert.equal(daily(config, "2026-11-21").outcomes?.github?.manualMerges, 0); // merged by a bot

  // The next run looks back two days from the last one, and does not write the same merges again.
  const again = await collect(config, { runCommand: run, now: () => new Date("2026-11-23T00:00:00Z") });
  assert.ok(calls.some((a) => a.includes("q=is:pr is:merged author:@me merged:>=2026-11-20")));
  assert.equal(again.newEvents, 0);
  assert.equal(daily(config, "2026-11-20").outcomes?.github?.mergedPrs, 2);
});

test("GitHub: repos narrow the search, and since sets where the first run starts", async () => {
  const { run, calls } = fakeRun([["graphql", () => search([])]]);
  await collectGithub({
    run,
    command: "gh",
    repos: ["made-up/app", "made-up/lib"],
    excludeRepos: [],
    from: "2026-11-01",
  });
  assert.ok(calls[0]?.includes("q=is:pr is:merged author:@me merged:>=2026-11-01 repo:made-up/app repo:made-up/lib"));

  const config = setup({ since: "2026-11-10", github: { enabled: true } });
  const fake = fakeRun([["graphql", () => search([])]]);
  await collect(config, { runCommand: fake.run, now: () => new Date("2026-11-22T00:00:00Z") });
  assert.ok(fake.calls[0]?.includes("q=is:pr is:merged author:@me merged:>=2026-11-09"));
});

test("GitHub: a failing gh fails the source and the run, and the rest is still written", async () => {
  const config = setup({ github: { enabled: true }, orca: { enabled: true } });
  const run: RunCommand = async (command) => {
    if (command === "gh") throw new Error("gh api failed: HTTP 401");
    return JSON.stringify({ ok: true, result: { worktrees: [], runs: [] } });
  };
  const result = await collect(config, { runCommand: run, now: () => new Date("2026-11-22T00:00:00Z") });
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, ["github: gh api failed: HTTP 401"]);
  const state = JSON.parse(readFileSync(join(config.dataDir, "state.json"), "utf8"));
  assert.equal(state.lastRun.sources.github.ok, false);
  assert.equal(state.lastRun.sources.orca.ok, true);
  assert.equal(
    state.sources.github.fetchedThrough,
    undefined,
    "a failed run must not move the start of the next search",
  );
  assert.deepEqual(daily(config, "2026-11-22").outcomes?.orca?.items, { total: 0, byStatus: {} });
});

test("GitHub: GraphQL errors and a search too large to read whole are failures", async () => {
  const errors = fakeRun([["graphql", () => ({ errors: [{ message: "made-up error" }] })]]);
  await assert.rejects(
    collectGithub({ run: errors.run, command: "gh", repos: [], excludeRepos: [], from: "2026-11-01" }),
    /made-up error/,
  );
  const big = fakeRun([["graphql", () => ({ data: { search: { issueCount: 1001, pageInfo: {}, nodes: [] } } })]]);
  await assert.rejects(
    collectGithub({ run: big.run, command: "gh", repos: [], excludeRepos: [], from: "2026-11-01" }),
    /more than 1000/,
  );
});

const worktree = (id: string, status: string, lastActivity: string, extra: Row = {}) => ({
  id,
  path: `/work/${id}`,
  workspaceStatus: status,
  isMainWorktree: false,
  isArchived: false,
  lastActivityAt: Date.parse(lastActivity),
  ...extra,
});

const automationRun = (id: string, status: string, createdAt: string, path = "/work/repo") => ({
  id,
  status,
  createdAt: Date.parse(createdAt),
  runContext: { path },
});

test("Orca: workspace statuses, completions and automation runs", async () => {
  const config = setup({ orca: { enabled: true } });
  let worktrees: Row[] = [
    worktree("a", "in-progress", "2026-11-20T08:00:00Z"),
    worktree("b", "completed", "2026-11-19T15:00:00Z"),
    worktree("c", "in-review", "2026-11-20T08:00:00Z"),
    worktree("main", "in-progress", "2026-11-20T08:00:00Z", { isMainWorktree: true }),
    worktree("old", "completed", "2026-11-01T08:00:00Z", { isArchived: true }),
    worktree("secret", "completed", "2026-11-20T08:00:00Z"),
  ];
  let runs: Row[] = [
    automationRun("r1", "completed", "2026-11-20T04:00:00Z"),
    automationRun("r2", "skipped_precheck", "2026-11-20T05:00:00Z"),
    automationRun("r3", "running", "2026-11-20T06:00:00Z"),
    automationRun("r4", "completed", "2026-11-20T06:00:00Z", "/work/secret/x"),
  ];
  const { run, calls } = fakeRun([
    ["worktree list", () => ({ ok: true, result: { worktrees, truncated: false } })],
    ["automations runs", () => ({ ok: true, result: { runs } })],
  ]);

  const first = await collect(config, { runCommand: run, now: () => new Date("2026-11-20T09:00:00Z") });
  assert.equal(first.ok, true, first.errors.join("\n"));
  assert.ok(calls.every((a) => a.includes("--json")));
  // b was already completed when kanten first looked; it is dated by its last activity.
  assert.deepEqual(first.days, ["2026-11-19", "2026-11-20"]);
  assert.equal(daily(config, "2026-11-19").outcomes?.orca?.itemsCompleted, 1);
  assert.deepEqual(daily(config, "2026-11-20").outcomes?.orca, {
    items: { total: 3, byStatus: { completed: 1, "in-progress": 1, "in-review": 1 } },
    itemsCompleted: 0,
    automationRuns: { total: 3, completed: 1, byStatus: { completed: 1, running: 1, skipped_precheck: 1 } },
  });

  // a is done, r3 finished, and a new run started.
  worktrees = worktrees.map((w) => (w.id === "a" ? { ...w, workspaceStatus: "completed" } : w));
  runs = [
    ...runs.map((r) => (r.id === "r3" ? { ...r, status: "completed" } : r)),
    automationRun("r5", "dispatch_failed", "2026-11-20T10:00:00Z"),
  ];
  await collect(config, { runCommand: run, now: () => new Date("2026-11-20T12:00:00Z") });
  assert.deepEqual(daily(config, "2026-11-20").outcomes?.orca, {
    items: { total: 3, byStatus: { completed: 2, "in-review": 1 } },
    itemsCompleted: 1,
    automationRuns: {
      total: 4,
      completed: 2,
      byStatus: { completed: 2, dispatch_failed: 1, skipped_precheck: 1 },
    },
  });

  // Nothing changed: no completion is counted twice, and only a new snapshot is written.
  const third = await collect(config, { runCommand: run, now: () => new Date("2026-11-20T13:00:00Z") });
  assert.equal(third.newEvents, 1);
  assert.equal(daily(config, "2026-11-20").outcomes?.orca?.itemsCompleted, 1);
  assert.equal(daily(config, "2026-11-19").outcomes?.orca?.itemsCompleted, 1);
});

test("Orca: an error answer or a cut-off list fails the source", async () => {
  const config = setup({ orca: { enabled: true } });
  const { run } = fakeRun([
    ["worktree list", () => ({ ok: true, result: { worktrees: [], truncated: true } })],
    ["automations runs", () => ({ ok: false, error: { message: "runtime not reachable" } })],
  ]);
  const result = await collect(config, { runCommand: run, now: () => new Date("2026-11-20T09:00:00Z") });
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, [
    "orca: orca worktree list left some workspaces out",
    "orca: orca automations runs failed: runtime not reachable",
  ]);
});

test("the optional sources run only when enabled", async () => {
  const config = setup({});
  const { run, calls } = fakeRun([]);
  const result = await collect(config, { runCommand: run });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, []);
});

test("outcomes survive a rebuild of the logs, and days with only outcomes are written again", async () => {
  const config = setup({ orca: { enabled: true } });
  const { run } = fakeRun([
    [
      "worktree list",
      () => ({ ok: true, result: { worktrees: [worktree("a", "completed", "2026-11-20T08:00:00Z")] } }),
    ],
    ["automations runs", () => ({ ok: true, result: { runs: [] } })],
  ]);
  await collect(config, { runCommand: run, now: () => new Date("2026-11-20T09:00:00Z") });
  const before = daily(config, "2026-11-20");
  const result = await collect(config, { rebuild: true, runCommand: run, now: () => new Date("2026-11-22T10:00:00Z") });
  assert.equal(result.rebuilt, true);
  assert.deepEqual(result.days, ["2026-11-20", "2026-11-22"]);
  assert.deepEqual(daily(config, "2026-11-20"), before);
  assert.equal(before.outcomes?.orca?.itemsCompleted, 1);
  assert.equal(before.outcomes?.orca?.items?.total, 1);
});

test("Orca: a run whose status goes back to an earlier one ends with that status", async () => {
  const config = setup({ orca: { enabled: true } });
  let status = "running";
  const { run } = fakeRun([
    ["worktree list", () => ({ ok: true, result: { worktrees: [] } })],
    ["automations runs", () => ({ ok: true, result: { runs: [automationRun("r1", status, "2026-11-20T04:00:00Z")] } })],
  ]);
  for (const s of ["running", "dispatch_failed", "running"]) {
    status = s;
    await collect(config, { runCommand: run, now: () => new Date("2026-11-20T09:00:00Z") });
  }
  assert.deepEqual(daily(config, "2026-11-20").outcomes?.orca?.automationRuns.byStatus, { running: 1 });
});

test("GitHub: Actions runs are read page by page", async () => {
  const afterMerge = Array.from({ length: 100 }, () => workflowRun(1, "success", "2026-11-20T11:00:00Z", "push"));
  const { run, calls } = fakeRun([
    ["graphql", () => search([pr("PR_9", "made-up/app", "2026-11-20T10:00:00Z", "User")])],
    ["&page=1", () => ({ total_count: 101, workflow_runs: afterMerge })],
    ["&page=2", () => ({ total_count: 101, workflow_runs: [workflowRun(2, "success", "2026-11-20T09:00:00Z")] })],
  ]);
  const { events, errors } = await collectGithub({
    run,
    command: "gh",
    repos: [],
    excludeRepos: [],
    from: "2026-11-19",
  });
  assert.deepEqual(errors, []);
  assert.equal(events.length, 1); // found by both searches, kept once
  assert.equal(events[0]?.checkToMergeMs, 3_600_000);
  assert.equal(calls.filter((a) => a[1]?.includes("actions/runs")).length, 2);
});

test("GitHub: changing the repositories recounts written merges and starts the search over", async () => {
  const config = setup({ github: { enabled: true, lookbackDays: 7 } });
  const { run, calls } = fakeRun(githubHandlers());
  await collect(config, { runCommand: run, now: () => new Date("2026-11-22T00:00:00Z") });
  assert.equal(daily(config, "2026-11-20").outcomes?.github?.mergedPrs, 3);

  const narrowed = { ...config, github: { ...config.github, excludeRepos: ["made-up/excluded"] } };
  calls.length = 0;
  const result = await collect(narrowed, { runCommand: run, now: () => new Date("2026-11-23T00:00:00Z") });
  assert.ok(calls.some((a) => a.includes("q=is:pr is:merged author:@me merged:>=2026-11-16")));
  assert.deepEqual(result.days, ["2026-11-20", "2026-11-21"]);
  assert.equal(daily(config, "2026-11-20").outcomes?.github?.mergedPrs, 2);
});

test("turning an outcome source off or on rewrites the days that have outcomes", async () => {
  const config = setup({ orca: { enabled: true } });
  const { run } = fakeRun([
    [
      "worktree list",
      () => ({ ok: true, result: { worktrees: [worktree("a", "in-review", "2026-11-20T08:00:00Z")] } }),
    ],
    ["automations runs", () => ({ ok: true, result: { runs: [] } })],
  ]);
  await collect(config, { runCommand: run, now: () => new Date("2026-11-20T09:00:00Z") });
  assert.ok(daily(config, "2026-11-20").outcomes?.orca);

  const off = { ...config, orca: { ...config.orca, enabled: false } };
  const result = await collect(off, { runCommand: run, now: () => new Date("2026-11-21T09:00:00Z") });
  assert.deepEqual(result.days, ["2026-11-20"]);
  assert.equal(daily(config, "2026-11-20").outcomes, undefined);

  await collect(config, { runCommand: run, now: () => new Date("2026-11-22T09:00:00Z") });
  assert.equal(daily(config, "2026-11-20").outcomes?.orca?.items?.total, 1);
});
