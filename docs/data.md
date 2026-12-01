# データの形と差し込み口

`kanten collect` が書くファイルの形と、介入の分類のしかた、後から足す機能（#5 の追加の収集元、#6 の画面）が使う口を書く。設計の理由は [research.md](research.md) にある。

## データの置き場所

設定の `dataDir`（初期値は `$XDG_DATA_HOME/kanten`、無ければ `~/.local/share/kanten`）の下に、次のものを置く。

```
<dataDir>/
  daily/YYYY-MM-DD.json     日ごとのデータ。画面はこれを読む
  events/YYYY-MM-DD.jsonl   ログから作った出来事。UTC の日付ごとに 1 行 1 件で追記する
  outcomes/YYYY-MM-DD.jsonl GitHub と Orca から読んだ成果。UTC の日付ごとに追記する（有効にしたときだけ）
  limits/<収集元>/YYYY-MM-DD.jsonl
                            プランの利用上限の使用率。収集元（claude-code・codex）ごとに、UTC の日付ごとに追記する。画面はこれも読む
  state.json                ファイルごとの読み終えた位置、GitHub と Orca を前回どこまで読んだか、前回の実行の結果
  pricing/                  取得した価格表の写し（費用の見積もりと取得を有効にしたときだけ）
```

どのファイルにもメッセージの本文は入らない。入るのは件数・分類・時刻・トークン数と、作業ディレクトリのパス、GitHub のリポジトリ名である。

## 日ごとのデータ（`daily/YYYY-MM-DD.json`）

日付は設定のタイムゾーンで区切る。その日に出来事が 1 件も無ければファイルを作らない。

```jsonc
{
  "schemaVersion": 1,
  "date": "2026-11-13",
  "timezone": "America/Denver",
  "pricingSource": "fetched",        // "fetched"・"cached"・"bundled" のどれか。費用の見積もりを止めたときは null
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
| `byCategory` | 介入の内訳。分類器が返した区分ごとの数。区分は下の「介入の分類」にある。Codex の介入は分類器に渡していないので、今は区分も仕事の種類も `unclassified` になる |
| `byWorkType` | 仕事の種類ごとの `interventions`（介入の数）と `byCategory`（その種類の介入の内訳。差し戻しの数は `byCategory.pushback`） |
| `byHour` | 介入の数を手元の時刻（0〜23 時）ごとに並べた 24 個の配列。曜日は `date` から求める |
| `wait.count` | 待ち時間の統計に使った介入の数 |
| `wait.medianMs`・`wait.p90Ms` | 待ち時間の中央値と 90 パーセンタイル（ミリ秒）。対象が 0 件なら `null`。順位の間は線形補間する |
| `wait.away` | 待ち時間が離席の上限（`awayThresholdMinutes`）を超えた介入の数。統計からは外す |
| `wait.noPriorReply` | 前にエージェントの返事の終わりが無かった介入の数。セッションの最初のメッセージや、中断の直後のメッセージなど |
| `apiResponses` | 重複を除いた API の応答の数。サブエージェントの分を含む |
| `apiResponsesPerIntervention` | `apiResponses ÷ interventions`（小数 2 桁）。介入が 0 件なら `null` |
| `agentTurns` | Claude Code の `turn_duration` の行の数と、`durationMs` の合計 |
| `tokens` | `input`・`output`・`cacheCreation5m`・`cacheCreation1h`・`cacheRead` と、その合計の `total` |
| `costUsd` | 費用の見積もり（米ドル）。価格表に無いモデルの分は入らない。価格表は Claude のモデルだけなので、Codex の分は入らない。`pricing.enabled` が `false` なら 0 |
| `unpricedResponses` | 価格表に無いモデルの応答の数。`pricing.enabled` が `false` なら 0 |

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
| `intervention` | 人のメッセージ。`kind`（`message`・`command`・`shell`）、`category`、`workType`（セッションの仕事の種類）、`waitMs`（前に返事の終わりが無ければ `null`） |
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
| `rate-limits` | `token_count` の `rate_limits`。上の「プランの利用上限の使用率」の形で `limits/` に書き、`events/` には書かない | `codex:<スレッド ID>:limits:<時刻>` |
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

## プランの利用上限の使用率（`limits/<収集元>/YYYY-MM-DD.jsonl`）

定額のプランの利用上限は、トークン数では公開されていない。エージェントが報告する、5 時間の枠と週の枠に対する使用率だけが分かる。kanten は、その値が変わるたびに 1 行を、収集元のディレクトリの、読んだ時刻の UTC の日付のファイルに追記する。収集元ごとにディレクトリを分けるのは、Codex の分を読み直すときに、statusLine が同時に追記している Claude Code のファイルに触れないためである。

```jsonc
{
  "id": "claude-code:limits:2026-11-30T06:20:00.000Z",
  "ts": "2026-11-30T06:20:00.000Z",          // 読んだ時刻
  "source": "claude-code",                   // "claude-code" か "codex"
  "fiveHour": { "usedPercent": 12, "resetsAt": "2026-11-30T10:00:00.000Z" },   // 5 時間の枠。無ければ null
  "sevenDay": { "usedPercent": 56, "resetsAt": "2026-12-03T09:36:00.000Z" }    // 週の枠。無ければ null
}
```

`usedPercent` は 0〜100、`resetsAt` はその枠がリセットされる時刻（UTC の ISO8601）である。作業ディレクトリ・セッション・本文は入らない。

収集元ごとの読み方は次のとおりである。

- Codex：`codex.enabled` が `true` のとき、`collect` がセッションのログの `token_count` の出来事から `rate_limits` を読む。`primary` と `secondary` のうち、`window_minutes` が 300 のものを 5 時間の枠、10080 のものを週の枠にする。`limit_id` が `codex` 以外の上限は読まない。`token_count` ごとの値を、同じ値でもすべて書く。`id` は `codex:<スレッド ID>:limits:<時刻>` で、同じ `id` の行は 2 度書かない。同じ値を書き込みで間引かないのは、複数のスレッドの値は時刻の順に届くとは限らず、後の `collect` で読んだ古い時刻の値が、間引いた 2 つの値の間に入ることがあるからである。対象外のプロジェクトのセッションと、`since` より前の分は残さない。読み直しのときは `limits/codex/` を消して、ログから書き直す。この機能より前の版で読み終えたログの使用率は、`kanten collect --rebuild` で読み直すと入る
- Claude Code：セッションのログに使用率は無い。statusLine のコマンドに渡る JSON の `rate_limits.five_hour`・`rate_limits.seven_day`（`used_percentage` と `resets_at`）を、`kanten statusline-record` が書く。Pro・Max などのプランで、セッションの最初の応答のあとから値が入る。最後の Claude Code のファイル（前の日のものでもよい）で、週の枠のリセットの時刻が同じ（差が 10 分以内の）最後の行と比べ、次の 3 つをすべて満たすときだけ書かない。リセットの時刻まで同じ値であること、UTC の 0 時から数えた同じ 15 分の区切りの中で書いたものであること、その行のあとに、そのファイルのどの枠もリセットされていないこと。直前の行だけと比べないのは、2 つのアカウントで使っているときや、古い値を持ったままのセッションがあるときに、90・3・90・3 のように 2 つの枠の値が交互に届くからである。同じ値でも区切りが変わるかリセットがあれば書くのは、枠ごとに最後に読んだ時刻を残すためである。その時刻が無いと、日ごとの表がその日の値を出せず、リセット済みの枠を表から外せない。表の日付は設定したタイムゾーンで決まるが、どのタイムゾーンも UTC との差は 15 分の倍数なので、日付の変わる時刻は必ず区切りの境目に重なる。statusLine は今の値を今の時刻で渡すので、古い時刻の値が後から届くことは無い。後から読み直せないので、読み直しでも消さない

画面は、記録を次のように読む。

- 枠は、リセットの時刻で分ける。リセットの時刻の差が 10 分以内の記録は同じ枠とみなす。直前の記録とだけ比べないのは、2 つのアカウントの記録が交互に届くからである。statusLine の入力にはアカウントを見分ける値が無いので、リセットの時刻の違う週の枠を、別のアカウントの枠として並べる
- 枠の中では使用率は下がらないので、それまでの最大の値を使う。古い値を報告するセッションの記録で、線や今の値が下がらないようにするためである
- 週の枠の推移は、枠ごとに 1 本の線にする。線は枠の始まり（リセットの 7 日前）の 0 から始まる。同じ値が続く区間は、最初と最後の点だけを残す
- 今の使用率は、まだリセットされていない枠ごとに、リセットの早い順に出す。すべてリセットされていれば、最後に読んだ枠をリセット済みとして出す
- 5 時間の枠は、同じ週の枠を持つ記録（同じアカウントの記録）ごとに、最後の記録の枠だけを今の値にする。5 時間の枠を使っていないアカウントは、読んだ時刻の 5 時間後をリセットの時刻として報告するので、記録のたびに別の枠に見えるからである。こうして選んだ枠どうしでリセットの時刻の差が 10 分以内なら、1 つの枠にまとめる。5 時間の枠の途中で週の枠がリセットされると、同じアカウントの同じ 5 時間の枠が、リセットの前と後の 2 つの週の枠に分かれるからである
- 日ごとの表は、その日の最後の記録の時点で、その日に読んだ週の枠のうちリセットされていないものの値を出す。2 つ以上あればリセットの早い順に並べる

### statusline-record

```sh
kanten statusline-record [--config <path>] [-- <command> [args...]]
```

標準入力の JSON から `rate_limits` だけを取り出して `limits/` に書き、`--` の後のコマンドに同じ標準入力を渡して実行する。コマンドの標準出力はそのまま出し、終了コードもそのまま返す。そのため、今の statusLine のコマンドを `--` の後ろに書けば、表示は変わらない。コマンドを書かなければ何も出さずに 0 で終わる。

設定が読めない、標準入力が JSON でない、`limits/` に書けない、といったときは、標準エラーに警告を出すだけで、コマンドはいつもどおり実行する。statusLine の表示を消さないためである。`rate_limits` が無い入力では何も書かない。

## 介入の分類

介入には、メッセージ 1 件ごとの区分（`category`）と、セッションごとの仕事の種類（`workType`）を付ける。既定はキーワードで分ける分類器（`src/classify/keywords.ts`）で、キーワードの初期値は `src/classify/defaults.ts` に日本語と英語で同梱している。

### 区分

上から順に当て、最初に当たった区分にする。どれにも当たらなければ `request` にする。

| 区分 | 意味 | 例 |
|---|---|---|
| `ack` | OK だけの返事。番号や記号だけで選んだ返事も入る | OK・はい、お願いします・続けて・2 で |
| `pushback` | 差し戻し | 違う・直して・やり直し・日本語で・That's wrong |
| `status` | 状況の確認 | どうなった？・進捗は？・Any update?・`/status` |
| `operation` | 人がした操作の報告と、ツールそのものの操作 | マージした・VPN つないだ・ログインした・流した・`!` のシェルのコマンド・`/clear` |
| `request` | 新規の依頼・判断。上のどれにも当たらないもの | 〜を実装して・B 案で進めて |

`!` で打ったシェルのコマンドは、キーワードを見ずに `operation` にする。スラッシュコマンドは `/<名前> <引数>` の形に直してから当てる。

### 仕事の種類

セッションの最初の指示で決め、そのセッションの介入すべてに付ける。最初の指示は、人が打ったものでも、自動化ツールが差し込んだもの（Orca のワーカーへの依頼など）でもよい。依頼の本文は差し込まれた指示に入っていることが多いからである。

まず作業ディレクトリをどの種類の `projects` のパターンと突き合わせ、当たればその種類にする。Orca のワークスペースの名前（`dev-` などの接頭辞）を使うためである。当たらなければ、最初の指示の本文を下の順にキーワードと突き合わせる。どれにも当たらなければ `other` にする。

| 種類 | 意味 | 同梱のワークスペース名のパターン |
|---|---|---|
| `incident` | 障害対応 | `incident-*`・`hotfix-*` |
| `research` | 調査 | `research-*`・`investigate-*` |
| `docs` | 資料 | `docs-*`・`doc-*` |
| `dev` | 開発 | `dev-*`・`feat-*`・`feature-*`・`fix-*` |
| `discussion` | 議論・相談 | なし |
| `question` | 小さな質問。1 行の短い問いも入る | なし |
| `other` | どれにも当たらないもの | |

### キーワードの当て方

本文は、全角を半角に直し（NFKC）、小文字にし、続く空白を 1 つにしてから当てる。

- `only`：メッセージ全体が、並べた語の繰り返しだけでできていれば当たる。句読点・記号・絵文字・空白は無視する。「はい、お願いします。」は `はい` と `お願いします` で当たる
- `contains`：メッセージのどこかに含まれていれば当たる。英数字で始まる・終わる語は、前後が英数字でないときだけ当たる。`eta?` は `beta?` には当たらない
- `regex`：正規表現（`u` フラグ付き）で当てる
- `projects`（仕事の種類だけ）：作業ディレクトリのパターン。書き方は `excludeProjects` と同じである

操作の報告と、操作に触れた依頼（「ログインした人の一覧を作って」「List the PRs I merged」）を分けるため、同梱の操作の語は、日本語では節の終わりに、英語では文の頭にあるときだけ当てる。差し戻しの言語の指定（「日本語で」）や `revert`・`wrong` も、依頼の中の語に当たらないよう正規表現にしてある。それでもキーワードで分ける以上、誤りは残る。たとえば最初の依頼の「このバグを直して」は、Issue で差し戻しの語とした「直して」に当たって `pushback` になる。

キーワードは設定ファイルの `classify` で足せる。区分や種類ごとに `"replaceDefaults": true` を書くと、その区分の同梱の分を使わず、書いた分だけで当てる。

```jsonc
"classify": {
  "categories": {
    "ack": { "only": ["ほい"] },
    "operation": { "contains": ["vpn"], "replaceDefaults": true }
  },
  "workTypes": {
    "docs": { "projects": ["~/work/handbook"] }
  }
}
```

`categories` に書けるのは `ack`・`pushback`・`status`・`operation`、`workTypes` に書けるのは `other` 以外の種類である。`request` と `other` は当たらなかったときの区分なので、キーワードを持たない。キーワードを変えると、次の実行で全部のログを読み直す。同梱の初期値が kanten の版で変わったときも同じである。

### 分類器の口

`src/classify/index.ts` に `Classifier` の型がある。LLM で分類するときは、これを実装して `collect()` の `classifier` に渡す。

```ts
interface ClassifyInput {
  text: string;                              // メッセージの本文。メモリの中だけで使う
  kind: "message" | "command" | "shell";     // スラッシュコマンド、! で打ったシェルのコマンド、それ以外
  project: string;                           // 作業ディレクトリ
  source: "claude-code";
}
interface Classifier {
  classify(input: ClassifyInput): string | Promise<string>;   // 人のメッセージ 1 件ごとに呼ぶ
  workType(input: ClassifyInput): string | Promise<string>;   // セッションの最初の指示で 1 回だけ呼ぶ
}
```

分類器はログを読むときに呼ばれる。本文がメモリにあるのはこのときだけなので、返した文字列だけが出来事の `category`・`workType` に残り、日ごとのデータの `byCategory`・`byWorkType` に集まる。

差し込むときは、あわせて `classifierFingerprint` に、分類器の設定（プロンプトやモデルの名前など）から作った文字列を渡す。この文字列が前回と変わると、kanten は全部のログを読み直して作り直す。`classifier` を渡さなければ、設定の `classify` から作ったキーワードの分類器を使う。すべてに `unclassified` を返す分類器（`unclassified`）もある。

## 画面

`kanten serve` は、日ごとのデータを読んで 1 枚の HTML を返すサーバーを立てる。待ち受けの初期値は `127.0.0.1:8787` で、同じマシンからしか開けない。LAN に公開するときは、前に Caddy などのリバースプロキシを置く。例は [README の「常駐させる」](../README.md#常駐させる) にある。

サーバーはリクエストのたびに `daily/` と `limits/` を読み直すので、`collect` と `statusline-record` が書いた結果は再読み込みで画面に出る。HTML と CSS はサーバーが組み立て、JavaScript も外部のファイル（CDN のライブラリやフォント）も使わない。Content-Security-Policy でスクリプトとほかのオリジンへの接続を禁じている。そのため書体も Web フォントを使わず、ロゴと節の見出しは手元の明朝体（Hiragino Mincho、Yu Mincho、Noto Serif CJK JP など）、本文は手元のゴシック体で表示する。グラフは CSS の grid と flex で描くので、スマホの幅でも文字が縮まない。グラフの数字は、各グラフの下の「数字で見る」に表で出す。

返すのは次の 3 つだけである。

| パス | 中身 |
|---|---|
| `/` | 画面。`?days=14`・`28`・`90`・`all` で期間を選ぶ。初期値は 28 日。`?view=count` を付けると、介入の内訳のグラフを件数で出す。付けなければ割合で出す |
| `/healthz` | `ok` を返す。動いているかの確認に使う |
| それ以外 | 404 |

画面には上から次のものを出す。日付は設定のタイムゾーンの今日で区切る。今日より後の日付のファイルは読まない。JSON として読めないファイルや、画面が使う欄の欠けたファイルは表示に使わず、画面の先頭に「読めなかったファイル」として並べる。

| 部分 | 中身 |
|---|---|
| 自動化の進み具合 | 画面の上段で、ほかの節より大きく出す。最初に、施策のあとに自走度が上がったかを 1 文で書く（下の「施策の前後の比べ方」）。その下の数字の列に、先週・その前の週・今週の主指標、先週の手動でないマージ（`mergedPrs` − `manualMerges`）の割合、直近 7 日（今日を含む）の待ち時間の中央値を並べる。待ち時間には、その前の 7 日の値を添える。グラフは週ごとの推移で、週は月曜から日曜までである。7 日の移動平均ではなく、その週の分子と分母をそれぞれ足してから割る。左は主指標の「介入 100 回あたりのマージされた PR」（`outcomes.github.mergedPrs` の週の合計 ÷ `totals.interventions` の週の合計 × 100）、右は自走度（`agentTurns.count` の週の合計 ÷ `interventions` の週の合計）。2 つは目盛りが違うので、1 つのグラフに 2 本の軸を立てず、別のグラフにする。この 2 本の線だけを強調の色で描く。週ごとの値は表に出す。今日を含む週は途中なので、白抜きの点と破線で描き、表と数字に「途中」と日数を添える。期間が 12 週より短いときも 12 週を出し、日ごとのデータが 1 日も無い先頭の週は出さない。施策は、その週の中の曜日の位置に縦線を引き、番号と名前をこの節に並べる |
| 介入の内訳 | `byCategory` の日ごとの積み上げ棒グラフ。既定では、その日の介入を 100% とした区分ごとの割合で出し、介入が `web.lowDayInterventions` 件未満の日を薄くする。`?view=count` では件数で出す。「新規依頼・判断」を墨の色、余計な介入の 4 区分を 1 つの色相の濃淡で塗るので、その色相の部分の高さが余計な介入の割合になる。`unclassified` と設定で足した区分は、どちらとも違う灰色にする。区分の色は区分ごとに決めてあり、出ている区分の数で変わらない。施策の日に縦線と番号を引く |
| 比率と自走度の推移 | 余計な介入の割合と深夜の介入の割合のグラフと、自走度のグラフ。線は 7 日の移動平均で、その日までの 7 日の分子と分母をそれぞれ足してから割る。7 日のうち日ごとのデータが 1 日も無ければ線を切り、データがあっても介入が 0 件なら、割合と自走度は値なしにする。点はその日の値で、介入が `web.lowDayInterventions` 件未満の日の点を薄くする。介入の無い日には点を打たず、7 日に介入が無ければ線を切る。自走度の軸は、移動平均と薄くしない日の値に合わせる。薄くした日の値が軸の上端を超えるときは、その点を上端に ▲ で示す |
| 仕事の種類 | `byWorkType` の種類ごとの介入数・割合・差し戻しの数（`byCategory.pushback`）・差し戻しの割合と、内訳の帯 |
| 曜日 × 時刻 | `byHour` を日付の曜日ごとに足したヒートマップ。墨の 5 段の濃さで、件数の多いほど濃く（ダークでは明るく）塗る |
| プランの利用状況 | `limits/` の使用率と、日ごとのトークン。下の 3 つからなる |
| 　利用上限の使用率 | Claude Code と Codex それぞれの、週の枠と 5 時間の枠の最後の値と、リセットの時刻・読んだ時刻を、「Claude Code の週の枠　48%、12/5（土）09:36 にリセット」のように 1 行ずつ並べる。リセットの時刻を過ぎていれば「リセット済み」と出し、その前の値を添える。記録が 1 件も無ければ、記録の始め方を出す |
| 　週の枠の使用率の推移 | 期間の中の週の枠の使用率を、収集元ごとに線でつなぐ。枠ごとに別の線にし、枠の始まり（リセットの時刻の 7 日前）が期間の中なら 0 から始める。リセットの時刻が 10 分以内の行は同じ枠とみなす。表は日ごとの最後の値 |
| 　トークン | `tokens` の日ごとの積み上げ棒グラフ（入力・出力・キャッシュ。キャッシュは `cacheCreation5m`・`cacheCreation1h`・`cacheRead` の合計）。今月の 1 日から今日までの合計と、前の月の 1 日から同じ日まで（前の月が短ければ月末まで）の合計を、入力・出力・キャッシュ・合計に分けて並べる。期間の合計・費用の見積もり・介入 1 回あたりと成果 1 件あたりのトークン数も出す。価格表に無いモデルの応答（`unpricedResponses`）があれば、費用に「以上」を付け、その件数を書く |
| 成果 | 期間のマージされた PR・そのうち手でマージした数・完了した項目・完了した自動実行の合計 |
| 読み方 | グラフの読み方の説明をまとめて置く。各節には、その節にだけ当てはまる例外と、データが無いときの始め方だけを書く |

上段の 2 つ目以降の節は参照用なので、見出しを左の列に置き、文字とグラフを小さくする。

### 施策の前後の比べ方

上段の 1 文は、施策ごとに、その前とあとの自走度を比べて作る。施策の日が週の途中なら、その週はどちらにも入れない。施策より前に終わった週と、施策の日以降に始まって終わった週（施策の日が月曜ならその週から）を、施策に近い順に 4 週まで使う。前の週は 1 つ前の施策の日から、あとの週は次の施策の日の前までに限る。介入が 0 件の週と、今日を含む週は使わない。使う週の `agentTurns.count` の合計を `interventions` の合計で割った値を、前とあとで並べる。

前とあとの両方の値がある施策のうち、最後のものを文にする。丸める前の値で、差が前の値の 10% に届けば「上がった」「下がった」と書き、届かなければ「ほぼ変わらない」と書く。値は小数第 1 位まで出し、そこまでで前とあとが同じになるときは第 2 位まで出す。それより新しい施策は、あとの週がまだ終わっていない、介入のある終わった週が無い、といった比べなかった理由を添える。比べられる施策が無ければその理由を書く。表示している週に施策が無ければ、直近の終わった週の自走度と、施策が 1 つも登録されていなければ設定の `initiatives` の書き方を、登録されていれば期間を長くすると比べられることを出す。

待ち時間の増減も、丸める前の値を同じ 10% で分け、届いたときだけ矢印を付けて強調の色で書く。届かなければ「ほぼ同じ」と書く。

「新規依頼・判断」以外の 4 つの区分を余計な介入とするのは、人がエージェントに仕事を渡すための介入ではなく、エージェントが自分で進められれば要らなかった介入だからである。`unclassified` と、設定で足した区分は、分母の介入には入るが、余計な介入には入らない。介入の絶対数は稼働の多い日と少ない日で大きく動くので、施策の効果は割合と自走度で比べる。

複数の日をまとめた待ち時間は、日ごとの中央値（90 パーセンタイル）を `wait.count` で重み付けした平均にする。日ごとのデータには待ち時間の一つひとつが残らないので、期間の本当の中央値は求められない。

`pricing.enabled` が `false` なら、画面には費用の数字（費用の見積もり、日ごとの費用）も、価格表に無いモデルの応答の注意書きも出さない。

自動化の進み具合の主指標は、GitHub でマージされた自分の PR だけを数える。資料作りや調査のように PR にならない仕事は入らないので、仕事の中身が PR の多い開発に寄った週は高く、資料や調査に寄った週は低く出る。`outcomes.github` の無い日（GitHub の収集元を有効にする前の日など）は、主指標の分子にも分母にも入れない。分母にだけ入れると、記録の無い日の分だけ値が低く出るからである。`outcomes.github` のある日が 1 日も無い週は主指標を「—」にして線を切り、PR が 0 件の週は、介入が 0 件でも 0 にする。手動でないマージの割合は、PR が 0 件の週は「—」にする。期間に `outcomes.github` のある日が 1 日も無ければ、主指標のグラフの代わりに記録の始め方を出す。

成果は、#5 の追加の収集元が日ごとのデータに書く `outcomes` から読む。期間に `outcomes` のある日が 1 日も無ければ、成果 1 件あたりのトークン数と成果の欄を出さない。「成果 1 件」は、`outcomes.github` のある日が 1 日でもあればマージされた PR（`github.mergedPrs`）、無ければ完了した項目（`orca.itemsCompleted`）とする。PR と項目を足すと、同じ仕事を 2 度数えることがあるからである。

## 設定ファイル

JSON で書き、`--config` で場所を渡す。渡さなければ `$XDG_CONFIG_HOME/kanten/config.json`（無ければ `~/.config/kanten/config.json`）を読み、それも無ければ初期値で動く。知らない項目があるとエラーで止まる。例は [config.example.json](../config.example.json) にある。

| 項目 | 初期値 | 意味 |
|---|---|---|
| `timezone` | システムのタイムゾーン | 日付と時刻の区切りに使う IANA のタイムゾーン名 |
| `dataDir` | `$XDG_DATA_HOME/kanten` | データの置き場所 |
| `since` | なし | この日（手元の日付）より前の出来事を残さない。判定は出来事の時刻で行い、ファイルの更新時刻では読み飛ばさない。重複の判定のため前日の出来事も残すが、前日の日ごとのデータは書かない。`--since` で上書きできる |
| `excludeProjects` | `[]` | 対象外にする作業ディレクトリのパターン。`*` は 1 階層、`**` は何階層でも当たる。ディレクトリに当たれば、その下も対象外になる。`~` はホームに置き換える |
| `awayThresholdMinutes` | `480` | これを超える待ち時間を離席とみなす |
| `pricing.enabled` | `true` | 費用を見積もるか。`false` なら価格表を取りに行かず、日ごとのデータに費用を書かず、画面に費用を出さない。定額のプランで使っていて、API の価格に換算した費用に意味が無いときに使う |
| `pricing.fetch` | `true` | LiteLLM の価格表を 1 日 1 回取りに行くか。`false` なら同梱の写しを使う |
| `claudeCode.projectsDirs` | 下を参照 | ログを読むディレクトリ。初期値は `CLAUDE_CONFIG_DIR`（カンマ区切り）の下の `projects`、無ければ `~/.config/claude/projects` と `~/.claude/projects` のうち存在するもの。並べたディレクトリが 1 つでも無ければ、ほかを読んだうえで終了コード 1 で終わる |
| `claudeCode.injectedPrompts` | `[]` | 差し込まれた指示とみなすルール。文字列は書き出し、`{"regex": "..."}` は正規表現で当てる。行頭の空白は除いてから当てる |
| `claudeCode.useDefaultInjectedPrompts` | `true` | 同梱のルール（Orca の指示）も使うか |
| `claudeCode.ignoredPrefixes` | `[]` | `origin` の無い行のうち、Claude Code が足した文とみなす書き出し。同梱の一覧に足す |
| `claudeCode.countSdkPrompts` | `false` | SDK 経由の指示（`promptSource: "sdk"`）を人のメッセージとして数えるか |
| `classify.categories` | `{}` | 区分ごとに足すキーワード。上の「介入の分類」を参照 |
| `classify.workTypes` | `{}` | 仕事の種類ごとに足すワークスペース名のパターンとキーワード |
| `initiatives` | `[]` | 施策の一覧。`{"date": "YYYY-MM-DD", "name": "..."}` を並べる。画面のグラフのその日に縦線を引く |
| `web.host` | `127.0.0.1` | `kanten serve` が待ち受けるアドレス。`--host` で上書きできる |
| `web.port` | `8787` | `kanten serve` が待ち受けるポート。`--port` で上書きできる |
| `web.lateNightHours` | `{"from": 22, "to": 3}` | 画面で深夜とみなす時刻。`from` 時から `to` 時の前まで（0〜23 の整数）。`from` が `to` より大きければ日をまたぐ。時刻は日ごとのデータと同じ `timezone` で数える |
| `web.lowDayInterventions` | `5` | 介入がこの件数より少ない日を、割合のグラフで薄く表示する |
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

ログの読み方や数え方に関わる項目（`pricing.fetch`・`dataDir`・`initiatives`・`web`・`github`・`orca` 以外のすべて。`pricing.enabled` も含む）を変えると、次の実行で全部のログを読み直す。そのとき警告を 1 行出す。読み直しでは `events/` と `daily/` と `limits/codex/` を作り直すが、`outcomes/` と `limits/claude-code/` は消さず、成果だけがある日の日ごとのデータも作り直す。Orca の過去の状態は後から読めないからである。`github.enabled` か `orca.enabled` を変えると、成果のある日の日ごとのデータを全部作り直し、`outcomes` の欄を今有効な収集元だけにする。`github.repos` か `github.excludeRepos` を変えると、すでに書いた PR は今の設定で数え直し、次の検索は 1 回目と同じ日から始める。

## 終了コード

| コード | 意味 |
|---|---|
| 0 | 終わった |
| 1 | 収集元が 1 つ以上失敗した。読めないファイルやディレクトリがあった、設定で指定したログのディレクトリが無い、`gh` や `orca` がエラーを返した、など。ほかの収集元の結果は書いてある。読めないサブディレクトリがあっても、その隣のファイルは読む。どの収集元がなぜ失敗したかは、標準エラー（`kanten: error: <収集元>: ...`）と `state.json` の `lastRun.sources` にある |
| 2 | 引数か設定ファイルが正しくない |

JSON として読めない行は飛ばし、数を警告に出す。書きかけの最終行（改行で終わっていない行）は、次の実行で読む。
