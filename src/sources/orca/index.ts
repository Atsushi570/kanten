import type { OutcomeEvent } from "../../events.ts";
import type { RunCommand } from "../command.ts";

/** What the last run saw, to tell what changed since. */
export interface OrcaState {
  /** Workspace id to status. */
  items: Record<string, string>;
  /** Automation run id to status. */
  runs: Record<string, string>;
}

export interface OrcaOptions {
  run: RunCommand;
  command: string;
  completedStatuses: string[];
  isExcluded: (path: string) => boolean;
  /** Null on the first run. */
  previous: OrcaState | null;
  now: Date;
}

export interface OrcaResult {
  events: OutcomeEvent[];
  state: OrcaState;
  errors: string[];
}

/**
 * Read Orca's workspaces and automation runs through the `orca` CLI. Nothing leaves the machine.
 *
 * Orca gives only the present status of a workspace, so kanten keeps a snapshot each run and counts
 * a completion when a workspace is in a completed status that it was not in at the last run. The
 * completion is dated by the workspace's last activity. Main worktrees, archived workspaces and
 * excluded paths are left out. An automation run is recorded again whenever its status changes.
 */
export async function collectOrca(opts: OrcaOptions): Promise<OrcaResult> {
  const events: OutcomeEvent[] = [];
  const errors: string[] = [];
  const state: OrcaState = { items: { ...opts.previous?.items }, runs: { ...opts.previous?.runs } };
  const done = new Set(opts.completedStatuses);
  const now = opts.now.toISOString();

  try {
    const result = await orcaJson(opts, ["worktree", "list", "--json"]);
    if (result.truncated === true) throw new Error("orca worktree list left some workspaces out");
    const byStatus: Record<string, number> = {};
    const items: Record<string, string> = {};
    for (const w of (result.worktrees ?? []) as Record<string, unknown>[]) {
      if (typeof w.id !== "string" || w.isMainWorktree === true || w.isArchived === true) continue;
      if (typeof w.path === "string" && opts.isExcluded(w.path)) continue;
      const status = typeof w.workspaceStatus === "string" && w.workspaceStatus !== "" ? w.workspaceStatus : "none";
      items[w.id] = status;
      byStatus[status] = (byStatus[status] ?? 0) + 1;
      const before = opts.previous?.items[w.id];
      if (done.has(status) && (before === undefined || !done.has(before))) {
        const ts = typeof w.lastActivityAt === "number" ? new Date(w.lastActivityAt).toISOString() : now;
        events.push({ id: `orca:item-completed:${w.id}:${ts}`, ts, type: "item-completed", source: "orca" });
      }
    }
    events.push({
      id: `orca:items:${now}`,
      ts: now,
      type: "items-snapshot",
      source: "orca",
      total: Object.keys(items).length,
      byStatus: Object.fromEntries(Object.entries(byStatus).sort(([a], [b]) => a.localeCompare(b))),
    });
    state.items = items;
  } catch (err) {
    errors.push((err as Error).message);
  }

  try {
    const result = await orcaJson(opts, ["automations", "runs", "--json"]);
    for (const r of (result.runs ?? []) as Record<string, unknown>[]) {
      if (typeof r.id !== "string" || typeof r.status !== "string" || typeof r.createdAt !== "number") continue;
      const path = (r.runContext as Record<string, unknown> | null | undefined)?.path;
      if (typeof path === "string" && opts.isExcluded(path)) continue;
      if (state.runs[r.id] === r.status) continue;
      state.runs[r.id] = r.status;
      events.push({
        id: `orca:run:${r.id}:${r.status}`,
        ts: new Date(r.createdAt).toISOString(),
        type: "automation-run",
        source: "orca",
        runId: r.id,
        status: r.status,
      });
    }
  } catch (err) {
    errors.push((err as Error).message);
  }

  return { events, state, errors };
}

async function orcaJson(opts: OrcaOptions, args: string[]): Promise<Record<string, unknown>> {
  const res = JSON.parse(await opts.run(opts.command, args));
  if (res?.ok !== true) {
    throw new Error(`orca ${args.slice(0, 2).join(" ")} failed: ${res?.error?.message ?? "no result"}`);
  }
  return (res.result ?? {}) as Record<string, unknown>;
}
