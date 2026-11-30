// Refresh the price table shipped with kanten: `pnpm run pricing:update [path-to-litellm.json]`.
import { readFileSync, writeFileSync } from "node:fs";
import { LITELLM_URL, trimTable } from "../src/pricing/index.ts";

const [file] = process.argv.slice(2);
const full = file ? JSON.parse(readFileSync(file, "utf8")) : await (await fetch(LITELLM_URL)).json();
const table = trimTable(full);
const out = new URL("../src/pricing/litellm-claude.json", import.meta.url);
writeFileSync(out, `${JSON.stringify(table, null, 2)}\n`);
process.stdout.write(`wrote ${Object.keys(table).length} models to ${out.pathname}\n`);
