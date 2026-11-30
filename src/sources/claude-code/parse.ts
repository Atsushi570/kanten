import type { Classifier } from "../../classify/index.ts";
import type { PromptRule } from "../../config.ts";
import type { KantenEvent, MessageKind, ResponseEvent } from "../../events.ts";

export interface ParseOptions {
  injectedPrompts: PromptRule[];
  ignoredPrefixes: string[];
  countSdkPrompts: boolean;
  classifier: Classifier;
}

/** What has to survive between reads of one file so that the next read can continue. */
export interface ParseState {
  /** Time of the agent's last finished reply that no prompt has followed yet. */
  lastEndTurn: string | null;
  /** The kind of work, set from the first prompt of the file's session. */
  workType: string | null;
}

/** Origin-less lines starting with these were added by Claude Code, not typed. */
const BUILTIN_IGNORED_PREFIXES = [
  "<command-message>",
  "<local-command-",
  "<bash-stdout>",
  "Caveat:",
  "This session is being continued",
];

const INTERRUPT_PREFIX = "[Request interrupted by user";

type Row = Record<string, unknown>;

type UserRow =
  | { kind: "skip" }
  | { kind: "interrupt" }
  | { kind: "injected"; text: string }
  | { kind: "human"; text: string; messageKind: MessageKind };

export class RowParser {
  readonly #opts: ParseOptions;
  readonly #rules: ((text: string) => boolean)[];
  readonly #ignored: string[];
  readonly state: ParseState;

  constructor(opts: ParseOptions, state?: ParseState) {
    this.#opts = opts;
    this.#rules = opts.injectedPrompts.map(compileRule);
    this.#ignored = [...BUILTIN_IGNORED_PREFIXES, ...opts.ignoredPrefixes];
    this.state = { lastEndTurn: state?.lastEndTurn ?? null, workType: state?.workType ?? null };
  }

  /** Turn one log row into zero or one event. `fallbackId` is used for rows without a uuid. */
  async parse(row: Row, fallbackId: string): Promise<KantenEvent | null> {
    const ts = str(row.timestamp);
    const sessionId = str(row.sessionId);
    if (ts === null || sessionId === null || Number.isNaN(Date.parse(ts))) return null;
    const base = { id: str(row.uuid) ?? fallbackId, ts, sessionId, project: str(row.cwd) ?? "" };

    switch (row.type) {
      case "assistant":
        return this.#assistant(row, base);
      case "system":
        if (row.subtype === "turn_duration" && typeof row.durationMs === "number") {
          return { ...base, type: "turn", durationMs: row.durationMs };
        }
        return null;
      case "user":
        return this.#user(row, base);
      default:
        return null;
    }
  }

  #assistant(row: Row, base: { id: string; ts: string; sessionId: string; project: string }): ResponseEvent | null {
    const message = obj(row.message);
    if (!message) return null;
    const sidechain = row.isSidechain === true;
    if (message.stop_reason === "end_turn" && !sidechain) this.state.lastEndTurn = base.ts;

    const model = str(message.model);
    const messageId = str(message.id);
    const usage = obj(message.usage);
    if (model === null || model === "<synthetic>" || messageId === null || !usage) return null;
    const requestId = str(row.requestId);
    const creation = obj(usage.cache_creation);
    const creationTotal = num(usage.cache_creation_input_tokens);
    const creation1h = creation ? num(creation.ephemeral_1h_input_tokens) : 0;
    return {
      ...base,
      // Old rows without requestId are merged on message id, session and time, as ccusage does.
      id: requestId === null ? `${messageId}:${base.sessionId}:${base.ts}` : `${messageId}:${requestId}`,
      type: "response",
      messageId,
      requestId,
      model,
      sidechain,
      speed: str(usage.speed),
      usage: {
        input: num(usage.input_tokens),
        output: num(usage.output_tokens),
        // The total is authoritative; the breakdown only says how much of it was written for an hour.
        cacheCreation5m: Math.max(0, creationTotal - creation1h),
        cacheCreation1h: creation1h,
        cacheRead: num(usage.cache_read_input_tokens),
      },
    };
  }

  async #user(row: Row, base: { id: string; ts: string; sessionId: string; project: string }) {
    const kind = this.#classifyUserRow(row);
    switch (kind.kind) {
      case "skip":
        return null;
      case "interrupt":
        // The next message answers the interruption, not a finished reply.
        this.state.lastEndTurn = null;
        return { ...base, type: "interrupt" as const };
      case "injected":
        this.state.lastEndTurn = null;
        // A tool's prompt often carries the request itself, so it can set the kind of work.
        await this.#setWorkType(kind.text, "message", base.project);
        return { ...base, type: "injected" as const };
      case "human": {
        const waitMs =
          this.state.lastEndTurn === null
            ? null
            : Math.max(0, Date.parse(base.ts) - Date.parse(this.state.lastEndTurn));
        this.state.lastEndTurn = null;
        const input = {
          text: kind.text,
          kind: kind.messageKind,
          project: base.project,
          source: "claude-code" as const,
        };
        const category = await this.#opts.classifier.classify(input);
        const workType = await this.#setWorkType(kind.text, kind.messageKind, base.project);
        return { ...base, type: "intervention" as const, kind: kind.messageKind, category, workType, waitMs };
      }
    }
  }

  /** The first prompt of the session decides the kind of work; later ones keep it. */
  async #setWorkType(text: string, kind: MessageKind, project: string): Promise<string> {
    this.state.workType ??= await this.#opts.classifier.workType({ text, kind, project, source: "claude-code" });
    return this.state.workType;
  }

  /** The table in docs/research.md, "user の行の見分け方", applied top to bottom. */
  #classifyUserRow(row: Row): UserRow {
    const message = obj(row.message);
    const content = message?.content;
    const blocks = Array.isArray(content) ? content.map(obj) : [];
    if (blocks.some((b) => b?.type === "tool_result") || row.toolUseResult !== undefined) return { kind: "skip" };
    if (row.isCompactSummary === true || row.isMeta === true) return { kind: "skip" };
    // A subagent's prompt comes from the parent agent, not from a person.
    if (row.isSidechain === true) return { kind: "skip" };

    const text =
      typeof content === "string"
        ? content
        : blocks
            .filter((b) => b?.type === "text")
            .map((b) => str(b?.text) ?? "")
            .join("\n");
    const origin = obj(row.origin);
    const originKind = origin ? str(origin.kind) : null;
    const promptSource = str(row.promptSource);

    if (originKind !== null && originKind !== "human") return { kind: "skip" };
    if (promptSource === "system") return { kind: "skip" };
    if (promptSource === "sdk") return this.#candidate(text, this.#opts.countSdkPrompts);
    if (originKind === "human") return this.#candidate(text, true);
    // Claude Code writes the interruption marker without origin.
    if (text.startsWith(INTERRUPT_PREFIX)) return { kind: "interrupt" };

    // Rows without origin: older versions, or text Claude Code added. Decide by how it starts.
    if (text.startsWith("<bash-input>")) return this.#candidate(text, true, "shell");
    if (text.startsWith("<command-name>")) return this.#candidate(text, true, "command");
    if (this.#ignored.some((p) => text.startsWith(p))) return { kind: "skip" };
    if (text.startsWith("<")) return { kind: "skip" };
    if (text.trim() === "") return { kind: "skip" };
    return this.#candidate(text, true);
  }

  #candidate(text: string, counted: boolean, messageKind?: MessageKind): UserRow {
    const trimmed = text.trimStart();
    if (!counted || this.#rules.some((test) => test(trimmed))) return { kind: "injected", text };
    return { kind: "human", text, messageKind: messageKind ?? kindOf(trimmed) };
  }
}

function kindOf(text: string): MessageKind {
  if (text.startsWith("<bash-input>")) return "shell";
  if (text.startsWith("<command-name>") || text.startsWith("<command-message>")) return "command";
  return "message";
}

export function compileRule(rule: PromptRule): (text: string) => boolean {
  if (typeof rule === "string") return (text) => text.startsWith(rule);
  const re = new RegExp(rule.regex);
  return (text) => re.test(text);
}

function obj(v: unknown): Row | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Row) : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
