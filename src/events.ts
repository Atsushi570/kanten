/**
 * Normalized events. They never carry message text: only counts, categories, times and token numbers.
 * Every event has an id that stays the same however often the log is read, so duplicates can be dropped.
 */

export type MessageKind = "message" | "command" | "shell";

interface Base {
  id: string;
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

export type KantenEvent = InterventionEvent | InjectedEvent | InterruptEvent | ResponseEvent | TurnEvent;
