import { UNCLASSIFIED } from "../../classify/index.ts";
import type { PromptRule } from "../../config.ts";
import type { KantenEvent, ResponseEvent, Usage } from "../../events.ts";
import { codexLimits, type LimitWindows, sameWindows } from "../../limits.ts";
import { compileRule } from "../claude-code/parse.ts";

export interface CodexParseOptions {
  injectedPrompts: PromptRule[];
}

/** What has to survive between reads of one rollout file. */
export interface CodexParseState {
  threadId: string | null;
  cwd: string;
  model: string | null;
  /** A review or other subagent thread: its turns come from the parent agent, not from a person. */
  subagent: boolean;
  /** Started by `codex exec`: turns without an attribution come from a script. */
  exec: boolean;
  /** Time the last turn finished that no prompt has followed yet. */
  lastEnd: string | null;
  /** A turn a person started, waiting for its user message to tell whether a tool wrote it. */
  pending: { turnId: string; ts: string; waitMs: number | null } | null;
  /** The file has per-response records, so the running token counts are not needed. */
  hasRecords: boolean;
  /**
   * Responses made from running token counts in the current turn. They are kept until the turn
   * ends, because a per-response record later in the same turn makes them duplicates.
   */
  running: ResponseEvent[];
  /** Thread total of the last token count used, to skip repeats. */
  lastTotal: number | null;
  /** The last usage limits written, to skip repeats. Missing in states saved before limits were read. */
  lastLimits?: LimitWindows | null;
}

export const INITIAL_CODEX_STATE: CodexParseState = {
  threadId: null,
  cwd: "",
  model: null,
  subagent: false,
  exec: false,
  lastEnd: null,
  pending: null,
  hasRecords: false,
  running: [],
  lastTotal: null,
  lastLimits: null,
};

type Row = Record<string, unknown>;
type SessionBase = { ts: string; sessionId: string; project: string; source: "codex" };

/**
 * Turns rows of a Codex rollout file into the same events as Claude Code's. See docs/research.md,
 * "Codex のセッションログ". Ids start with `codex:` and are built from the thread, turn and response
 * ids, so a file moved to `archived_sessions` gives the same events again.
 *
 * A turn a person started (`turn_trigger: "user"`) is an intervention; a turn `codex exec` or
 * another tool started is an injected prompt. The user message is checked against the
 * injected-prompt rules and dropped. Codex messages are not classified yet; their category and kind of work are `unclassified`.
 */
export class CodexParser {
  readonly #rules: ((text: string) => boolean)[];
  readonly state: CodexParseState;

  constructor(opts: CodexParseOptions, state: CodexParseState = INITIAL_CODEX_STATE) {
    this.#rules = opts.injectedPrompts.map(compileRule);
    this.state = { ...state };
  }

  parse(row: Row): KantenEvent[] | null {
    const ts = str(row.timestamp);
    if (ts === null || Number.isNaN(Date.parse(ts))) return null;
    const p = obj(row.payload) ?? {};
    switch (row.type) {
      case "session_meta": {
        this.state.threadId = str(p.id) ?? str(p.session_id) ?? this.state.threadId;
        this.state.cwd = str(p.cwd) ?? this.state.cwd;
        this.state.subagent = obj(p.source)?.subagent !== undefined;
        this.state.exec = p.source === "exec";
        return null;
      }
      case "turn_context":
        this.state.model = str(p.model) ?? this.state.model;
        this.state.cwd = str(p.cwd) ?? this.state.cwd;
        return null;
      case "token_usage_record":
        return this.#record(p, ts);
      case "event_msg":
        return this.#event(p, ts);
      default:
        return null;
    }
  }

  #base(ts: string): SessionBase | null {
    if (this.state.threadId === null) return null;
    return { ts, sessionId: this.state.threadId, project: this.state.cwd, source: "codex" as const };
  }

  #event(p: Row, ts: string): KantenEvent[] | null {
    const base = this.#base(ts);
    if (base === null) return null;
    const turnId = str(p.turn_id) ?? ts;
    const id = (what: string) => `codex:${base.sessionId}:${what}:${turnId}`;
    switch (p.type) {
      case "task_started": {
        const out = this.#flush();
        if (this.state.subagent) return out;
        const trigger = str(obj(p.turn_attribution)?.turn_trigger);
        if (trigger === "user" || (trigger === null && !this.state.exec)) {
          const waitMs =
            this.state.lastEnd === null ? null : Math.max(0, Date.parse(ts) - Date.parse(this.state.lastEnd));
          this.state.pending = { turnId, ts, waitMs };
        } else {
          out.push({ ...base, id: id("turn"), type: "injected" });
        }
        this.state.lastEnd = null;
        return out;
      }
      case "item_completed": {
        const item = obj(p.item);
        const pending = this.state.pending;
        if (item?.type !== "UserMessage" || pending === null) return null;
        if (str(p.turn_id) !== null && p.turn_id !== pending.turnId) return null;
        const parts = Array.isArray(item.content) ? item.content.map(obj) : [];
        const text = parts
          .filter((c) => c?.type === "text")
          .map((c) => str(c?.text) ?? "")
          .join("\n")
          .trimStart();
        this.state.pending = null;
        if (this.#rules.some((test) => test(text))) {
          return [{ ...base, ts: pending.ts, id: `codex:${base.sessionId}:turn:${pending.turnId}`, type: "injected" }];
        }
        return [this.#intervention(pending)];
      }
      case "task_complete": {
        const out = this.#flush();
        if (typeof p.duration_ms === "number")
          out.push({ ...base, id: id("done"), type: "turn", durationMs: p.duration_ms });
        if (!this.state.subagent) this.state.lastEnd = ts;
        return out;
      }
      case "turn_aborted": {
        const out = this.#flush();
        if (p.reason === "interrupted" && !this.state.subagent)
          out.push({ ...base, id: id("abort"), type: "interrupt" });
        this.state.lastEnd = null;
        return out;
      }
      case "token_count": {
        const out = this.#limits(p.rate_limits, base);
        // Older files have only these running counts. Files with per-response records repeat them here.
        if (this.state.hasRecords) return out;
        const info = obj(p.info);
        const last = obj(info?.last_token_usage);
        const total = obj(info?.total_token_usage)?.total_tokens;
        if (!last) return out;
        if (typeof total === "number") {
          if (total === this.state.lastTotal) return out;
          this.state.lastTotal = total;
        }
        this.state.running = [
          ...this.state.running,
          this.#response(`codex:${base.sessionId}:running:${ts}`, null, last, ts),
        ];
        return out;
      }
      default:
        return null;
    }
  }

  /** The plan's usage limits, when they differ from the last ones written for this thread. */
  #limits(rateLimits: unknown, base: SessionBase): KantenEvent[] | null {
    const windows = codexLimits(rateLimits);
    if (windows === null) return null;
    const last = this.state.lastLimits ?? null;
    if (last !== null && sameWindows(last, windows)) return null;
    this.state.lastLimits = windows;
    return [{ ...base, id: `codex:${base.sessionId}:limits:${base.ts}`, type: "rate-limits", ...windows }];
  }

  #record(p: Row, ts: string): KantenEvent[] | null {
    this.state.hasRecords = true;
    this.state.running = [];
    const usage = obj(p.usage);
    if (!usage || this.#base(ts) === null) return null;
    const responseId = str(p.response_id);
    const id = responseId === null ? `codex:${this.state.threadId}:record:${ts}` : `codex:response:${responseId}`;
    return [this.#response(id, responseId, usage, ts)];
  }

  /**
   * At the end of a turn (or the start of the next): a turn whose user message never came is still
   * a person's turn, and the running counts of a turn without records are the responses.
   */
  #flush(): KantenEvent[] {
    const out: KantenEvent[] = this.state.pending === null ? [] : [this.#intervention(this.state.pending)];
    out.push(...this.state.running);
    this.state.pending = null;
    this.state.running = [];
    return out;
  }

  #intervention(pending: { turnId: string; ts: string; waitMs: number | null }): KantenEvent {
    return {
      ts: pending.ts,
      sessionId: this.state.threadId ?? "",
      project: this.state.cwd,
      source: "codex",
      id: `codex:${this.state.threadId}:turn:${pending.turnId}`,
      type: "intervention",
      kind: "message",
      category: UNCLASSIFIED,
      workType: UNCLASSIFIED,
      waitMs: pending.waitMs,
    };
  }

  #response(id: string, responseId: string | null, u: Row, ts: string): ResponseEvent {
    return {
      ts,
      sessionId: this.state.threadId ?? "",
      project: this.state.cwd,
      source: "codex",
      id,
      type: "response",
      messageId: responseId ?? id,
      requestId: null,
      model: this.state.model ?? "unknown",
      sidechain: false,
      speed: null,
      usage: codexUsage(u),
    };
  }
}

/**
 * Codex counts cached input inside `input_tokens` and reasoning inside `output_tokens`: in the logs
 * checked, `total_tokens` was always `input_tokens + output_tokens` and the cached count never above
 * the input. Cache writes were always 0 there; they are taken to be inside the input too.
 */
export function codexUsage(u: Row): Usage {
  const input = num(u.input_tokens);
  const cached = num(u.cached_input_tokens);
  const written = num(u.cache_write_input_tokens);
  return {
    input: Math.max(0, input - cached - written),
    output: num(u.output_tokens),
    cacheCreation5m: written,
    cacheCreation1h: 0,
    cacheRead: cached,
  };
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
