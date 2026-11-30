import type { MessageKind } from "../events.ts";

/**
 * The hook for sorting interventions into categories and sessions into kinds of work.
 * The keyword classifier in keywords.ts is the default; an LLM-backed one can be passed to `collect()`.
 *
 * It runs while the log is read, because that is the only time the text is in memory. The text is
 * never written anywhere; only the returned names are kept.
 */
export interface ClassifyInput {
  text: string;
  /** "command" for a slash command, "shell" for a `!` shell command, "message" otherwise. */
  kind: MessageKind;
  /** Working directory of the session. */
  project: string;
  source: "claude-code";
}

export interface Classifier {
  /** The category of one message a person wrote. */
  classify(input: ClassifyInput): string | Promise<string>;
  /**
   * The kind of work of a session, from its first prompt (typed by a person or written by a tool).
   * Called once per session; every intervention of the session gets the result.
   */
  workType(input: ClassifyInput): string | Promise<string>;
}

/** Categories of interventions, in the order the keyword classifier tries them. `request` is the fallback. */
export const CATEGORIES = ["ack", "pushback", "status", "operation", "request"] as const;
export type Category = (typeof CATEGORIES)[number];

/** Kinds of work, in the order the keyword classifier tries them. `other` is the fallback. */
export const WORK_TYPES = ["incident", "research", "docs", "dev", "discussion", "question", "other"] as const;
export type WorkType = (typeof WORK_TYPES)[number];

export const UNCLASSIFIED = "unclassified";

export const unclassified: Classifier = { classify: () => UNCLASSIFIED, workType: () => UNCLASSIFIED };
