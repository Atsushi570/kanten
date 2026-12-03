import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type ClassifyConfig, parseClassifyConfig } from "./classify/keywords.ts";

/** A rule that marks a prompt as written by a tool rather than a person. A string matches a prefix. */
export type PromptRule = string | { regex: string };

export interface Config {
  timezone: string;
  dataDir: string;
  /** Local date (YYYY-MM-DD). Events before it are not read. */
  since: string | null;
  /** Glob patterns on the working directory. A match also excludes everything below it. */
  excludeProjects: string[];
  /** Glob patterns, written like `excludeProjects`. Sessions started in a matching directory are a bot's. */
  botProjects: string[];
  /** Gaps longer than this are counted as "away" and left out of the wait statistics. */
  awayThresholdMinutes: number;
  /** `enabled: false` turns the cost estimate off: no price table is fetched and no cost is written or shown. */
  pricing: { enabled: boolean; fetch: boolean };
  claudeCode: {
    projectsDirs: string[];
    injectedPrompts: PromptRule[];
    useDefaultInjectedPrompts: boolean;
    ignoredPrefixes: string[];
    countSdkPrompts: boolean;
  };
  /** Additions to the bundled keywords of the classifier, or replacements of them. */
  classify: ClassifyConfig;
  /** Changes tried to cut interventions. The screen draws a line on each date. */
  initiatives: Initiative[];
  /** Where `kanten serve` listens, and how the screen reads the data. */
  web: WebConfig;
  /** Optional sources. Each one runs only when enabled. */
  codex: {
    enabled: boolean;
    sessionsDirs: string[];
    injectedPrompts: PromptRule[];
    useDefaultInjectedPrompts: boolean;
  };
  github: {
    enabled: boolean;
    command: string;
    /** owner/name. Empty means every repository. */
    repos: string[];
    excludeRepos: string[];
    /** How far back the first run looks when `since` is not set. */
    lookbackDays: number;
  };
  orca: {
    enabled: boolean;
    command: string;
    /** Workspace statuses that mean the work is done. */
    completedStatuses: string[];
  };
}

export interface WebConfig {
  /** Loopback by default; publishing to a LAN is left to a reverse proxy. */
  host: string;
  port: number;
  /** Local hours counted as late night: from `from` o'clock up to, not including, `to` o'clock. May wrap past midnight. */
  lateNightHours: { from: number; to: number };
  /** Days with fewer interventions than this are drawn faded in the ratio charts. */
  lowDayInterventions: number;
}

export interface Initiative {
  /** Local date (YYYY-MM-DD) the change started. */
  date: string;
  name: string;
}

export const DEFAULT_WEB_HOST = "127.0.0.1";
export const DEFAULT_WEB_PORT = 8787;
export const DEFAULT_LATE_NIGHT_HOURS = { from: 22, to: 3 };
export const DEFAULT_LOW_DAY_INTERVENTIONS = 5;

/** Where Orca runs its bots. */
export const DEFAULT_BOT_PROJECTS = ["**/.orca/bots/**"];

export class ConfigError extends Error {}

/**
 * Orca writes these into agent sessions as if typed, the last one for a parent agent that sends a note to its
 * child with `orca terminal send`. They are shipped as defaults.
 */
export const DEFAULT_INJECTED_PROMPTS: PromptRule[] = [
  { regex: "^You have \\d+ (?:new )?orchestration messages?" },
  "Please carry out this task from my Orca coordinator",
  "[Orca:",
  { regex: "^(?:<pasted_content\\b[^>]*>\\s*)?親(?:から|より)[:：]" },
];

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "kanten", "config.json");
}

function defaultDataDir(env: NodeJS.ProcessEnv): string {
  const base = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(base, "kanten");
}

/**
 * Same places ccusage reads: CLAUDE_CONFIG_DIR (comma separated), else both default homes.
 * Of the default homes, only those that exist are kept, so that a missing one does not warn every run.
 */
function defaultProjectsDirs(env: NodeJS.ProcessEnv): string[] {
  if (env.CLAUDE_CONFIG_DIR) {
    return env.CLAUDE_CONFIG_DIR.split(",")
      .map((d) => d.trim())
      .filter((d) => d !== "")
      .map((d) => join(expandHome(d), "projects"));
  }
  const dirs = [join(homedir(), ".config", "claude", "projects"), join(homedir(), ".claude", "projects")];
  const existing = dirs.filter((d) => existsSync(d));
  return existing.length > 0 ? existing : dirs;
}

export /** `$CODEX_HOME/sessions`, and `archived_sessions` beside it when that exists. */
function defaultCodexDirs(env: NodeJS.ProcessEnv): string[] {
  const home = env.CODEX_HOME ? expandHome(env.CODEX_HOME) : join(homedir(), ".codex");
  const archived = join(home, "archived_sessions");
  return [join(home, "sessions"), ...(existsSync(archived) ? [archived] : [])];
}

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * Read the config file. A missing file is fine only when the caller did not name it.
 * Unknown keys are errors so that typos do not silently fall back to defaults.
 */
export function loadConfig(path: string | undefined, env: NodeJS.ProcessEnv = process.env): Config {
  const explicit = path !== undefined;
  const file = path ?? defaultConfigPath(env);
  let raw: unknown = {};
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !explicit) {
      raw = {};
    } else if (err instanceof SyntaxError) {
      throw new ConfigError(`${file}: invalid JSON: ${err.message}`);
    } else {
      throw new ConfigError(`${file}: ${(err as Error).message}`);
    }
  }
  return parseConfig(raw, env, file);
}

export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env, where = "config"): Config {
  const top = asObject(raw, where);
  checkKeys(top, where, [
    "timezone",
    "dataDir",
    "since",
    "excludeProjects",
    "botProjects",
    "awayThresholdMinutes",
    "pricing",
    "claudeCode",
    "classify",
    "initiatives",
    "web",
    "codex",
    "github",
    "orca",
  ]);
  const pricing = asObject(top.pricing ?? {}, `${where}: pricing`);
  checkKeys(pricing, `${where}: pricing`, ["enabled", "fetch"]);
  const cc = asObject(top.claudeCode ?? {}, `${where}: claudeCode`);
  checkKeys(cc, `${where}: claudeCode`, [
    "projectsDirs",
    "injectedPrompts",
    "useDefaultInjectedPrompts",
    "ignoredPrefixes",
    "countSdkPrompts",
  ]);

  const codex = asObject(top.codex ?? {}, `${where}: codex`);
  checkKeys(codex, `${where}: codex`, ["enabled", "sessionsDirs", "injectedPrompts", "useDefaultInjectedPrompts"]);
  const github = asObject(top.github ?? {}, `${where}: github`);
  checkKeys(github, `${where}: github`, ["enabled", "command", "repos", "excludeRepos", "lookbackDays"]);
  const orca = asObject(top.orca ?? {}, `${where}: orca`);
  checkKeys(orca, `${where}: orca`, ["enabled", "command", "completedStatuses"]);

  const lookbackDays = github.lookbackDays ?? 30;
  if (typeof lookbackDays !== "number" || !Number.isInteger(lookbackDays) || lookbackDays < 1) {
    throw new ConfigError(`${where}: github.lookbackDays: must be a positive whole number`);
  }
  const repoList = (key: "repos" | "excludeRepos") =>
    optStrings(github[key], `${where}: github.${key}`).map((r, i) => {
      if (!/^[\w.-]+\/[\w.-]+$/.test(r)) {
        throw new ConfigError(`${where}: github.${key}[${i}]: expected owner/name, got ${JSON.stringify(r)}`);
      }
      return r;
    });

  const timezone = optString(top.timezone, `${where}: timezone`) ?? systemTimezone();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new ConfigError(`${where}: timezone: unknown time zone: ${timezone}`);
  }

  const since = optString(top.since, `${where}: since`) ?? null;
  if (since !== null) checkDate(since, `${where}: since`);

  const away = top.awayThresholdMinutes ?? 480;
  if (typeof away !== "number" || !(away > 0)) {
    throw new ConfigError(`${where}: awayThresholdMinutes: must be a positive number`);
  }

  const web = asObject(top.web ?? {}, `${where}: web`);
  checkKeys(web, `${where}: web`, ["host", "port", "lateNightHours", "lowDayInterventions"]);
  const host = optString(web.host, `${where}: web.host`) ?? DEFAULT_WEB_HOST;
  if (host === "") throw new ConfigError(`${where}: web.host: must not be empty`);
  const port = web.port ?? DEFAULT_WEB_PORT;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`${where}: web.port: must be an integer from 0 to 65535`);
  }
  const lateNight = asObject(web.lateNightHours ?? DEFAULT_LATE_NIGHT_HOURS, `${where}: web.lateNightHours`);
  checkKeys(lateNight, `${where}: web.lateNightHours`, ["from", "to"]);
  const hour = (v: unknown, key: string) => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 23) {
      throw new ConfigError(`${where}: web.lateNightHours.${key}: must be an integer from 0 to 23`);
    }
    return v;
  };
  const lateNightHours = { from: hour(lateNight.from, "from"), to: hour(lateNight.to, "to") };
  if (lateNightHours.from === lateNightHours.to) {
    throw new ConfigError(`${where}: web.lateNightHours: from and to must differ`);
  }
  const lowDayInterventions = web.lowDayInterventions ?? DEFAULT_LOW_DAY_INTERVENTIONS;
  if (typeof lowDayInterventions !== "number" || !Number.isInteger(lowDayInterventions) || lowDayInterventions < 0) {
    throw new ConfigError(`${where}: web.lowDayInterventions: must be a whole number`);
  }

  const initiatives = optArray(top.initiatives, `${where}: initiatives`).map((r, i) =>
    parseInitiative(r, `${where}: initiatives[${i}]`),
  );

  const injectedPrompts = optArray(cc.injectedPrompts, `${where}: claudeCode.injectedPrompts`).map((r, i) =>
    parseRule(r, `${where}: claudeCode.injectedPrompts[${i}]`),
  );

  return {
    timezone,
    dataDir: expandHome(optString(top.dataDir, `${where}: dataDir`) ?? defaultDataDir(env)),
    since,
    excludeProjects: optStrings(top.excludeProjects, `${where}: excludeProjects`),
    botProjects: optStrings(top.botProjects, `${where}: botProjects`, DEFAULT_BOT_PROJECTS),
    awayThresholdMinutes: away,
    pricing: {
      enabled: optBool(pricing.enabled, `${where}: pricing.enabled`) ?? true,
      fetch: optBool(pricing.fetch, `${where}: pricing.fetch`) ?? true,
    },
    claudeCode: {
      projectsDirs:
        cc.projectsDirs === undefined
          ? defaultProjectsDirs(env)
          : optStrings(cc.projectsDirs, `${where}: claudeCode.projectsDirs`).map(expandHome),
      injectedPrompts,
      useDefaultInjectedPrompts:
        optBool(cc.useDefaultInjectedPrompts, `${where}: claudeCode.useDefaultInjectedPrompts`) ?? true,
      ignoredPrefixes: optStrings(cc.ignoredPrefixes, `${where}: claudeCode.ignoredPrefixes`),
      countSdkPrompts: optBool(cc.countSdkPrompts, `${where}: claudeCode.countSdkPrompts`) ?? false,
    },
    classify: parseClassifyConfig(top.classify ?? {}, `${where}: classify`),
    initiatives: initiatives.sort((a, b) => a.date.localeCompare(b.date)),
    web: { host, port, lateNightHours, lowDayInterventions },
    codex: {
      enabled: optBool(codex.enabled, `${where}: codex.enabled`) ?? false,
      sessionsDirs:
        codex.sessionsDirs === undefined
          ? defaultCodexDirs(env)
          : optStrings(codex.sessionsDirs, `${where}: codex.sessionsDirs`).map(expandHome),
      injectedPrompts: optArray(codex.injectedPrompts, `${where}: codex.injectedPrompts`).map((r, i) =>
        parseRule(r, `${where}: codex.injectedPrompts[${i}]`),
      ),
      useDefaultInjectedPrompts:
        optBool(codex.useDefaultInjectedPrompts, `${where}: codex.useDefaultInjectedPrompts`) ?? true,
    },
    github: {
      enabled: optBool(github.enabled, `${where}: github.enabled`) ?? false,
      command: optString(github.command, `${where}: github.command`) ?? "gh",
      repos: repoList("repos"),
      excludeRepos: repoList("excludeRepos"),
      lookbackDays,
    },
    orca: {
      enabled: optBool(orca.enabled, `${where}: orca.enabled`) ?? false,
      command: expandHome(optString(orca.command, `${where}: orca.command`) ?? "orca"),
      completedStatuses: optStrings(orca.completedStatuses, `${where}: orca.completedStatuses`, ["completed"]),
    },
  };
}

function parseInitiative(r: unknown, where: string): Initiative {
  const o = asObject(r, where);
  checkKeys(o, where, ["date", "name"]);
  if (typeof o.date !== "string") throw new ConfigError(`${where}: date must be a string`);
  checkDate(o.date, `${where}: date`);
  if (typeof o.name !== "string" || o.name.trim() === "")
    throw new ConfigError(`${where}: name must be a non-empty string`);
  return { date: o.date, name: o.name.trim() };
}

export function checkDate(s: string, where: string): void {
  // Date.parse rolls 2026-02-30 over to March, so the date must read the same after the round trip.
  const parsed = Date.parse(`${s}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== s) {
    throw new ConfigError(`${where}: expected YYYY-MM-DD, got ${JSON.stringify(s)}`);
  }
}

function parseRule(r: unknown, where: string): PromptRule {
  if (typeof r === "string") {
    if (r === "") throw new ConfigError(`${where}: empty prefix`);
    return r;
  }
  const o = asObject(r, where);
  checkKeys(o, where, ["regex"]);
  if (typeof o.regex !== "string") throw new ConfigError(`${where}: regex must be a string`);
  try {
    new RegExp(o.regex);
  } catch (err) {
    throw new ConfigError(`${where}: invalid regex: ${(err as Error).message}`);
  }
  return { regex: o.regex };
}

export function asObject(v: unknown, where: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new ConfigError(`${where}: expected an object`);
  return v as Record<string, unknown>;
}

export function checkKeys(o: Record<string, unknown>, where: string, allowed: string[]): void {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) throw new ConfigError(`${where}: unknown key ${JSON.stringify(k)}`);
  }
}

function optString(v: unknown, where: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new ConfigError(`${where}: expected a string`);
  return v;
}

export function optBool(v: unknown, where: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new ConfigError(`${where}: expected true or false`);
  return v;
}

function optArray(v: unknown, where: string): unknown[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new ConfigError(`${where}: expected an array`);
  return v;
}

export function optStrings(v: unknown, where: string, fallback: string[] = []): string[] {
  if (v === undefined) return fallback;
  return optArray(v, where).map((s, i) => {
    if (typeof s !== "string") throw new ConfigError(`${where}[${i}]: expected a string`);
    return s;
  });
}

/**
 * A matcher for `excludeProjects` and `botProjects`. `*` matches within one path segment and `**` across segments.
 * A pattern that matches a directory also matches everything below it.
 */
export function excludeMatcher(patterns: string[]): (project: string) => boolean {
  const res = patterns.map((p) => new RegExp(`^${globToRegex(expandHome(p).replace(/\/+$/, ""))}(?:/.*)?$`));
  return (project) => res.some((re) => re.test(project));
}

function globToRegex(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i++;
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return out;
}
