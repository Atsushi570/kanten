/**
 * The bundled keywords. Settings can add to them or replace them per category and per kind of work.
 * How each list is matched is described in keywords.ts and docs/data.md.
 */

export interface CategoryRules {
  /** The whole message is made of these words (punctuation, symbols and spaces aside). */
  only: string[];
  /** The message contains one of these. ASCII words match on word boundaries. */
  contains: string[];
  /** Regular expressions tested on the normalized message. */
  regex: string[];
}

export interface WorkTypeRules {
  /** Patterns on the working directory, as in `excludeProjects`. These win over the message rules. */
  projects: string[];
  contains: string[];
  regex: string[];
}

export type ClassifiedCategory = "ack" | "pushback" | "status" | "operation";
export type ClassifiedWorkType = "incident" | "research" | "docs" | "dev" | "discussion" | "question";

/** Claude Code's commands that operate the tool itself rather than ask for work. */
const OPERATION_COMMANDS = [
  "add-dir",
  "agents",
  "clear",
  "compact",
  "config",
  "doctor",
  "exit",
  "hooks",
  "ide",
  "init",
  "login",
  "logout",
  "mcp",
  "memory",
  "model",
  "permissions",
  "plugin",
  "quit",
  "resume",
  "rewind",
  "theme",
  "vim",
];
/** The end of a clause, so that a word in a relative clause ("ログインした人") does not count. */
const CLAUSE_END = "(?=$|[\\s、。,.!?…]|よ|ね|ので|から|けど|けれど|が|です|ぞ)";

const STATUS_COMMANDS = ["context", "cost", "stats", "status", "tasks", "todos", "usage"];

export const DEFAULT_CATEGORY_RULES: Record<ClassifiedCategory, CategoryRules> = {
  ack: {
    only: [
      "ok",
      "okay",
      "k",
      "yes",
      "y",
      "yep",
      "yeah",
      "sure",
      "go",
      "go ahead",
      "continue",
      "proceed",
      "lgtm",
      "sounds good",
      "please",
      "thanks",
      "thank you",
      "はい",
      "うん",
      "ええ",
      "おけ",
      "おっけー",
      "オッケー",
      "了解",
      "りょうかい",
      "承知",
      "承知しました",
      "わかった",
      "分かった",
      "わかりました",
      "分かりました",
      "いいよ",
      "いいです",
      "いいね",
      "大丈夫",
      "問題ない",
      "問題ありません",
      "続けて",
      "進めて",
      "どうぞ",
      "それで",
      "それでいい",
      "そうして",
      "お願い",
      "お願いします",
      "おねがいします",
      "よろしく",
      "よろしくお願いします",
      "ありがとう",
      "ありがとうございます",
      "です",
      "ください",
    ],
    contains: [],
    // A choice by its number or letter: "2", "2で", "2 でお願いします", "option b".
    regex: [
      "^(?:option\\s*)?(?:\\d{1,2}|[a-e])(?:\\s*(?:番目?|案|つ目))?(?:\\s*で)?(?:\\s*(?:お願いします|おねがいします|お願い|進めて(?:ください)?|please))?[\\s.。!！]*$",
    ],
  },
  pushback: {
    only: ["no", "nope", "いいえ", "ダメ", "だめ"],
    contains: [
      "違う",
      "ちがう",
      "違います",
      "違くて",
      "違って",
      "そうじゃない",
      "そうじゃなくて",
      "じゃなくて",
      "ではなくて",
      "直して",
      "なおして",
      "やり直し",
      "やりなおし",
      "戻して",
      "元に戻",
      "間違",
      "まちが",
      "おかしい",
      "勝手に",
      "余計な",
      "頼んでない",
      "言ってない",
      "that's not",
      "thats not",
      "not what i",
      "i said",
      "try again",
      "don't do that",
      "stop doing",
    ],
    regex: [
      // A reply that asks for another language, not a request written with one: "日本語で" alone, "in English please".
      "(?:日本語|英語)で(?:書いて|お願い(?:します)?|返して|答えて|頼む)?(?:ください)?[\\s。.!?]*$",
      "(?:^|[.!?] )(?:please )?(?:(?:answer|reply|write|respond) )?in (?:japanese|english)(?: please)?[.!?]*$",
      // At the start of a sentence: "Revert that", but not "Add a revert button".
      "(?:^|[.!?] )(?:please )?(?:revert|undo|redo)(?![a-z])",
      // About what the agent did: "That's wrong", but not "Fix the wrong timezone".
      "(?:that's|that is|this is|it's|it is|is|are|was|looks) (?:still |all |just )?(?:wrong|incorrect)(?![a-z])",
    ],
  },
  status: {
    only: [],
    contains: [
      "進捗",
      "状況は",
      "状況を教えて",
      "終わった?",
      "終わりました?",
      "終わってる?",
      "できた?",
      "できました?",
      "完了した?",
      "まだ?",
      "まだかかる",
      "どこまで",
      "今どう",
      "status?",
      "what's the status",
      "any progress",
      "progress?",
      "any update",
      "how's it going",
      "how is it going",
      "are you done",
      "is it done",
      "done?",
      "still running",
      "eta?",
    ],
    regex: [
      `^/(?:${STATUS_COMMANDS.join("|")})(?![\\w-])`,
      // "どうなった？" asks for the status; "どうなったか調べて" asks for research.
      `どうな(?:った|ってる|っている|っています|ってます|りました)(?:か|の)?${CLAUSE_END}`,
    ],
  },
  operation: {
    only: [],
    contains: [],
    regex: [
      `^/(?:${OPERATION_COMMANDS.join("|")})(?![\\w-])`,
      // In English a report starts a sentence: "I merged it", "OK, logged in". "List the PRs I merged" is a request.
      `(?:^|[.!?。] )(?:(?:ok|okay|done|alright),? )?(?:i(?:'ve| have)? (?:just |already )?(?:merged|logged in|connected|deployed|approved|installed|restarted|ran|pushed)|(?:logged in|merged|deployed|approved|installed|restarted|pushed)(?: it| the| now|$|[.!,]))`,
      // A report that ends a clause: "マージした" and "VPN つないだよ", but not "ログインした人の一覧を作って".
      `(?:(?:マージ|接続|ログイン|実行|再起動|承認|デプロイ|インストール|設定|プッシュ|push) ?(?:した|しました|済み|済みです)|(?:つない|繋い)だ|つなぎました|切り替え(?:た|ました)|流し(?:た|ました))${CLAUSE_END}`,
    ],
  },
};

export const DEFAULT_WORK_TYPE_RULES: Record<ClassifiedWorkType, WorkTypeRules> = {
  incident: {
    projects: ["**/incident-*", "**/hotfix-*"],
    contains: [
      "障害",
      "落ちて",
      "止まって",
      "動かない",
      "繋がらない",
      "つながらない",
      "エラーが出",
      "不具合",
      "復旧",
      "outage",
      "incident",
      "is down",
      "not working",
      "crash",
    ],
    regex: [],
  },
  research: {
    projects: ["**/research-*", "**/investigate-*"],
    contains: ["調べて", "調査", "比較して", "原因を", "research", "investigate", "look into", "compare"],
    regex: [],
  },
  docs: {
    projects: ["**/docs-*", "**/doc-*"],
    contains: [
      "資料",
      "ドキュメント",
      "スライド",
      "議事録",
      "報告書",
      "文書",
      "説明文",
      "readme",
      "document",
      "slides",
      "write up",
    ],
    regex: [],
  },
  dev: {
    projects: ["**/dev-*", "**/feat-*", "**/feature-*", "**/fix-*"],
    contains: [
      "実装",
      "修正",
      "バグ",
      "機能",
      "リファクタ",
      "テストを",
      "implement",
      "refactor",
      "bug",
      "feature",
      "fix",
      "pull request",
    ],
    regex: [],
  },
  discussion: {
    projects: [],
    contains: [
      "相談",
      "どう思う",
      "検討",
      "方針",
      "壁打ち",
      "discuss",
      "what do you think",
      "should we",
      "pros and cons",
    ],
    regex: [],
  },
  question: {
    projects: [],
    contains: ["教えて", "とは", "what is", "how do i", "how to"],
    // A short question on one line.
    regex: ["^.{0,79}\\?$"],
  },
};
