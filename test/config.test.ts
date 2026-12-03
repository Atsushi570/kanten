import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ConfigError, excludeMatcher, parseConfig } from "../src/config.ts";

const env = { XDG_DATA_HOME: "/data-home", CLAUDE_CONFIG_DIR: "/a, /b" };

test("an empty config gets the defaults", () => {
  const c = parseConfig({}, env);
  assert.equal(c.dataDir, "/data-home/kanten");
  assert.deepEqual(c.claudeCode.projectsDirs, ["/a/projects", "/b/projects"]);
  assert.equal(c.awayThresholdMinutes, 480);
  assert.equal(c.pricing.fetch, true);
  assert.equal(c.claudeCode.countSdkPrompts, false);
  assert.equal(c.since, null);
  assert.deepEqual(c.botProjects, ["**/.orca/bots/**"]);
  assert.equal(c.codex.enabled, false);
  assert.equal(c.github.enabled, false);
  assert.equal(c.orca.enabled, false);
});

test("the optional sources have defaults of their own", () => {
  const c = parseConfig({}, { ...env, CODEX_HOME: "/codex-home" });
  assert.deepEqual(c.codex.sessionsDirs, ["/codex-home/sessions"]);
  assert.equal(c.codex.useDefaultInjectedPrompts, true);
  assert.deepEqual(c.github, { enabled: false, command: "gh", repos: [], excludeRepos: [], lookbackDays: 30 });
  assert.deepEqual(c.orca, { enabled: false, command: "orca", completedStatuses: ["completed"] });
});

test("mistakes in the config are reported, not ignored", () => {
  assert.throws(() => parseConfig({ timezon: "UTC" }, env), ConfigError);
  assert.throws(() => parseConfig({ timezone: "Mars/Olympus" }, env), /unknown time zone/);
  assert.throws(() => parseConfig({ since: "13/11/2026" }, env), /YYYY-MM-DD/);
  assert.throws(() => parseConfig({ since: "2026-02-30" }, env), /YYYY-MM-DD/);
  assert.throws(() => parseConfig({ awayThresholdMinutes: 0 }, env), /positive/);
  assert.throws(() => parseConfig({ claudeCode: { injectedPrompts: [{ regex: "(" }] } }, env), /invalid regex/);
  assert.throws(() => parseConfig({ pricing: { fetch: "no" } }, env), /true or false/);
  assert.throws(() => parseConfig({ github: { enabled: true, token: "x" } }, env), /unknown key "token"/);
  assert.throws(() => parseConfig({ github: { repos: ["just-a-name"] } }, env), /owner\/name/);
  assert.throws(() => parseConfig({ github: { lookbackDays: 0 } }, env), /positive whole number/);
  assert.throws(() => parseConfig({ codex: { enabled: "yes" } }, env), /true or false/);
  assert.throws(() => parseConfig({ orca: { completedStatuses: "done" } }, env), /expected an array/);
});

test("excludeProjects matches a directory and everything below it", () => {
  const excluded = excludeMatcher(["/work/secret", "/clients/*/private", "/tmp/**/scratch"]);
  assert.equal(excluded("/work/secret"), true);
  assert.equal(excluded("/work/secret/app"), true);
  assert.equal(excluded("/work/secretive"), false);
  assert.equal(excluded("/clients/acme/private/x"), true);
  assert.equal(excluded("/clients/acme/sub/private"), false);
  assert.equal(excluded("/tmp/a/b/scratch"), true);
});

test("the example config in the repository is valid", () => {
  const example = JSON.parse(readFileSync(new URL("../config.example.json", import.meta.url), "utf8"));
  assert.doesNotThrow(() => parseConfig(example, env));
});
