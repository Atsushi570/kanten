import type { MergeEvent } from "../../events.ts";
import type { RunCommand } from "../command.ts";

export interface GithubOptions {
  run: RunCommand;
  command: string;
  repos: string[];
  excludeRepos: string[];
  /** UTC date (YYYY-MM-DD). Pull requests merged on or after it are read. */
  from: string;
}

export interface GithubResult {
  events: MergeEvent[];
  errors: string[];
}

const SEARCH = `query($q: String!, $cursor: String) {
  search(query: $q, type: ISSUE, first: 100, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        id
        repository { nameWithOwner }
        mergedAt
        headRefOid
        mergedBy { __typename }
        timelineItems(itemTypes: [AUTO_MERGE_ENABLED_EVENT, ADDED_TO_MERGE_QUEUE_EVENT], first: 1) { filteredCount }
      }
    }
  }
}`;

/** GitHub's search returns at most this many results for one query. */
const SEARCH_LIMIT = 1000;

interface PullRequest {
  id: string;
  repo: string;
  mergedAt: string;
  headSha: string;
  manual: boolean;
}

/**
 * Pull requests the user wrote or was assigned to, merged since `from`, through `gh`.
 * Only search conditions leave the machine: the user (`@me`), the repositories and the date.
 * A merge is manual when a person merged it without auto-merge or a merge queue. The time from
 * checks to merge uses GitHub Actions runs, because fine-grained tokens often cannot read the
 * Checks API.
 */
export async function collectGithub(opts: GithubOptions): Promise<GithubResult> {
  const prs = new Map<string, PullRequest>();
  // Several repo: qualifiers in one search are ORed: each repository's matches are added up.
  for (const role of ["author", "assignee"]) {
    const q = [`is:pr`, `is:merged`, `${role}:@me`, `merged:>=${opts.from}`, ...opts.repos.map((r) => `repo:${r}`)];
    for (const pr of await search(opts, q.join(" "))) prs.set(pr.id, pr);
  }

  const events: MergeEvent[] = [];
  const errors: string[] = [];
  const excluded = new Set(opts.excludeRepos.map((r) => r.toLowerCase()));
  for (const pr of [...prs.values()].sort((a, b) => a.mergedAt.localeCompare(b.mergedAt))) {
    if (excluded.has(pr.repo.toLowerCase())) continue;
    let checkToMergeMs: number | null = null;
    try {
      const passedAt = await checksPassedAt(opts, pr);
      if (passedAt !== null) checkToMergeMs = Math.max(0, Date.parse(pr.mergedAt) - Date.parse(passedAt));
    } catch (err) {
      errors.push(`${pr.repo}: ${(err as Error).message}`);
    }
    events.push({
      id: `github:pr:${pr.id}`,
      ts: new Date(pr.mergedAt).toISOString(),
      type: "merge",
      source: "github",
      repo: pr.repo,
      manual: pr.manual,
      checkToMergeMs,
    });
  }
  return { events, errors };
}

async function search(opts: GithubOptions, q: string): Promise<PullRequest[]> {
  const out: PullRequest[] = [];
  let cursor: string | null = null;
  do {
    const args = ["api", "graphql", "-f", `query=${SEARCH}`, "-f", `q=${q}`];
    if (cursor !== null) args.push("-f", `cursor=${cursor}`);
    const res = JSON.parse(await opts.run(opts.command, args));
    if (Array.isArray(res.errors) && res.errors.length > 0) {
      throw new Error(`GitHub search failed: ${res.errors.map((e: { message?: string }) => e.message).join("; ")}`);
    }
    const s = res.data?.search;
    if (!s) throw new Error("GitHub search returned no data");
    if (s.issueCount > SEARCH_LIMIT) {
      throw new Error(`more than ${SEARCH_LIMIT} pull requests match "${q}"; set since or github.lookbackDays shorter`);
    }
    for (const n of s.nodes ?? []) {
      if (typeof n?.id !== "string" || typeof n.mergedAt !== "string") continue;
      out.push({
        id: n.id,
        repo: String(n.repository?.nameWithOwner ?? ""),
        mergedAt: n.mergedAt,
        headSha: String(n.headRefOid ?? ""),
        manual: n.mergedBy?.__typename === "User" && (n.timelineItems?.filteredCount ?? 0) === 0,
      });
    }
    cursor = s.pageInfo?.hasNextPage ? s.pageInfo.endCursor : null;
  } while (cursor !== null);
  return out;
}

interface WorkflowRun {
  workflow_id: number;
  event: string;
  status: string;
  conclusion: string | null;
  updated_at: string;
}

const PAGE_SIZE = 100;

/** Every Actions run of the head commit, page by page. */
async function workflowRuns(opts: GithubOptions, pr: PullRequest): Promise<WorkflowRun[]> {
  const runs: WorkflowRun[] = [];
  for (let page = 1; ; page++) {
    const path = `repos/${pr.repo}/actions/runs?head_sha=${pr.headSha}&per_page=${PAGE_SIZE}&page=${page}`;
    const res = JSON.parse(await opts.run(opts.command, ["api", path]));
    const got = (res.workflow_runs ?? []) as WorkflowRun[];
    runs.push(...got);
    const total = typeof res.total_count === "number" ? res.total_count : Number.POSITIVE_INFINITY;
    if (got.length < PAGE_SIZE || runs.length >= total) return runs;
  }
}

const PASSING = new Set(["success", "skipped", "neutral"]);

/**
 * When the head commit's checks had all passed: the end of the last Actions run that finished
 * before the merge, taking the latest run of each workflow and event. Null when there were no runs
 * or the latest of one had not passed.
 */
async function checksPassedAt(opts: GithubOptions, pr: PullRequest): Promise<string | null> {
  if (pr.headSha === "") return null;
  const mergedAt = Date.parse(pr.mergedAt);
  const latest = new Map<string, WorkflowRun>();
  for (const run of await workflowRuns(opts, pr)) {
    if (run.status !== "completed" || Date.parse(run.updated_at) > mergedAt) continue;
    const key = `${run.workflow_id}:${run.event}`;
    const kept = latest.get(key);
    if (!kept || kept.updated_at < run.updated_at) latest.set(key, run);
  }
  const runs = [...latest.values()];
  if (runs.length === 0 || !runs.every((r) => PASSING.has(r.conclusion ?? ""))) return null;
  if (!runs.some((r) => r.conclusion === "success")) return null;
  return (
    runs
      .map((r) => r.updated_at)
      .sort()
      .at(-1) ?? null
  );
}
