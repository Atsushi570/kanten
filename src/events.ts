/**
 * Normalized events. They never carry message text: only counts, categories, times and token numbers.
 * Every event has an id that stays the same however often the log is read, so duplicates can be dropped.
 */

import type { LimitWindows } from "./limits.ts";

export type MessageKind = "message" | "command" | "shell";

/** The log a session event came from. Events written before Codex was added have no source: they are Claude Code's. */
export type SessionSource = "claude-code" | "codex";

interface Base {
  id: string;
  source?: SessionSource;
  /** ISO 8601 in UTC, as written in the log. */
  ts: string;
  sessionId: string;
  /** Working directory of the row. */
  project: string;
}

/** A message a person wrote to the agent. */
export interface InterventionEvent extends Base {
  type: "intervention";
  kind: MessageKind;
  category: string;
  /** The kind of work of the session, from its first prompt. */
  workType: string;
  /** From the agent's last finished reply in the same session to this message. Null if the agent had not replied. */
  waitMs: number | null;
}

/** A prompt that a tool wrote into the session. Counted apart from interventions. */
export interface InjectedEvent extends Base {
  type: "injected";
}

/** A person stopped the agent while it was working. */
export interface InterruptEvent extends Base {
  type: "interrupt";
}

export interface Usage {
  input: number;
  output: number;
  cacheCreation5m: number;
  cacheCreation1h: number;
  cacheRead: number;
}

/** One API response. Claude Code writes one row per content block, so rows are merged on messageId and requestId. */
export interface ResponseEvent extends Base {
  type: "response";
  messageId: string;
  requestId: string | null;
  model: string;
  sidechain: boolean;
  speed: string | null;
  usage: Usage;
}

/** Claude Code's own record of how long the agent worked on one request. */
export interface TurnEvent extends Base {
  type: "turn";
  durationMs: number;
}

/**
 * A reading of the plan's usage limits from a Codex log, written when it differs from the last one of
 * the thread. `collect` keeps these in `limits/`, not with the other events.
 */
export interface RateLimitsEvent extends Base, LimitWindows {
  type: "rate-limits";
}

export type KantenEvent =
  | InterventionEvent
  | InjectedEvent
  | InterruptEvent
  | ResponseEvent
  | TurnEvent
  | RateLimitsEvent;

/**
 * Outcomes from the optional sources (GitHub, Orca). They are not tied to a session or a working
 * directory, and are kept apart from the log events in `outcomes/`, because they cannot all be read
 * again: Orca only tells the present state.
 */
interface OutcomeBase {
  id: string;
  /** ISO 8601 in UTC. */
  ts: string;
}

/** A pull request the user wrote or was assigned to, merged at `ts`. */
export interface MergeEvent extends OutcomeBase {
  type: "merge";
  source: "github";
  repo: string;
  /** Merged by a person, without auto-merge or a merge queue. */
  manual: boolean;
  /** From the time the last check of the head commit passed to the merge. Null when no passing checks were found. */
  checkToMergeMs: number | null;
}

/** The statuses of the Orca workspaces at the time kanten ran. */
export interface ItemsSnapshotEvent extends OutcomeBase {
  type: "items-snapshot";
  source: "orca";
  total: number;
  byStatus: Record<string, number>;
}

/** An Orca workspace moved into a completed status. */
export interface ItemCompletedEvent extends OutcomeBase {
  type: "item-completed";
  source: "orca";
}

/** One run of an Orca automation. A later line for the same run replaces an earlier one. */
export interface AutomationRunEvent extends OutcomeBase {
  type: "automation-run";
  source: "orca";
  runId: string;
  status: string;
}

export type OutcomeEvent = MergeEvent | ItemsSnapshotEvent | ItemCompletedEvent | AutomationRunEvent;
