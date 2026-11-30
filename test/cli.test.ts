import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const r = kanten("frobnicate");
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /unknown argument: frobnicate/);
});

test("collect reads the logs named in the config and writes daily files", () => {
  const root = mkdtempSync(join(tmpdir(), "kanten-cli-"));
  const config = join(root, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      timezone: "UTC",
      dataDir: join(root, "data"),
      pricing: { fetch: false },
      claudeCode: { projectsDirs: [fileURLToPath(new URL("./fixtures/claude-code", import.meta.url))] },
    }),
  );
  const r = kanten("collect", "--config", config);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /wrote 2 daily files \(2026-11-13 to 2026-11-14\)/);
  assert.match(r.stderr, /not valid JSON/);
  assert.deepEqual(readdirSync(join(root, "data", "daily")).sort(), ["2026-11-13.json", "2026-11-14.json"]);
});

test("collect fails with exit code 2 on a bad config and 1 when a source fails", () => {
  const root = mkdtempSync(join(tmpdir(), "kanten-cli-"));
  const bad = join(root, "bad.json");
  writeFileSync(bad, JSON.stringify({ timezone: "Nowhere/Land" }));
  assert.equal(kanten("collect", "--config", bad).status, 2);
  assert.equal(kanten("collect", "--config", join(root, "missing.json")).status, 2);
  assert.equal(kanten("collect", "--since", "yesterday", "--config", bad).status, 2);

  const noLogs = join(root, "nologs.json");
  writeFileSync(
    noLogs,
    JSON.stringify({ dataDir: join(root, "data"), claudeCode: { projectsDirs: [join(root, "none")] } }),
  );
  const r = kanten("collect", "--config", noLogs);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /log directory not found/);
});

test("collect exits with 1 and names the source when an enabled optional source fails", () => {
  const root = mkdtempSync(join(tmpdir(), "kanten-cli-"));
  const config = join(root, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      timezone: "UTC",
      dataDir: join(root, "data"),
      pricing: { fetch: false },
      claudeCode: { projectsDirs: [fileURLToPath(new URL("./fixtures/claude-code", import.meta.url))] },
      orca: { enabled: true, command: join(root, "no-such-orca") },
    }),
  );
  const r = kanten("collect", "--config", config);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /kanten: error: orca: /);
  // The Claude Code logs are still turned into daily files.
  assert.deepEqual(readdirSync(join(root, "data", "daily")).sort(), ["2026-11-13.json", "2026-11-14.json"]);
});
