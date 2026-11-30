import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Usage } from "../events.ts";

export const LITELLM_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

/** Per-token prices in USD, as LiteLLM names them. Only the fields kanten uses are kept. */
export type ModelPrice = Record<string, number | Record<string, number>>;
export type PriceTable = Record<string, ModelPrice>;

export type PricingSource = "fetched" | "cached" | "bundled";

export interface Pricing {
  source: PricingSource;
  table: PriceTable;
}

const BUNDLED = new URL("./litellm-claude.json", import.meta.url);
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Keep Anthropic's Claude models and their cost fields only. The full table is several megabytes. */
export function trimTable(full: unknown): PriceTable {
  const out: PriceTable = {};
  if (typeof full !== "object" || full === null) return out;
  for (const [name, entry] of Object.entries(full as Record<string, unknown>)) {
    if (!/^(?:anthropic\/)?claude-/.test(name) || typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    if (e.litellm_provider !== "anthropic") continue;
    const kept: ModelPrice = {};
    for (const [k, v] of Object.entries(e)) {
      if (/_cost(?:_per_token)?(?:_|$)/.test(k) && !k.endsWith("_batches") && typeof v === "number") kept[k] = v;
    }
    const specific = e.provider_specific_entry;
    if (
      typeof specific === "object" &&
      specific !== null &&
      typeof (specific as Record<string, unknown>).fast === "number"
    ) {
      kept.provider_specific_entry = { fast: (specific as Record<string, number>).fast as number };
    }
    if (typeof kept.input_cost_per_token === "number") out[name.replace(/^anthropic\//, "")] = kept;
  }
  return out;
}

export function bundledPricing(): Pricing {
  return { source: "bundled", table: JSON.parse(readFileSync(BUNDLED, "utf8")) as PriceTable };
}

/**
 * Fetch LiteLLM's table at most once a day and keep a trimmed copy in the data directory.
 * When the fetch fails, use that copy, and failing that, the one shipped with kanten.
 * `warn` gets a line for each fallback so that a stale table never goes unnoticed.
 */
export async function loadPricing(opts: {
  fetch: boolean;
  dataDir: string;
  warn: (msg: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<Pricing> {
  const cacheFile = join(opts.dataDir, "pricing", "litellm-claude.json");
  const cached = readCache(cacheFile);
  if (!opts.fetch) return bundledPricing();
  if (cached && Date.now() - cached.mtimeMs < CACHE_MAX_AGE_MS) return { source: "cached", table: cached.table };
  try {
    const res = await (opts.fetchImpl ?? fetch)(LITELLM_URL, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const table = trimTable(await res.json());
    if (Object.keys(table).length === 0) throw new Error("no Claude models in the table");
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, `${JSON.stringify(table, null, 2)}\n`);
    return { source: "fetched", table };
  } catch (err) {
    if (cached) {
      opts.warn(`could not fetch the price table (${(err as Error).message}); using the copy from ${cacheFile}`);
      return { source: "cached", table: cached.table };
    }
    opts.warn(`could not fetch the price table (${(err as Error).message}); using the copy shipped with kanten`);
    return bundledPricing();
  }
}

function readCache(file: string): { table: PriceTable; mtimeMs: number } | null {
  try {
    const mtimeMs = statSync(file).mtimeMs;
    return { table: JSON.parse(readFileSync(file, "utf8")) as PriceTable, mtimeMs };
  } catch {
    return null;
  }
}

export function findPrice(table: PriceTable, model: string): ModelPrice | null {
  return table[model] ?? table[model.replace(/-\d{8}$/, "")] ?? null;
}

/**
 * Estimated cost in USD of one response, or null when the model is not in the table.
 * When the whole prompt (input plus cache) is above a tier such as 200k tokens, every field of the
 * request is charged at that tier, which is how Anthropic bills long context. Fast mode multiplies
 * by the `fast` factor LiteLLM gives.
 */
export function costOf(table: PriceTable, model: string, usage: Usage, speed: string | null): number | null {
  const price = findPrice(table, model);
  if (!price) return null;
  const prompt = usage.input + usage.cacheCreation5m + usage.cacheCreation1h + usage.cacheRead;
  const tier = tierSuffix(price, prompt);
  /** The first of the fields the model has a price for, at the tier if there is one. */
  const rate = (...fields: string[]): number => {
    for (const field of fields) {
      const tiered = price[`${field}${tier}`];
      if (typeof tiered === "number") return tiered;
      const base = price[field];
      if (typeof base === "number") return base;
    }
    return 0;
  };
  const input = "input_cost_per_token";
  const creation = "cache_creation_input_token_cost";
  const cost =
    usage.input * rate(input) +
    usage.output * rate("output_cost_per_token") +
    usage.cacheCreation5m * rate(creation, input) +
    usage.cacheCreation1h * rate("cache_creation_input_token_cost_above_1hr", creation, input) +
    usage.cacheRead * rate("cache_read_input_token_cost", input);
  const specific = price.provider_specific_entry;
  const fast = speed === "fast" && typeof specific === "object" ? (specific.fast ?? 1) : 1;
  return cost * fast;
}

/** "_above_200k_tokens" for the highest tier the prompt exceeds, or "" for none. */
function tierSuffix(price: ModelPrice, promptTokens: number): string {
  let best = 0;
  for (const key of Object.keys(price)) {
    const m = /^input_cost_per_token_above_(\d+)k_tokens$/.exec(key);
    const k = m ? Number(m[1]) : 0;
    if (k > best && promptTokens > k * 1000) best = k;
  }
  return best === 0 ? "" : `_above_${best}k_tokens`;
}
