# データの形と差し込み口

`kanten collect` が書くファイルの形と、後から足す機能（#4 の分類、#5 の追加の収集元、#6 の画面）が使う口を書く。設計の理由は [research.md](research.md) にある。

## データの置き場所

設定の `dataDir`（初期値は `$XDG_DATA_HOME/kanten`、無ければ `~/.local/share/kanten`）の下に、次の 3 つを置く。

```
<dataDir>/
  daily/YYYY-MM-DD.json   日ごとのデータ。画面はこれを読む
  events/YYYY-MM-DD.jsonl 出来事。UTC の日付ごとに 1 行 1 件で追記する
  state.json              ファイルごとの読み終えた位置と、前回の実行の結果
  pricing/                取得した価格表の写し（取得を有効にしたときだけ）
```

どのファイルにもメッセージの本文は入らない。入るのは件数・分類・時刻・トークン数と、作業ディレクトリのパスである。

## 日ごとのデータ（`daily/YYYY-MM-DD.json`）

日付は設定のタイムゾーンで区切る。その日に出来事が 1 件も無ければファイルを作らない。

```jsonc
{
  "schemaVersion": 1,
  "date": "2026-11-13",
  "timezone": "America/Denver",
  "pricingSource": "fetched",        // "fetched"・"cached"・"bundled" のどれか
  "totals": { /* Metrics */ },
  "projects": { "/work/alpha": { /* Metrics */ } },   // 作業ディレクトリごと
  "models": {
    "claude-sonnet-4-5": { "apiResponses": 6, "tokens": { /* Tokens */ }, "costUsd": 0.0123, "priced": true }
  }
}
```

`Metrics` は全体とプロジェクトごとで同じ形である。

| 欄 | 意味 |
|---|---|
| `interventions` | 人が打ったメッセージの数。差し込まれた指示と対象外のプロジェクトは入らない |
| `interrupts` | 人がエージェントの実行を止めた回数。`interventions` には入らない |
| `injectedPrompts` | 自動化ツールが差し込んだ指示の数（ルールに当たったものと、数えない設定の SDK の指示） |
| `byCategory` | 介入の内訳。分類器が返した区分ごとの数。#4 までは全部 `unclassified` |
| `byHour` | 介入の数を手元の時刻（0〜23 時）ごとに並べた 24 個の配列。曜日は `date` から求める |
| `wait.count` | 待ち時間の統計に使った介入の数 |
| `wait.medianMs`・`wait.p90Ms` | 待ち時間の中央値と 90 パーセンタイル（ミリ秒）。対象が 0 件なら `null`。順位の間は線形補間する |
| `wait.away` | 待ち時間が離席の上限（`awayThresholdMinutes`）を超えた介入の数。統計からは外す |
| `wait.noPriorReply` | 前にエージェントの返事の終わりが無かった介入の数。セッションの最初のメッセージや、中断の直後のメッセージなど |
| `apiResponses` | 重複を除いた API の応答の数。サブエージェントの分を含む |
| `apiResponsesPerIntervention` | `apiResponses ÷ interventions`（小数 2 桁）。介入が 0 件なら `null` |
| `agentTurns` | Claude Code の `turn_duration` の行の数と、`durationMs` の合計 |
| `tokens` | `input`・`output`・`cacheCreation5m`・`cacheCreation1h`・`cacheRead` と、その合計の `total` |
| `costUsd` | 費用の見積もり（米ドル）。価格表に無いモデルの分は入らない |
| `unpricedResponses` | 価格表に無いモデルの応答の数 |

数え方の決まりは次のとおりである。

- 待ち時間は、同じセッションの中で、エージェントの返事の終わり（メインの会話の `stop_reason: "end_turn"`）から人の次のメッセージまでである。間に差し込まれた指示が入ったら、そこで区切り直す。差し込まれた指示で動いた分の返事を、人の待ち時間に数えないためである。
- 自動化ツールの指示で動いた API の応答も `apiResponses` に入る。人の介入なしにエージェントが進めた仕事として数える。
- API の応答は、その行の時刻の日に数える。サブエージェントのログにある親の応答の写しは、前後 1 日（UTC）の中に親の行があれば捨てる。親の行を後から読んだときは、写しの日のデータも作り直す。
- 費用は、プロンプト全体（入力とキャッシュの合計）が価格表の段階（200k トークンなど）を超えたら、その応答のすべての欄を上の段階の単価で計算する。`usage.speed` が `fast` なら、価格表の `fast` の倍率を掛ける。`usage.iterations`（別モデルの呼び出し）は、調べた時点のログでは本体と同じモデルの 1 件だけだったので数えていない。

## 出来事（`events/YYYY-MM-DD.jsonl`）

収集元はログを読み、本文を持たない出来事に直す。出来事は UTC の日付のファイルに追記し、日ごとのデータはそこから作り直す。手元のある日は UTC では前後の 3 日にまたがるので、3 つのファイルを読む。

型は `src/events.ts` にある。どの出来事にも次の欄がある。

- `id`：何度読んでも同じになる ID。行の `uuid`、API の応答は `message.id` と `requestId` の組。集計の前に、同じ `id` の出来事を 1 つにまとめる
- `ts`：ログに書かれた時刻（UTC の ISO8601）
- `sessionId`・`project`（作業ディレクトリ）

| `type` | 中身 |
|---|---|
| `intervention` | 人のメッセージ。`kind`（`message`・`command`・`shell`）、`category`、`waitMs`（前に返事の終わりが無ければ `null`） |
| `injected` | 差し込まれた指示 |
| `interrupt` | 人が実行を止めた |
| `response` | API の応答。`messageId`・`requestId`・`model`・`sidechain`・`speed`・`usage` |
| `turn` | `turn_duration` の行。`durationMs` |

#5 で Codex などの収集元を足すときは、同じ出来事に直して同じファイルに追記する。`id` には収集元ごとの接頭辞を付け、ほかの収集元の ID とぶつからないようにする。

## 分類器の口（#4 が実装する）

`src/classify/index.ts` に `Classifier` の型がある。

```ts
interface ClassifyInput {
  text: string;                              // メッセージの本文。メモリの中だけで使う
  kind: "message" | "command" | "shell";     // スラッシュコマンド、! で打ったシェルのコマンド、それ以外
  source: "claude-code";
}
interface Classifier {
  classify(input: ClassifyInput): string | Promise<string>;
}
```

分類器はログを読むときに、人のメッセージ 1 件ごとに呼ばれる。本文がメモリにあるのはこのときだけなので、後から分類し直すことはできない。返した区分の文字列だけが出来事の `category` に残り、日ごとのデータの `byCategory` に集まる。

差し込むときは、`collect()` の `classifier` に渡す。あわせて `classifierFingerprint` に、分類器の設定（キーワードの一覧など）から作った文字列を渡す。この文字列が前回と変わると、kanten は全部のログを読み直して作り直す。既定は、すべてに `unclassified` を返す分類器である。

## 設定ファイル

JSON で書き、`--config` で場所を渡す。渡さなければ `$XDG_CONFIG_HOME/kanten/config.json`（無ければ `~/.config/kanten/config.json`）を読み、それも無ければ初期値で動く。知らない項目があるとエラーで止まる。例は [config.example.json](../config.example.json) にある。

| 項目 | 初期値 | 意味 |
|---|---|---|
| `timezone` | システムのタイムゾーン | 日付と時刻の区切りに使う IANA のタイムゾーン名 |
| `dataDir` | `$XDG_DATA_HOME/kanten` | データの置き場所 |
| `since` | なし | この日（手元の日付）より前の出来事を残さない。判定は出来事の時刻で行い、ファイルの更新時刻では読み飛ばさない。重複の判定のため前日の出来事も残すが、前日の日ごとのデータは書かない。`--since` で上書きできる |
| `excludeProjects` | `[]` | 対象外にする作業ディレクトリのパターン。`*` は 1 階層、`**` は何階層でも当たる。ディレクトリに当たれば、その下も対象外になる。`~` はホームに置き換える |
| `awayThresholdMinutes` | `480` | これを超える待ち時間を離席とみなす |
| `pricing.fetch` | `true` | LiteLLM の価格表を 1 日 1 回取りに行くか。`false` なら同梱の写しを使う |
| `claudeCode.projectsDirs` | 下を参照 | ログを読むディレクトリ。初期値は `CLAUDE_CONFIG_DIR`（カンマ区切り）の下の `projects`、無ければ `~/.config/claude/projects` と `~/.claude/projects` のうち存在するもの。並べたディレクトリが 1 つでも無ければ、ほかを読んだうえで終了コード 1 で終わる |
| `claudeCode.injectedPrompts` | `[]` | 差し込まれた指示とみなすルール。文字列は書き出し、`{"regex": "..."}` は正規表現で当てる。行頭の空白は除いてから当てる |
| `claudeCode.useDefaultInjectedPrompts` | `true` | 同梱のルール（Orca の指示）も使うか |
| `claudeCode.ignoredPrefixes` | `[]` | `origin` の無い行のうち、Claude Code が足した文とみなす書き出し。同梱の一覧に足す |
| `claudeCode.countSdkPrompts` | `false` | SDK 経由の指示（`promptSource: "sdk"`）を人のメッセージとして数えるか |

ログの読み方や数え方に関わる項目（`pricing` と `dataDir` 以外のすべて）を変えると、次の実行で全部のログを読み直す。そのとき警告を 1 行出す。

## 終了コード

| コード | 意味 |
|---|---|
| 0 | 終わった |
| 1 | 読めないファイルやディレクトリがあった。設定で指定したログのディレクトリが無いときも含む。読めないサブディレクトリがあっても、その隣のファイルは読む。読めた分の結果は書いてある。何が読めなかったかは標準エラーと `state.json` の `lastRun` にある |
| 2 | 引数か設定ファイルが正しくない |

JSON として読めない行は飛ばし、数を警告に出す。書きかけの最終行（改行で終わっていない行）は、次の実行で読む。
