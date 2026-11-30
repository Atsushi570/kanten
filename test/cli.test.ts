import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function kanten(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

test("--help prints usage and exits 0", () => {
  const r = kanten("--help");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^kanten \d+\.\d+\.\d+/);
  assert.match(r.stdout, /Usage:/);
  assert.equal(r.stderr, "");
});

test("--version prints the package version", () => {
  const r = kanten("--version");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^\d+\.\d+\.\d+\n$/);
});

test("an unknown argument fails with exit code 2", () => {
  const r = kanten("collect");
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /unknown argument: collect/);
});
