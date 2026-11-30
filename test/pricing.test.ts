import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Usage } from "../src/events.ts";
import { bundledPricing, costOf, loadPricing, type PriceTable, trimTable } from "../src/pricing/index.ts";

// Made-up prices in whole dollars so the expected values are easy to check by hand.
const TABLE: PriceTable = {
  "claude-test": {
    input_cost_per_token: 1,
    output_cost_per_token: 10,
    cache_creation_input_token_cost: 2,
    cache_creation_input_token_cost_above_1hr: 3,
    cache_read_input_token_cost: 0.5,
    input_cost_per_token_above_200k_tokens: 4,
    output_cost_per_token_above_200k_tokens: 20,
    provider_specific_entry: { fast: 6 },
  },
  "claude-plain": { input_cost_per_token: 1, output_cost_per_token: 2 },
};

const usage = (u: Partial<Usage>): Usage => ({
  input: 0,
  output: 0,
  cacheCreation5m: 0,
  cacheCreation1h: 0,
  cacheRead: 0,
  ...u,
});

test("cost adds each kind of token at its own price", () => {
  const u = usage({ input: 1, output: 2, cacheCreation5m: 3, cacheCreation1h: 4, cacheRead: 6 });
  assert.equal(costOf(TABLE, "claude-test", u, "standard"), 1 + 20 + 6 + 12 + 3);
});

test("a dated model name falls back to the undated entry; an unknown model has no cost", () => {
  assert.equal(costOf(TABLE, "claude-test-20990101", usage({ input: 1 }), null), 1);
  assert.equal(costOf(TABLE, "claude-nope", usage({ input: 1 }), null), null);
});

test("above 200k prompt tokens the whole request uses the long-context price", () => {
  const u = usage({ input: 1, cacheRead: 200_000, output: 1 });
  // Cache reads have no tiered price, so they keep the base one.
  assert.equal(costOf(TABLE, "claude-test", u, null), 4 + 100_000 + 20);
});

test("fast mode multiplies by the model's fast factor", () => {
  assert.equal(costOf(TABLE, "claude-test", usage({ input: 1 }), "fast"), 6);
});

test("missing cache prices fall back to the input price", () => {
  const u = usage({ cacheCreation5m: 1, cacheCreation1h: 1, cacheRead: 1 });
  assert.equal(costOf(TABLE, "claude-plain", u, null), 3);
});

test("trimTable keeps Anthropic's Claude models and their per-token prices only", () => {
  const trimmed = trimTable({
    "claude-x": {
      litellm_provider: "anthropic",
      input_cost_per_token: 1,
      input_cost_per_token_batches: 0.5,
      mode: "chat",
    },
    "anthropic/claude-y": { litellm_provider: "anthropic", input_cost_per_token: 2 },
    "bedrock/claude-z": { litellm_provider: "bedrock", input_cost_per_token: 3 },
    "gpt-x": { litellm_provider: "openai", input_cost_per_token: 4 },
  });
  assert.deepEqual(trimmed, { "claude-x": { input_cost_per_token: 1 }, "claude-y": { input_cost_per_token: 2 } });
});

test("the bundled table has prices for Claude models", () => {
  const { table } = bundledPricing();
  assert.ok(Object.keys(table).length > 0);
  for (const price of Object.values(table)) assert.equal(typeof price.input_cost_per_token, "number");
});

test("a failed fetch falls back to the bundled table and says so", async () => {
  const warnings: string[] = [];
  const pricing = await loadPricing({
    fetch: true,
    dataDir: mkdtempSync(join(tmpdir(), "kanten-pricing-")),
    warn: (m) => warnings.push(m),
    fetchImpl: async () => new Response("nope", { status: 503 }),
  });
  assert.equal(pricing.source, "bundled");
  assert.match(warnings.join("\n"), /HTTP 503/);
});

test("a fetched table is trimmed and kept in the data directory", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "kanten-pricing-"));
  const body = { "claude-x": { litellm_provider: "anthropic", input_cost_per_token: 1 } };
  const pricing = await loadPricing({
    fetch: true,
    dataDir,
    warn: () => assert.fail("no warning expected"),
    fetchImpl: async () => Response.json(body),
  });
  assert.equal(pricing.source, "fetched");
  const cached = JSON.parse(readFileSync(join(dataDir, "pricing", "litellm-claude.json"), "utf8"));
  assert.deepEqual(cached, { "claude-x": { input_cost_per_token: 1 } });
  const again = await loadPricing({
    fetch: true,
    dataDir,
    warn: () => {},
    fetchImpl: async () => assert.fail("a fresh cache should not be fetched again"),
  });
  assert.equal(again.source, "cached");
});
