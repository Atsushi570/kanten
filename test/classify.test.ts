import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClassifyInput } from "../src/classify/index.ts";
import { KeywordClassifier, parseClassifyConfig } from "../src/classify/keywords.ts";
import { ConfigError, parseConfig } from "../src/config.ts";
import type { InterventionEvent } from "../src/events.ts";
import { RowParser } from "../src/sources/claude-code/parse.ts";

const input = (text: string, extra: Partial<ClassifyInput> = {}): ClassifyInput => ({
  text,
  kind: "message",
  project: "/work/app",
  source: "claude-code",
  ...extra,
});

const keywords = new KeywordClassifier();
const categoryOf = (text: string, extra: Partial<ClassifyInput> = {}) => keywords.classify(input(text, extra));
const workTypeOf = (text: string, extra: Partial<ClassifyInput> = {}) => keywords.workType(input(text, extra));

const CATEGORY_CASES: Record<string, string[]> = {
  ack: [
    "OK",
    "ok!",
    "ＯＫです",
    "はい",
    "はい、お願いします。",
    "続けてください",
    "了解 👍",
    "LGTM",
    "Sounds good, go ahead",
    "2",
    "2で",
    "３番でお願いします",
    "option b",
  ],
  pushback: [
    "違う、そっちじゃない",
    "そうじゃなくて、設定ファイルの方を見て",
    "テストが落ちてるので直して",
    "最初からやり直し",
    "日本語で書いて",
    "That's wrong, the limit is 10",
    "That’s not what I asked for",
    "Please revert that change",
    "Undo that.",
    "In English please",
    "This is still wrong",
    "no",
  ],
  status: [
    "どうなった？",
    "進捗どう？",
    "終わった?",
    "今どこまで進んでる？",
    "Any update?",
    "How's it going?",
    "What's the status?",
    "あの件どうなったの？",
  ],
  operation: [
    "マージした",
    "VPN つないだ",
    "ログインしました",
    "playbook 流した",
    "マージしたよ。次お願い",
    "VPN 繋いだので見てください",
    "I merged the PR",
    "Logged in now. I ran the migration",
    "OK, I've merged it",
    "Done. Deployed it to staging",
  ],
  request: [
    "ログイン画面のバリデーションを追加して",
    // Words of an operation inside a request do not make it a report.
    "ログインした人の一覧を作って",
    "マージ済みの PR を一覧にして",
    "設定した値が反映されない原因を直すコードを書いて",
    "List the PRs I merged yesterday",
    "Implement undo for the editor",
    "Add a README in English",
    "日本語で README を書いて",
    "Fix the wrong timezone in the report",
    "Check whether the version I deployed has the fix",
    "Show users who logged in this week",
    "Add a --json flag to the collect command",
    "B 案で進めて。理由は保守が楽だから",
    "Let's use Postgres instead of SQLite for this",
    "The beta release notes need a section on pricing",
    "okay so the next step is to wire the parser into the CLI and add tests",
  ],
};

test("the bundled keywords sort Japanese and English messages into each category", () => {
  for (const [category, texts] of Object.entries(CATEGORY_CASES)) {
    for (const text of texts) assert.equal(categoryOf(text), category, JSON.stringify(text));
  }
});

test("shell commands are operations; slash commands are matched as /name plus their arguments", () => {
  assert.equal(categoryOf("<bash-input>git push</bash-input>", { kind: "shell" }), "operation");
  const command = (name: string, args = "") =>
    `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>${args ? `\n<command-args>${args}</command-args>` : ""}`;
  assert.equal(categoryOf(command("clear"), { kind: "command" }), "operation");
  assert.equal(categoryOf(command("model", "opus"), { kind: "command" }), "operation");
  assert.equal(categoryOf(command("status"), { kind: "command" }), "status");
  assert.equal(categoryOf(command("review", "the parser"), { kind: "command" }), "request");
  // "/clearance" is another command, not /clear.
  assert.equal(categoryOf(command("clearance"), { kind: "command" }), "request");
  assert.equal(workTypeOf(command("review", "investigate why the build is slow"), { kind: "command" }), "research");
});

test("the kind of work comes from the workspace name first, then from the first prompt", () => {
  assert.equal(workTypeOf("どうなってる？", { project: "/ws/app/dev-login-form" }), "dev");
  assert.equal(workTypeOf("anything", { project: "/ws/app/research-pricing/sub" }), "research");
  assert.equal(workTypeOf("anything", { project: "/ws/app/hotfix-db" }), "incident");
  assert.equal(workTypeOf("anything", { project: "/ws/docs-handbook" }), "docs");

  const cases: Record<string, string[]> = {
    incident: ["本番の API が落ちてる。復旧して", "The site is down since 10:00, please check"],
    research: [
      "ログの保存先を比較して調べて",
      "Investigate why the build got slower",
      "先週のデプロイがどうなったか調べて",
    ],
    docs: ["来週の会議のスライドを作って", "Write up the README for the CLI"],
    dev: ["CSV の出力機能を実装して", "Refactor the parser into two modules"],
    discussion: ["データの持ち方について相談したい", "What do you think about splitting the package?"],
    question: ["TypeScript の satisfies とは？", "Which port does the dev server use?"],
    other: ["おはよう", "Good morning"],
  };
  for (const [workType, texts] of Object.entries(cases)) {
    for (const text of texts) assert.equal(workTypeOf(text), workType, JSON.stringify(text));
  }
});

test("the config adds keywords to the bundled ones, or replaces them", () => {
  const custom = new KeywordClassifier(
    parseClassifyConfig(
      {
        categories: {
          ack: { only: ["ほい"] },
          pushback: { contains: ["ちゃうちゃう"], regex: ["^nah\\b"] },
          operation: { contains: ["vpn"], replaceDefaults: true },
        },
        workTypes: {
          docs: { projects: ["/work/handbook"] },
          question: { contains: [], regex: [], replaceDefaults: true },
        },
      },
      "classify",
    ),
  );
  const c = (text: string) => custom.classify(input(text));
  assert.equal(c("ほい"), "ack");
  assert.equal(c("OK"), "ack"); // the bundled words are kept
  assert.equal(c("ちゃうちゃう、そこやない"), "pushback");
  assert.equal(c("Nah, keep the old one"), "pushback");
  assert.equal(c("VPN 切り替え済み"), "operation");
  assert.equal(c("マージした"), "request"); // replaced: the bundled operation words are gone
  assert.equal(custom.workType(input("anything", { project: "/work/handbook/ja" })), "docs");
  assert.equal(custom.workType(input("Which port does the dev server use?")), "other");

  assert.notEqual(custom.fingerprint, keywords.fingerprint);
  assert.equal(new KeywordClassifier().fingerprint, keywords.fingerprint);
});

test("mistakes in the classify section are reported", () => {
  const bad = (classify: unknown) => () => parseConfig({ classify });
  assert.throws(bad({ categories: { request: { contains: ["x"] } } }), /unknown key "request"/);
  assert.throws(bad({ categories: { ack: { projects: ["x"] } } }), /unknown key "projects"/);
  assert.throws(bad({ workTypes: { chores: {} } }), /unknown key "chores"/);
  assert.throws(bad({ categories: { ack: { only: "ok" } } }), /expected an array/);
  assert.throws(
    bad({ categories: { status: { regex: ["("] } } }),
    /classify\.categories\.status\.regex\[0\]: invalid regex/,
  );
  assert.throws(bad({ workTypes: { dev: { replaceDefaults: "yes" } } }), ConfigError);
  assert.deepEqual(parseConfig({}).classify, { categories: {}, workTypes: {} });
});

test("the first prompt of a session sets its kind of work, even when a tool wrote it", async () => {
  const parser = new RowParser({
    injectedPrompts: ["[coordinator]"],
    ignoredPrefixes: [],
    countSdkPrompts: false,
    classifier: keywords,
  });
  const row = (uuid: string, text: string) => ({
    type: "user",
    uuid,
    sessionId: "sess-w",
    timestamp: `2026-11-20T10:0${uuid.slice(1)}:00.000Z`,
    cwd: "/work/gamma",
    message: { role: "user", content: text },
  });
  const injected = await parser.parse(row("w1", "[coordinator] Investigate the slow query"), "w1");
  assert.equal(injected?.type, "injected");
  const first = (await parser.parse(row("w2", "OK"), "w2")) as InterventionEvent;
  assert.equal(first.category, "ack");
  assert.equal(first.workType, "research");
  // A later prompt does not change it, and the next read of the file continues with it.
  const next = new RowParser(
    { injectedPrompts: [], ignoredPrefixes: [], countSdkPrompts: false, classifier: keywords },
    parser.state,
  );
  const later = (await next.parse(row("w3", "Now implement the fix"), "w3")) as InterventionEvent;
  assert.equal(later.workType, "research");
});
