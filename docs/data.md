# データの形と差し込み口

`kanten collect` が書くファイルの形と、後から足す機能（#4 の分類、#5 の追加の収集元、#6 の画面）が使う口を書く。設計の理由は [research.md](research.md) にある。

## データの置き場所

設定の `dataDir`（初期値は `$XDG_DATA_HOME/kanten`、無ければ `~/.local/share/kanten`）の下に、次のものを置く。

```
<dataDir>/
  daily/YYYY-MM-DD.json     日ごとのデータ。画面はこれを読む
  events/YYYY-MM-DD.jsonl   ログから作った出来事。UTC の日付ごとに 1 行 1 件で追記する
  outcomes/YYYY-MM-DD.jsonl GitHub と Orca から読んだ成果。UTC の日付ごとに追記する（有効にしたときだけ）
  state.json                ファイルごとの読み終えた位置、GitHub と Orca を前回どこまで読んだか、前回の実行の結果
  pricing/                  取得した価格表の写し（取得を有効にしたときだけ）
```

どのファイルにもメッセージの本文は入らない。入るのは件数・分類・時刻・トークン数と、作業ディレクトリのパス、GitHub のリポジトリ名である。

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
  "sources": { "claude-code": { /* Metrics */ }, "codex": { /* Metrics */ } },   // ログの種類ごと
  "models": {
    "claude-sonnet-4-5": { "apiResponses": 6, "tokens": { /* Tokens */ }, "costUsd": 0.0123, "priced": true }
  },
  "outcomes": {                      // GitHub か Orca を有効にしたときだけ。有効にしたほうの欄だけを書く
    "github": {
      "mergedPrs": 3,
      "manualMerges": 1,
      "checkToMerge": { "count": 2, "medianMs": 600000, "p90Ms": 1200000 }
    },
    "orca": {
      "items": { "total": 12, "byStatus": { "in-progress": 9, "in-review": 3 } },   // その日に kanten が動かなければ null
      "itemsCompleted": 2,
      "automationRuns": { "total": 40, "completed": 8, "byStatus": { "completed": 8, "skipped_precheck": 32 } }
    }
  }
}
```

`totals`・`projects`・`sources` は、Claude Code と Codex の両方の出来事から作る。Codex の分だけを見るときは `sources.codex` を読む。

`Metrics` は全体とプロジェクトごとで同じ形である。

| 欄 | 意味 |
|---|---|
| `sessions` | その日に出来事が 1 件以上あったセッションの数。Codex ではスレッドの数 |
| `interventions` | 人が打ったメッセージの数。差し込まれた指示と対象外のプロジェクトは入らない |
| `interrupts` | 人がエージェントの実行を止めた回数。`interventions` には入らない |
| `injectedPrompts` | 自動化ツールが差し込んだ指示の数（ルールに当たったものと、数えない設定の SDK の指示） |
| `byCategory` | 介入の内訳。分類器が返した区分ごとの数。#4 までは全部 `unclassified`。Codex の介入は分類器に渡していないので、今は `unclassified` になる |
| `byHour` | 介入の数を手元の時刻（0〜23 時）ごとに並べた 24 個の配列。曜日は `date` から求める |
| `wait.count` | 待ち時間の統計に使った介入の数 |
| `wait.medianMs`・`wait.p90Ms` | 待ち時間の中央値と 90 パーセンタイル（ミリ秒）。対象が 0 件なら `null`。順位の間は線形補間する |
| `wait.away` | 待ち時間が離席の上限（`awayThresholdMinutes`）を超えた介入の数。統計からは外す |
| `wait.noPriorReply` | 前にエージェントの返事の終わりが無かった介入の数。セッションの最初のメッセージや、中断の直後のメッセージなど |
| `apiResponses` | 重複を除いた API の応答の数。サブエージェントの分を含む |
| `apiResponsesPerIntervention` | `apiResponses ÷ interventions`（小数 2 桁）。介入が 0 件なら `null` |
| `agentTurns` | Claude Code の `turn_duration` の行の数と、`durationMs` の合計 |
| `tokens` | `input`・`output`・`cacheCreation5m`・`cacheCreation1h`・`cacheRead` と、その合計の `total` |
| `costUsd` | 費用の見積もり（米ドル）。価格表に無いモデルの分は入らない。価格表は Claude のモデルだけなので、Codex の分は入らない |
| `unpricedResponses` | 価格表に無いモデルの応答の数 |

数え方の決まりは次のとおりである。

- 待ち時間は、同じセッションの中で、エージェントの返事の終わり（メインの会話の `stop_reason: "end_turn"`）から人の次のメッセージまでである。間に差し込まれた指示が入ったら、そこで区切り直す。差し込まれた指示で動いた分の返事を、人の待ち時間に数えないためである。
- 自動化ツールの指示で動いた API の応答も `apiResponses` に入る。人の介入なしにエージェントが進めた仕事として数える。
- API の応答は、その行の時刻の日に数える。サブエージェントのログにある親の応答の写しは、前後 1 日（UTC）の中に親の行があれば捨てる。親の行を後から読んだときは、写しの日のデータも作り直す。
- 費用は、プロンプト全体（入力とキャッシュの合計）が価格表の段階（200k トークンなど）を超えたら、その応答のすべての欄を上の段階の単価で計算する。`usage.speed` が `fast` なら、価格表の `fast` の倍率を掛ける。`usage.iterations`（別モデルの呼び出し）は、調べた時点のログでは本体と同じモデルの 1 件だけだったので数えていない。

`outcomes` の欄は次のとおりである。

| 欄 | 意味 |
|---|---|
| `github.mergedPrs` | 自分が作者または担当の PR のうち、その日にマージされたものの数 |
| `github.manualMerges` | そのうち、人がマージボタンで入れたものの数。マージしたのが bot のものと、自動マージかマージキューを使ったものは入らない |
| `github.checkToMerge` | チェックが通ってからマージまでの時間の件数・中央値・90 パーセンタイル。下の決まりで通った時刻が分かった PR だけを数える |
| `orca.items` | その日の最後の実行で見た Orca のワークスペースの数と、状態ごとの数。メインの worktree、アーカイブしたもの、対象外のパスは入らない |
| `orca.itemsCompleted` | 完了の状態（初期値は `completed`）になったワークスペースの数 |
| `orca.automationRuns` | その日に作られた自動実行の数と、状態ごとの数。`completed` は完了した数 |

数え方の決まりは次のとおりである。

- GitHub は `gh` で、`is:pr is:merged author:@me` と `assignee:@me` を検索する。1 回目は `since` の前日から、`since` が無ければ `github.lookbackDays` 日前から読む。2 回目からは、前回エラーなく読めた日の 2 日前から読み直す。
- チェックが通った時刻は、PR の head のコミットで動いた GitHub Actions の実行のうち、マージより前に終わったものから決める。ワークフローとイベントの組ごとに最後の実行をとり、どれも `success`・`skipped`・`neutral` で、1 つ以上が `success` なら、その中で最後に終わった時刻を通った時刻とする。それ以外は通った時刻が分からないとして数えない。Actions を使っていないリポジトリの PR も数えない。
- Orca は今の状態しか返さないので、kanten は実行のたびにワークスペースの状態を `state.json` に残す。前回は完了の状態でなかったワークスペースが完了の状態になっていたら、完了として 1 件数える。日付はそのワークスペースの最後の操作の時刻（`lastActivityAt`）にする。最初の実行では、その時点で完了の状態のものを全部数える。
- 自動実行は状態が変わるたびに 1 行を足し、同じ実行の行は後のものを使う。日付は実行が作られた時刻にする。

## 出来事（`events/YYYY-MM-DD.jsonl`）

収集元はログを読み、本文を持たない出来事に直す。出来事は UTC の日付のファイルに追記し、日ごとのデータはそこから作り直す。手元のある日は UTC では前後の 3 日にまたがるので、3 つのファイルを読む。

型は `src/events.ts` にある。どの出来事にも次の欄がある。

- `id`：何度読んでも同じになる ID。行の `uuid`、API の応答は `message.id` と `requestId` の組。集計の前に、同じ `id` の出来事を 1 つにまとめる
- `ts`：ログに書かれた時刻（UTC の ISO8601）
- `sessionId`・`project`（作業ディレクトリ）
- `source`：Codex の出来事だけに `"codex"` が付く。無ければ Claude Code の出来事である

| `type` | 中身 |
|---|---|
| `intervention` | 人のメッセージ。`kind`（`message`・`command`・`shell`）、`category`、`waitMs`（前に返事の終わりが無ければ `null`） |
| `injected` | 差し込まれた指示 |
| `interrupt` | 人が実行を止めた |
| `response` | API の応答。`messageId`・`requestId`・`model`・`sidechain`・`speed`・`usage` |
| `turn` | `turn_duration` の行。`durationMs` |

Codex のログも同じ出来事に直して同じファイルに追記する。`id` は `codex:` で始め、Claude Code の ID とぶつからないようにする。ファイルの位置ではなく、ログの中の ID から作る。古いセッションが `archived_sessions` に移っても、同じ ID になるからである。

| 出来事 | Codex のログの元 | `id` |
|---|---|---|
| `intervention` | `task_started` で `turn_trigger` が `user` のもの。欄が無いときは、`codex exec` で始めたセッションでなければ人とみなす | `codex:<スレッド ID>:turn:<ターン ID>` |
| `injected` | `turn_trigger` が `exec` などのもの。人のターンでも、続く `UserMessage` の本文が差し込まれた指示のルールに当たったもの | 同上 |
| `interrupt` | `turn_aborted` で `reason` が `interrupted` のもの | `codex:<スレッド ID>:abort:<ターン ID>` |
| `turn` | `task_complete` の `duration_ms` | `codex:<スレッド ID>:done:<ターン ID>` |
| `response` | `token_usage_record`。これが無い古いファイルでは `token_count` の `last_token_usage`（累計が前の行と同じものは捨てる） | `codex:response:<response_id>`（`response_id` が無ければ `codex:<スレッド ID>:record:<時刻>`）、`token_count` からは `codex:<スレッド ID>:running:<時刻>` |

`token_count` から作った応答は、そのターンが終わるまで `state.json` に持っておく。同じターンに `token_usage_record` が来たら捨て、来なければターンの終わりに出来事として書く。`token_usage_record` より前に `token_count` が書かれたファイルで、同じ応答を 2 度数えないためである。

待ち時間は、同じスレッドの前のターンの `task_complete` から、人が始めた次のターンの `task_started` までである。レビューなどのサブエージェントのスレッド（`session_meta` の `source` が `subagent` を持つ）のターンは、介入にも差し込まれた指示にも数えず、トークンだけを数える。

Codex のトークンは次のように直す。`cached_input_tokens` は `input_tokens` の内数なので、`input` には差を入れ、`cacheRead` にキャッシュの分を入れる。`cache_write_input_tokens` も内数とみなして `cacheCreation5m` に入れる。`reasoning_output_tokens` は `output_tokens` の内数なので、足さない。

GitHub と Orca の成果は `outcomes/` に別に置く。型は `src/events.ts` の `OutcomeEvent` である。

| `type` | 中身 | `id` |
|---|---|---|
| `merge` | マージされた PR。`repo`・`manual`・`checkToMergeMs`（通った時刻が分からなければ `null`） | `github:pr:<PR のノード ID>` |
| `items-snapshot` | その実行で見たワークスペースの数。`total`・`byStatus` | `orca:items:<実行の時刻>` |
| `item-completed` | ワークスペースが完了の状態になった | `orca:item-completed:<ワークスペース ID>:<時刻>` |
| `automation-run` | 自動実行。`runId`・`status` | `orca:run:<実行 ID>:<状態>` |

同じ成果（自動実行は同じ実行、ほかは同じ `id`）の最後の行と内容がまったく同じ行は書かない。内容の違う行（読み直した PR のチェックの結果が変わった、自動実行の状態が変わったなど）は足し、後の行を使う。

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
| `codex.enabled` | `false` | Codex のログを読むか |
| `codex.sessionsDirs` | 下を参照 | ログを読むディレクトリ。初期値は `$CODEX_HOME`（無ければ `~/.codex`）の下の `sessions` と、あれば `archived_sessions`。無いディレクトリがあれば、終了コード 1 で終わる |
| `codex.injectedPrompts` | `[]` | 差し込まれた指示とみなすルール。書き方は `claudeCode.injectedPrompts` と同じ |
| `codex.useDefaultInjectedPrompts` | `true` | 同梱のルール（Orca の指示）も使うか |
| `github.enabled` | `false` | `gh` で GitHub の PR を読むか。`gh` にログインしておく |
| `github.command` | `"gh"` | 実行する `gh` のパス |
| `github.repos` | `[]` | 読むリポジトリ（`owner/name`）。空ならすべて |
| `github.excludeRepos` | `[]` | 読まないリポジトリ（`owner/name`） |
| `github.lookbackDays` | `30` | `since` が無いとき、1 回目に何日前から読むか |
| `orca.enabled` | `false` | `orca` でワークスペースと自動実行を読むか。Orca が動いている必要がある |
| `orca.command` | `"orca"` | 実行する `orca` のパス |
| `orca.completedStatuses` | `["completed"]` | 完了とみなすワークスペースの状態 |

ログの読み方や数え方に関わる項目（`pricing`・`dataDir`・`github`・`orca` 以外のすべて）を変えると、次の実行で全部のログを読み直す。そのとき警告を 1 行出す。読み直しでは `events/` と `daily/` を作り直すが、`outcomes/` は消さず、成果だけがある日の日ごとのデータも作り直す。Orca の過去の状態は後から読めないからである。`github.enabled` か `orca.enabled` を変えると、成果のある日の日ごとのデータを全部作り直し、`outcomes` の欄を今有効な収集元だけにする。`github.repos` か `github.excludeRepos` を変えると、すでに書いた PR は今の設定で数え直し、次の検索は 1 回目と同じ日から始める。

## 終了コード

| コード | 意味 |
|---|---|
| 0 | 終わった |
| 1 | 収集元が 1 つ以上失敗した。読めないファイルやディレクトリがあった、設定で指定したログのディレクトリが無い、`gh` や `orca` がエラーを返した、など。ほかの収集元の結果は書いてある。読めないサブディレクトリがあっても、その隣のファイルは読む。どの収集元がなぜ失敗したかは、標準エラー（`kanten: error: <収集元>: ...`）と `state.json` の `lastRun.sources` にある |
| 2 | 引数か設定ファイルが正しくない |

JSON として読めない行は飛ばし、数を警告に出す。書きかけの最終行（改行で終わっていない行）は、次の実行で読む。
