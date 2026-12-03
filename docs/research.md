# 調査と設計

調べた日：2026-11-30。Claude Code 2.1.3xx 系と Codex CLI 0.164 系のログを、本文を読まずにキーと種類だけで集計して調べた。ログの形はバージョンで変わるので、下に書いた形はこの時点のものである。

## 結論

- 介入（人の割り込み）の内訳や、エージェントが人を待った時間を測り、施策の前後で比べる OSS は見つからなかった。トークンと費用の集計は ccusage が広く使われているので、その読み方と重複の除き方にそろえる。
- Claude Code のログでは、人が打ったメッセージを `origin.kind == "human"` で見分けられる。ただし自動化ツールが差し込んだ指示も同じ印で記録されるので、それを除くルールを設定で足せるようにする。
- トークンは、アシスタントの行を `message.id` と `requestId` の組で 1 つにまとめてから数える。Claude Code は 1 回の応答を、中身のブロックごとに別の行として同じ `usage` を付けて書くからだ。
- 費用は LiteLLM の価格表から見積もる。ccusage も同じ表を使う。
- 道具は pnpm・Biome・TypeScript（型検査だけ）・Node の組み込みテスト（`node:test`）にした。ソースは Node 24 の型の除去でそのまま動かし、ビルドの手順を置かない。

## 1. 既存のツール

### 利用量の集計：ccusage

[ccusage](https://github.com/ccusage/ccusage)（MIT）は、Claude Code・Codex などのローカルのログを読み、日ごと・セッションごとのトークン数と費用を出す CLI である。今は Rust で書き直されていて、TypeScript のライブラリとしては取り込めない。そのため、読み方と表は参考にし、コードは自分で書く。

流用するのは次の 3 つである。

- ログの置き場所：`~/.claude/projects/` と `~/.config/claude/projects/` の両方を読み、`CLAUDE_CONFIG_DIR` で上書きできる。`projects/` の下は再帰的に読む。サブエージェントのログが `<プロジェクト>/<セッション ID>/subagents/` の下にあるからだ。
- 重複の除き方：`message.id` と `requestId` が同じ行は 1 つにまとめる。サイドチェーン（`isSidechain: true`）のログは、親の会話を同じ `message.id`・別の `requestId` で書き直すことがある（ccusage の Issue #913）。親の行が残っていれば、書き直された側を捨てる。`requestId` が無い古い行は、`message.id`・セッション ID・時刻の組でまとめる。
- 価格表：LiteLLM の `model_prices_and_context_window.json` を使う。ccusage はこれを取得して手元に置き、取れないときは同梱した写しを使う。kanten も同じ形にする。

### 時間と介入を測るもの

README と公開の資料で確かめた範囲では、次のものがある。どれも中のコードまでは読んでいない。

- [claude-code-stats](https://pypi.org/project/claude-code-stats/)（Python）：メッセージの間隔を待ちとみなし、15 分を超える間隔は除いて作業時間を出す。
- [cctime](https://www.npmjs.com/package/@every-env/cctime)・[cc-session-stats](https://www.npmjs.com/package/@yurukusa/cc-session-stats)（npm）：人のメッセージから返事までの時間や、使った時間の合計を出す。
- [claude-analytics](https://www.mintlify.com/1shanpanta/claude-analytics/reference/data-model)：セッションのデータに `user_interruptions` の欄がある。数え方は資料に書かれていない。
- [sniffly](https://github.com/chiphuyen/sniffly)・[claude-session-dashboard](https://github.com/dlupiak/claude-session-dashboard)・[Noctrace](https://nyktora.github.io/noctrace/)：ログを読むダッシュボード。トークン、ツールの呼び出し、エラーが中心である。
- [SyFI TraceLab](https://tracelab.cs.washington.edu/exp/human_in_the_loop/human_input_wait)：研究のための分析。セッションの中で、直前の出来事から人のメッセージまでの間隔を「人の入力待ち」と定義している。待ちの大半は 1 時間を超える長い間隔に集まる、と報告している。

どれも次の点を扱っていない。kanten はここを作る。

- 自動化ツール（Orca など）が差し込んだ指示を、人のメッセージから除くこと
- 介入を内訳（新規依頼・判断、操作、OK だけの返事、差し戻し、状況確認）に分けること
- 施策を始めた日を置き、前後の週で比べること
- GitHub のマージ数などの成果と、介入やトークンを並べること

Claude Code には公式の OpenTelemetry による計測（環境変数 `CLAUDE_CODE_ENABLE_TELEMETRY`）もある。これはセッション数・トークン・費用・操作時間を送るもので、受け手のサーバーを別に立てる必要がある。過去のログには使えない。kanten は手元にすでにあるログを読む方針にする。

## 2. Claude Code のセッションログ

### 置き場所

`~/.claude/projects/<作業ディレクトリを変換した名前>/<セッション ID>.jsonl` に、1 行 1 レコードの JSON で書かれる。ディレクトリ名は作業ディレクトリの `/` と `.` を `-` に置き換えたもので、元のパスには戻せない。プロジェクトは各行の `cwd` から決める。

サブエージェントのログは `<セッション ID>/subagents/agent-<ID>.jsonl` にある。各行に `isSidechain: true` と `agentId` が付く。同じディレクトリの `tool-results/` には、大きなツールの出力が別のファイルとして置かれる。

### レコードの種類

`type` で分ける。kanten が読むのは `user`・`assistant`・`system` の 3 つで、ほかは読み飛ばす。

| `type` | 中身 | kanten での扱い |
|---|---|---|
| `user` | 人のメッセージ、ツールの結果、自動の通知など | 下の表で分ける |
| `assistant` | モデルの応答。中身のブロック 1 つにつき 1 行 | トークン、ターンの区切り |
| `system` | `subtype` で分かれる（`turn_duration`・`compact_boundary`・`stop_hook_summary`・`away_summary` など） | `turn_duration` だけ使う |
| そのほか | `attachment`・`file-history-snapshot`・`ai-title`・`custom-title`・`permission-mode`・`queue-operation` など | 使わない |

共通の欄は、`uuid`・`parentUuid`・`sessionId`・`timestamp`（ISO8601、UTC）・`cwd`・`gitBranch`・`version`・`entrypoint`（`cli`・`sdk-cli`、Orca から起動したときは `orca`）・`isSidechain` である。

### `user` の行の見分け方

上から順に当てはめ、最初に当たったものにする。

| 見分け方 | 種類 | 介入に数えるか |
|---|---|---|
| `message.content` が配列で、`type: "tool_result"` を含む。`toolUseResult` の欄がある | ツールの結果 | 数えない |
| `isCompactSummary: true` | コンテキストを圧縮したときの要約 | 数えない |
| `isSidechain: true` | サブエージェントへの指示。親のエージェントが書いたもの | 数えない |
| `isMeta: true` | 注意書き、読み込んだスキルの本文、ほかのセッションからの伝言（`origin.kind: "peer"`）など | 数えない |
| `origin.kind` が `task-notification`（`promptSource: "system"`） | バックグラウンドの作業が終わった通知 | 数えない |
| `origin.kind` が `peer` | ほかのセッションからの伝言 | 数えない |
| `promptSource: "sdk"` | SDK 経由で渡された指示。Orca のチャットなど | 数えない（設定で数えることもできる） |
| `origin.kind: "human"` | 人が打ったメッセージ。`promptSource` は `typed`・`suggestion_accepted`（候補を採用）・`queued`（実行中に打って待たせた）のどれか。古い行では `promptSource` が無い | 数える。ただし下の「差し込まれた指示」を除く |
| `message.content` が配列で、`text` が `[Request interrupted by user` で始まる | 人が実行を止めた印 | 介入の印として別に数える |
| `origin` が無い文字列の行 | 古いバージョンの人のメッセージ、スラッシュコマンドの展開（`<command-name>`・`<command-message>`）、コマンドの出力（`<local-command-stdout>`）、人が `!` で打ったシェルのコマンド（`<bash-input>`・`<bash-stdout>`）、圧縮の後の続き（`This session is being continued`）など | 本文の書き出しで分ける |

`origin` と `promptSource` は新しいバージョンで加わった欄だが、新しいバージョンでも `origin` の無い行が残っている。`origin` の無い文字列の行は、書き出しで次のように分ける。

- `<bash-input>`：人がシェルのコマンドを打った。介入に数える
- `<command-name>`：人がスラッシュコマンドを打った。介入に数える
- `<command-message>`・`<local-command-`・`<bash-stdout>`・`Caveat:`・`This session is being continued`・そのほか `<` で始まるタグ：Claude Code が足した文。数えない。`<command-message>` で始まる行は、`claude -p` などで起動時に渡したスラッシュコマンドに多い（`entrypoint` が `sdk-cli`）
- それ以外：古いバージョンの人のメッセージとして数える

書き出しの一覧は設定で足せるようにする。新しいバージョンで見分けの印が増えたら、作り物のログをテストに足して追いかける。

差し込まれた指示：自動化ツールがエージェントに渡す指示は、人が打った文と同じ `typed` で記録されることがある。たとえば Orca のオーケストレーションは、端末に文を打ち込む形で指示を渡す。文の書き出しで見分けるしかないので、除くルール（書き出しの文字列か正規表現）を設定ファイルに書けるようにする。よく使われるツールの分は初期値として同梱する。

### `assistant` の行とトークン

1 回の API の応答は、中身のブロック（`thinking`・`text`・`tool_use`）ごとに別の行になる。どの行にも同じ `message.id`・`requestId`・`message.usage` が付く。そのため、行ごとに足すと数倍に数えてしまう。`message.id` と `requestId` の組で 1 つにまとめる。

`message.usage` の欄は次のとおりである。

- `input_tokens`：キャッシュを使わなかった入力
- `cache_creation_input_tokens`：キャッシュに書いた入力。内訳が `cache_creation.ephemeral_5m_input_tokens` と `ephemeral_1h_input_tokens` にあり、単価が違う
- `cache_read_input_tokens`：キャッシュから読んだ入力
- `output_tokens`：出力
- `server_tool_use`：Web 検索などのサーバー側のツールの回数
- `speed`・`service_tier`：単価に響く区分
- `iterations`：アドバイザーのような別モデルの呼び出し。ccusage はこれを別モデルの分として数える

`message.model` でモデルが分かる。`<synthetic>` は API を呼んでいない行なので、トークンに数えない。

`message.stop_reason` が `end_turn` の行は、エージェントが返事を終えて人に順番を返したことを表す。`tool_use` はターンの途中である。

### `system` の行

`subtype: "turn_duration"` の行は、1 回の依頼に対するエージェントの作業時間（`durationMs`）と、その間のメッセージの数（`messageCount`）を持つ。自走の長さの手がかりに使う。

## 3. Codex のセッションログ

### 置き場所

`~/.codex/sessions/<年>/<月>/<日>/rollout-<開始時刻>-<スレッド ID>.jsonl` に、1 行 1 レコードで書かれる。`~/.codex` は環境変数 `CODEX_HOME` で変えられる。古いセッションは `~/.codex/archived_sessions/` に移ることがある。`~/.codex/history.jsonl` は打った文の履歴で、本文しか無いので使わない。

### レコードの形

各行は `{ timestamp, type, payload }` で、`ordinal`（行の通し番号）と `metadata` が付くことがある。

| `type` | `payload.type` など | 中身 |
|---|---|---|
| `session_meta` | — | スレッド ID、`cwd`、`originator`（`codex-tui`・`codex_exec` など）、`source`（`cli`・`exec`・`vscode`）、`cli_version`、`git` |
| `turn_context` | — | ターンごとの `model`・`cwd`・`effort` |
| `event_msg` | `task_started` | ターンの開始。`turn_attribution.turn_trigger` が `user` なら人の入力で始まったターン。`codex exec` から始まったターンは `exec` になる。欄が無い行もある |
| `event_msg` | `task_complete` | ターンの終わり。`duration_ms` |
| `event_msg` | `token_count` | `info.total_token_usage`（スレッドの累計）と `info.last_token_usage`（直前の応答） |
| `event_msg` | `item_completed` | `item.type` が `UserMessage`・`AgentMessage`・`Reasoning`・`CommandExecution`・`McpToolCall` など |
| `token_usage_record` | — | 応答ごとの `usage`、ターンの累計 `turn_token_usage`、スレッドの累計 `thread_token_usage` |
| `response_item` | `message`（`role` が `user`・`assistant`・`developer`）、`reasoning`、`custom_tool_call` など | モデルに渡した・返った中身 |

トークンの欄は `input_tokens`・`cached_input_tokens`・`cache_write_input_tokens`・`output_tokens`・`reasoning_output_tokens`・`total_tokens` である。`cached_input_tokens` は `input_tokens` の内数で、`reasoning_output_tokens` は `output_tokens` の内数である。#5 で作者の手元のログ（Codex CLI 0.164 系）を、本文を読まずに数の関係だけで確かめた。`token_usage_record` の `usage` と `token_count` の `last_token_usage`・`total_token_usage` のどの行でも、`total_tokens` は `input_tokens + output_tokens` と一致し、`cached_input_tokens` が `input_tokens` を、`reasoning_output_tokens` が `output_tokens` を超える行は無かった。OpenAI の API の `usage` も同じ数え方（`prompt_tokens_details.cached_tokens` が内数）である。`cache_write_input_tokens` はどの行でも 0 だったので、内数かどうかは確かめられていない。kanten は内数とみなす。

`token_usage_record` は API の応答 1 回ごとに 1 行あり、`response_id` を持つ。`token_count` は同じ応答の後に、スレッドの累計と直前の応答の分を書く。同じ累計の行が続くこともある。kanten は `token_usage_record` を数え、それが無い古いファイルでは `token_count` の `last_token_usage` を、累計が変わった行だけ数える。

人のメッセージは、`response_item` の `role: "user"` からは数えない。そこには `<environment_context>` や AGENTS.md の中身のような、Codex が自分で足した文も入るからだ。`task_started` の `turn_trigger` か、`item_completed` の `UserMessage` で数える。kanten は `turn_trigger` で人のターンを決め、`UserMessage` の本文を差し込まれた指示のルールに当てる。`UserMessage` は同じ `turn_id` の `task_started` の直後に来る。古いバージョンでは `event_msg` の `user_message`・`agent_message` で記録されていたと言われるが、作者の手元にその形のログは無く、確かめられていない。kanten は古い形の `user_message` を読まない。

## 4. 設計

### データの流れ

```
収集元（Claude Code・Codex・GitHub・Orca）
  → 正規化した出来事（本文なし）
  → 日ごとの集計
  → 日ごとの JSON ファイル
  → Web 画面
```

収集元は、ログやコマンドの出力を読み、本文を持たない「出来事」の列に直す。本文はメモリの中で分類に使うだけで、出来事にもファイルにも残さない。

出来事は次の種類にする。

- 人のメッセージ：時刻、セッション、プロジェクト、内訳の区分、差し込まれた指示として除いたか
- エージェントの返事の終わり：時刻、セッション
- API の応答：時刻、セッション、プロジェクト、モデル、トークンの内訳
- 中断：人が実行を止めた時刻

### 測るものの定義

- 介入：人のメッセージの数。差し込まれた指示と、対象外のプロジェクトは除く。実行の中断は別の数として持つ。
- 待ち時間：同じセッションで、エージェントの返事の終わり（`stop_reason: "end_turn"`）から人の次のメッセージまで。人が席を外していた時間も含むので、平均ではなく中央値と 90 パーセンタイルを出す。設定した上限（初期値 8 時間）を超える間隔は「離席」として別に数え、待ち時間から外す。
- 自走：作業時間（`turn_duration`）のうち、自動で始まったセッションの割合。定義は [data.md](data.md#自走度) にある。
- トークンと費用：重複を除いた API の応答のトークンを、日・プロジェクト・モデルごとに足す。費用は見積もりとして出す。
- 日付：設定したタイムゾーンで区切る。ログの時刻は UTC なので、日付は手元のタイムゾーンに直してから決める。

### 増分の読み込み

ファイルごとに、読み終えたバイト位置、大きさ、更新時刻を状態ファイルに残す。次は続きから読む。ファイルが前より小さくなっていたら、最初から読み直す。出来事には冪等な ID（行の `uuid`、API の応答は `message.id` と `requestId` の組）を付け、何度読んでも重複しないようにする。待ち時間を測るための「最後の返事の終わりの時刻」も、ファイルごとに状態ファイルに残す。

出来事は UTC の日付ごとのファイルに追記し、新しい出来事があった日だけ日ごとのデータを作り直す。数え方に関わる設定が変わったら、保存済みの出来事から全部の日を作り直す。ログは読み直さない。形は [data.md](data.md) に書いた。activity-weaver の収集の作り（収集元ごとに位置を持ち、1 つが失敗してもほかは進む）を引き継ぐ。

### 出力

日ごとの JSON ファイル（`<データの置き場所>/daily/YYYY-MM-DD.json`）にする。1 日の量は小さく、画面からそのまま読め、差分も見やすい。SQLite は、ネイティブのモジュール（better-sqlite3）を入れる手間がかかる。Node の組み込みの `node:sqlite` は、Node 24 ではまだ開発中の扱い（Stability 1）である。量が増えて困ったら移す。

### 設定ファイル

JSON で書き、`--config` で場所を渡す。渡さなければ `$XDG_CONFIG_HOME/kanten/config.json`（無ければ `~/.config/kanten/config.json`）を読む。リポジトリには例（作り物の値）だけを置く。書く項目は次のとおりである。

- タイムゾーン
- 対象外にするプロジェクト（`cwd` のパターン）
- 差し込まれた指示を見分けるルール
- 内訳の分類のキーワード（同梱の初期値に足す・上書きする）
- 施策の日付と名前
- 追加の収集元（GitHub・Orca・Codex）を有効にするか
- 離席とみなす間隔の上限
- 価格表を取りに行くか（行かないなら同梱の写しを使う）

### 失敗の扱い

収集元が 1 つでも失敗したら、0 以外の終了コードで終わり、どの収集元がなぜ失敗したかを出力と状態ファイルに書く。ほかの収集元の結果は書く。activity-weaver は収集元の失敗を exit 0 で飲み込むので、失敗が長く気づかれないことがあった。その作りは引き継がない。

### ネットワークへの接続

既定で外に出るのは、価格表の取得だけである。設定で切れるようにし、切ったときは同梱の写しを使う。

追加の収集元を有効にしたときは、その収集元が外に問い合わせる。GitHub の収集元は `gh` で GitHub の API に問い合わせ、自分の PR の一覧やチェックの結果を読む。送るのは検索の条件（ユーザー名・リポジトリ・期間）と、チェックの結果を読む PR のリポジトリとコミットの SHA だけである。Orca と Codex の収集元は、手元のコマンドとファイルを読むだけで外に出ない。

ログの本文や集計の結果は、どこにも送らない。

### 追加の収集元：GitHub と Orca

GitHub と Orca は、ログではなくコマンドの答えから成果を読む。ログと違って読み直せないもの（Orca の過去の状態）があるので、出来事とは別の `outcomes/` に置き、日ごとのデータの作り直しでは消さない。決まりの細部は [data.md](data.md) に書いた。

- GitHub：`gh api graphql` の検索で、自分が作者か担当のマージ済みの PR を読む。手でマージしたかは、マージした人が `User` か、自動マージやマージキューの記録（`AUTO_MERGE_ENABLED_EVENT`・`ADDED_TO_MERGE_QUEUE_EVENT`）が無いかで決める。チェックが通った時刻は GitHub Actions の実行（`actions/runs?head_sha=`）から取る。activity-weaver の調査で、fine-grained の PAT では Checks API と commit status が 403 になり、Actions の実行は読めたからである。Actions 以外のチェック（外部の CI など）は見ていない。
- Orca：`orca worktree list --json` のワークスペースを「項目」とし、ボードの状態（初期値は `todo`・`in-progress`・`in-review`・`completed`）を数える。`orca automations runs --json` で自動実行の状態を数える。Orca は状態が変わった時刻を返さないので、実行のたびの差分で完了を数える。完了の日付は、そのワークスペースの最後の操作の時刻で代える。フォルダーのワークスペースは `worktree list` に出ないので数えていない。

### ディレクトリの構成

```
src/
  cli.ts              コマンドの入口
  collect.ts          読み込み・出来事の保存・日ごとのデータの書き出しの流れ（#3）
  config.ts           設定ファイルの読み込みと検証（#3）
  events.ts           正規化した出来事の型（#3）
  sources/
    jsonl.ts          JSONL のログを前回の続きから読む共通の部分
    command.ts        gh・orca を実行する部分。テストでは作り物に差し替える（#5）
    claude-code/      Claude Code のログの読み込み（#3）
    codex/            Codex のログの読み込み（#5）
    github/  orca/    追加の収集元（#5）
  classify/           介入の内訳の分類。口は #3、中身は #4
  aggregate/          日ごとの集計（#3）
  pricing/            価格表の取得と費用の見積もり（#3）
  web/                画面のデータの読み込み・HTML の組み立て・待ち受け（#6）
test/
  fixtures/           作り物のログ
  *.test.ts
docs/
  research.md         この文書
```

Web 画面（#6）は、当初は依存が大きく違うと見込み、pnpm のワークスペースで別のパッケージにするつもりだった。実際には、サーバーが HTML と CSS を組み立てるだけで足り、依存もビルドも要らなかったので、`src/web/` に置いて 1 つのパッケージのままにした。理由は [data.md の「画面」](data.md#画面) に書いた。

### activity-weaver から流用するもの

- 収集の作り：収集元ごとに読み込み位置を持ち、1 つの失敗がほかを止めない。レコードの ID を冪等にする。収集元は Claude Code のようなファイルの読み込みが中心で数も少ないので、JSON の DSL までは持ち込まない。
- 時刻の持ち方：UTC の ISO8601 と、手元のタイムゾーンの日付を両方持つ。
- 毎日の更新を systemd の user timer で動かし、終了コードと「書くはずのファイルができたか」で成否を判定する形（#7）。
- 画面の LAN への公開を Caddy の設定 1 つで行う形（#7）。

失敗を飲み込む作りと、人が画面を開いて承認する前提の流れは引き継がない。

## 5. 道具の選定

| 役割 | 選んだもの | 理由 |
|---|---|---|
| 実行環境 | Node 24 以上 | 型の除去（type stripping）が既定で有効なので、`.ts` をビルドせずにそのまま動かせる。activity-weaver も Node 24 である |
| パッケージマネージャ | pnpm（`packageManager` で版を固定し、Corepack で使う） | activity-weaver と同じ。依存の扱いが厳しく、宣言していない依存を読めない。`minimumReleaseAge` で公開から 7 日たっていない版を入れないようにでき、乗っ取られたパッケージを入れる危険を減らせる |
| lint と整形 | Biome | 1 つの道具で lint と整形ができ、設定が 1 ファイルで済む。activity-weaver と同じ設定にそろえた。Markdown は、表の桁をそろえる整形で差分が大きくなるので対象から外した。ESLint と Prettier の組み合わせは、依存と設定が増える |
| 型検査 | TypeScript（`tsc`、出力なし） | 実行は Node がするので、型検査だけに使う。`erasableSyntaxOnly` を有効にし、Node が除けない構文（`enum`・`namespace`・コンストラクタの引数のプロパティ）を使えないようにした |
| テスト | Node の組み込み（`node --test`、`node:assert/strict`） | 依存が要らず、本番と同じ Node でそのまま `.ts` を動かせる。Vitest は使い勝手がよいが、依存と変換の層が増える。#6 の画面はサーバーで HTML を組み立てるので、DOM を使わずに文字列で試せた |
| CI | GitHub Actions | PR と `main` への push で lint・型検査・テストを流す。使う Action はコミットの SHA で固定し、トークンの権限は読み取りだけにした |

Node の型の除去には制約がある。import のパスに `.ts` を付ける（`tsconfig.json` の `allowImportingTsExtensions`）、型だけの import には `import type` を使う（`verbatimModuleSyntax`）。

npm のパッケージとして公開するときは、Node は `node_modules` の中の `.ts` の型を除かないので、ビルドの手順が要る。公開するかは、まだ決めていない。今は clone して `pnpm install` して使う形にする。

## 6. 決まっていないこと

- Codex の `cache_write_input_tokens` が `input_tokens` の内数か。手元のログでは常に 0 だった。`cached_input_tokens` が内数であることは #5 で確かめた
- Codex の古いバージョンのログの形（`event_msg` の `user_message`）。手元に無く、確かめられていない
- Codex の介入の内訳の分類。分類器の口（`ClassifyInput.source`）が今は `claude-code` だけなので、#4 の後で Codex の本文も渡す
- Codex の費用。同梱と取得する価格表を Claude のモデルに絞っているので、Codex の応答は価格表に無いものとして数える
- Orca の `worktree create --prompt` で子のエージェントに渡した最初の指示は、人が打った文と同じ `origin.kind: "human"`・`typed` で記録される。書き出しが決まっていないので、同梱のルールでは除けない。使う人が設定のルールで足す

離席とみなす間隔の上限の初期値は 8 時間にした。#3 で作者の環境の分布を見たところ、待ち時間は数分のものが大半で、長いほうに裾が伸びていた。8 時間を超えるのは主に夜をまたぐ間隔と推定し、それより短い間隔は、人がほかの仕事をしていてエージェントが待っていた時間として残す。分布の数字はコミットしていない。
- npm のパッケージとして公開するか
