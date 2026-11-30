import type { MessageKind } from "../events.ts";

/**
 * The hook for sorting interventions into categories (new request or decision, operation, plain OK,
 * pushback, status check). #4 adds the keyword classifier and the LLM one.
 *
 * It runs while the log is read, because that is the only time the text is in memory. The text is
 * never written anywhere; only the returned category is kept. Changing the classifier needs
 * `kanten collect --rebuild` to apply to days already read.
 */
export interface ClassifyInput {
  text: string;
  /** "command" for a slash command, "shell" for a `!` shell command, "message" otherwise. */
  kind: MessageKind;
  source: "claude-code";
}

export interface Classifier {
  classify(input: ClassifyInput): string | Promise<string>;
}

export const UNCLASSIFIED = "unclassified";

export const unclassified: Classifier = { classify: () => UNCLASSIFIED };
