import { createHash } from "node:crypto";
import { asObject, ConfigError, checkKeys, excludeMatcher, optBool, optStrings } from "../config.ts";
import {
  type CategoryRules,
  type ClassifiedCategory,
  type ClassifiedWorkType,
  DEFAULT_CATEGORY_RULES,
  DEFAULT_WORK_TYPE_RULES,
  type WorkTypeRules,
} from "./defaults.ts";
import type { Category, Classifier, ClassifyInput, WorkType } from "./index.ts";

/** Bump when the matching itself changes, so that the next run classifies every log again. */
const MATCHING_VERSION = 1;

type Override<T> = Partial<T> & { replaceDefaults: boolean };

/** The `classify` section of the config: additions to the bundled keywords, or replacements of them. */
export interface ClassifyConfig {
  categories: Partial<Record<ClassifiedCategory, Override<CategoryRules>>>;
  workTypes: Partial<Record<ClassifiedWorkType, Override<WorkTypeRules>>>;
}

const CATEGORY_ORDER = Object.keys(DEFAULT_CATEGORY_RULES) as ClassifiedCategory[];
const WORK_TYPE_ORDER = Object.keys(DEFAULT_WORK_TYPE_RULES) as ClassifiedWorkType[];

export function parseClassifyConfig(raw: unknown, where: string): ClassifyConfig {
  const top = asObject(raw, where);
  checkKeys(top, where, ["categories", "workTypes"]);
  const categories = asObject(top.categories ?? {}, `${where}.categories`);
  checkKeys(categories, `${where}.categories`, CATEGORY_ORDER);
  const workTypes = asObject(top.workTypes ?? {}, `${where}.workTypes`);
  checkKeys(workTypes, `${where}.workTypes`, WORK_TYPE_ORDER);
  return {
    categories: Object.fromEntries(
      Object.entries(categories).map(([k, v]) => [k, parseRules(v, `${where}.categories.${k}`, ["only"])]),
    ),
    workTypes: Object.fromEntries(
      Object.entries(workTypes).map(([k, v]) => [k, parseRules(v, `${where}.workTypes.${k}`, ["projects"])]),
    ),
  };
}

function parseRules(raw: unknown, where: string, extra: string[]): Record<string, unknown> {
  const o = asObject(raw, where);
  const lists = [...extra, "contains", "regex"];
  checkKeys(o, where, [...lists, "replaceDefaults"]);
  const out: Record<string, unknown> = {
    replaceDefaults: optBool(o.replaceDefaults, `${where}.replaceDefaults`) ?? false,
  };
  for (const key of lists) {
    if (o[key] !== undefined) out[key] = optStrings(o[key], `${where}.${key}`);
  }
  for (const [i, r] of ((out.regex as string[] | undefined) ?? []).entries()) {
    try {
      new RegExp(r, "u");
    } catch (err) {
      throw new ConfigError(`${where}.regex[${i}]: invalid regex: ${(err as Error).message}`);
    }
  }
  return out;
}

/** Each list is the bundled one plus the configured one, or only the configured one with `replaceDefaults`. */
function merge<T extends object>(defaults: T, override: Override<T> | undefined): T {
  if (!override) return defaults;
  const lists = defaults as Record<string, string[]>;
  const added = override as unknown as Record<string, string[] | undefined>;
  return Object.fromEntries(
    Object.keys(lists).map((k) => [k, [...(override.replaceDefaults ? [] : (lists[k] ?? [])), ...(added[k] ?? [])]]),
  ) as T;
}

/**
 * Sorts messages by keywords. The categories are tried in the order ack, pushback, status, operation;
 * a message that matches none of them is a new request or a decision. `!` shell commands are operations.
 * Matching ignores case and full-width forms (NFKC). See docs/data.md for the details.
 */
export class KeywordClassifier implements Classifier {
  /** Changes when the rules change, bundled ones included, so that the logs are classified again. */
  readonly fingerprint: string;
  readonly #categories: [Category, (text: string) => boolean][];
  readonly #projects: [WorkType, (project: string) => boolean][];
  readonly #workTypes: [WorkType, (text: string) => boolean][];

  constructor(config: ClassifyConfig = { categories: {}, workTypes: {} }) {
    const categories = CATEGORY_ORDER.map((c) => [c, merge(DEFAULT_CATEGORY_RULES[c], config.categories[c])] as const);
    const workTypes = WORK_TYPE_ORDER.map((w) => [w, merge(DEFAULT_WORK_TYPE_RULES[w], config.workTypes[w])] as const);
    this.fingerprint = createHash("sha256")
      .update(JSON.stringify({ v: MATCHING_VERSION, categories, workTypes }))
      .digest("hex")
      .slice(0, 16);
    this.#categories = categories.map(([c, r]) => [c, textMatcher(r.contains, r.regex, r.only)]);
    this.#projects = workTypes.map(([w, r]) => [w, excludeMatcher(r.projects)]);
    this.#workTypes = workTypes.map(([w, r]) => [w, textMatcher(r.contains, r.regex, [])]);
  }

  classify({ text, kind }: ClassifyInput): Category {
    if (kind === "shell") return "operation";
    const t = normalize(kind === "command" ? commandLine(text) : text);
    return this.#categories.find(([, match]) => match(t))?.[0] ?? "request";
  }

  workType({ text, kind, project }: ClassifyInput): WorkType {
    const byProject = this.#projects.find(([, match]) => project !== "" && match(project));
    if (byProject) return byProject[0];
    const t = normalize(kind === "command" ? commandLine(text) : text);
    return this.#workTypes.find(([, match]) => match(t))?.[0] ?? "other";
  }
}

/** `<command-name>/review</command-name><command-args>the parser</command-args>` becomes `/review the parser`. */
export function commandLine(text: string): string {
  const name = /<command-name>\s*([^<]*?)\s*<\/command-name>/.exec(text)?.[1];
  if (name === undefined) return text;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1] ?? "";
  return `${name.startsWith("/") ? name : `/${name}`} ${args}`.trim();
}

/** Full-width forms to ASCII, lower case, curly apostrophes straight, runs of spaces as one. */
export function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();
}

/** For `only`: punctuation, symbols (emoji included) and spaces do not count. */
function bare(text: string): string {
  return text.replace(/[\p{P}\p{S}\s]/gu, "");
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function textMatcher(contains: string[], regex: string[], only: string[]): (normalized: string) => boolean {
  const tests: ((t: string) => boolean)[] = [];
  const words = contains.map(normalize).filter((w) => w !== "");
  if (words.length > 0) {
    // An ASCII word must not run into other letters, so that "eta" does not match "beta".
    const alt = words.map(
      (w) =>
        `${/^[a-z0-9]/.test(w) ? "(?<![a-z0-9])" : ""}${escapeRegex(w)}${/[a-z0-9]$/.test(w) ? "(?![a-z0-9])" : ""}`,
    );
    const re = new RegExp(alt.join("|"), "u");
    tests.push((t) => re.test(t));
  }
  const phrases = [...new Set(only.map((p) => bare(normalize(p))).filter((p) => p !== ""))];
  if (phrases.length > 0) {
    const re = new RegExp(
      `^(?:${phrases
        .sort((a, b) => b.length - a.length)
        .map(escapeRegex)
        .join("|")})+$`,
      "u",
    );
    tests.push((t) => re.test(bare(t)));
  }
  for (const r of regex) {
    const re = new RegExp(r, "u");
    tests.push((t) => re.test(t));
  }
  return (t) => tests.some((test) => test(t));
}
