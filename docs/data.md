# データの形と差し込み口

`kanten collect` が書くファイルの形と、介入の分類のしかた、後から足す機能（#5 の追加の収集元、#6 の画面）が使う口を書く。設計の理由は [research.md](research.md) にある。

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
| `byCategory` | 介入の内訳。分類器が返した区分ごとの数。区分は下の「介入の分類」にある |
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
| `intervention` | 人のメッセージ。`kind`（`message`・`command`・`shell`）、`category`、`workType`（セッションの仕事の種類）、`waitMs`（前に返事の終わりが無ければ `null`） |
| `injected` | 差し込まれた指示 |
| `interrupt` | 人が実行を止めた |
| `response` | API の応答。`messageId`・`requestId`・`model`・`sidechain`・`speed`・`usage` |
| `turn` | `turn_duration` の行。`durationMs` |

#5 で Codex などの収集元を足すときは、同じ出来事に直して同じファイルに追記する。`id` には収集元ごとの接頭辞を付け、ほかの収集元の ID とぶつからないようにする。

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

サーバーはリクエストのたびに `daily/` を読み直すので、`collect` が書いた結果は再読み込みで画面に出る。HTML と CSS はサーバーが組み立て、JavaScript も外部のファイル（CDN のライブラリやフォント）も使わない。Content-Security-Policy でスクリプトとほかのオリジンへの接続を禁じている。グラフは CSS の grid と flex で描くので、スマホの幅でも文字が縮まない。グラフの数字は、各グラフの下の「数字で見る」に表で出す。

返すのは次の 3 つだけである。

| パス | 中身 |
|---|---|
| `/` | 画面。`?days=14`・`28`・`90`・`all` で期間を選ぶ。初期値は 28 日 |
| `/healthz` | `ok` を返す。動いているかの確認に使う |
| それ以外 | 404 |

画面には上から次のものを出す。日付は設定のタイムゾーンの今日で区切る。今日より後の日付のファイルは読まない。JSON として読めないファイルや、画面が使う欄の欠けたファイルは表示に使わず、画面の先頭に「読めなかったファイル」として並べる。

| 部分 | 中身 |
|---|---|
| 上段の数字 | 直近 7 日（今日を含む）と、その前の 7 日を比べる。1 日の介入数（7 日の介入の合計 ÷ 7）、待ち時間の中央値、介入 1 回あたりの成果、新規依頼・判断（`request`）の割合。7 日のうち日ごとのデータが 1 日も無ければ「—」にする |
| 介入の内訳 | `byCategory` の日ごとの積み上げ棒グラフ。区分の色は区分ごとに決めてあり、出ている区分の数で変わらない。施策の日に縦線と番号を引き、番号と名前をグラフの下に並べる |
| 仕事の種類 | `byWorkType` の種類ごとの介入数・割合・差し戻しの数（`byCategory.pushback`）・差し戻しの割合と、内訳の帯 |
| 曜日 × 時刻 | `byHour` を日付の曜日ごとに足したヒートマップ |
| プロジェクト | `projects` の作業ディレクトリごとの介入数・待ち時間の中央値と 90 パーセンタイル・離席の数・トークン・費用。待ち時間の中央値の長い順に 25 件まで出す。価格表に無いモデルの応答があったプロジェクトの費用には「以上」を付ける |
| トークン | `tokens.total` の日ごとの棒グラフと、期間の合計・費用の見積もり・介入 1 回あたりと成果 1 件あたりのトークン数。価格表に無いモデルの応答（`unpricedResponses`）があれば、費用に「以上」を付け、その件数を書く |
| 成果 | 期間のマージされた PR・そのうち手でマージした数・完了した項目・完了した自動実行の合計 |

複数の日をまとめた待ち時間は、日ごとの中央値（90 パーセンタイル）を `wait.count` で重み付けした平均にする。日ごとのデータには待ち時間の一つひとつが残らないので、期間の本当の中央値は求められない。

成果は、#5 の追加の収集元が日ごとのデータに書く `outcomes` から読む。期間に `outcomes` のある日が 1 日も無ければ、上段の成果の数字、成果 1 件あたりのトークン数、成果の欄を出さない。「成果 1 件」は、`outcomes.github` のある日が 1 日でもあればマージされた PR（`github.mergedPrs`）、無ければ完了した項目（`orca.itemsCompleted`）とする。PR と項目を足すと、同じ仕事を 2 度数えることがあるからである。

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
| `classify.categories` | `{}` | 区分ごとに足すキーワード。上の「介入の分類」を参照 |
| `classify.workTypes` | `{}` | 仕事の種類ごとに足すワークスペース名のパターンとキーワード |
| `initiatives` | `[]` | 施策の一覧。`{"date": "YYYY-MM-DD", "name": "..."}` を並べる。画面のグラフのその日に縦線を引く |
| `web.host` | `127.0.0.1` | `kanten serve` が待ち受けるアドレス。`--host` で上書きできる |
| `web.port` | `8787` | `kanten serve` が待ち受けるポート。`--port` で上書きできる |

ログの読み方や数え方に関わる項目（`pricing`・`dataDir`・`initiatives`・`web` 以外のすべて）を変えると、次の実行で全部のログを読み直す。そのとき警告を 1 行出す。

## 終了コード

| コード | 意味 |
|---|---|
| 0 | 終わった |
| 1 | 読めないファイルやディレクトリがあった。設定で指定したログのディレクトリが無いときも含む。読めないサブディレクトリがあっても、その隣のファイルは読む。読めた分の結果は書いてある。何が読めなかったかは標準エラーと `state.json` の `lastRun` にある |
| 2 | 引数か設定ファイルが正しくない |

JSON として読めない行は飛ばし、数を警告に出す。書きかけの最終行（改行で終わっていない行）は、次の実行で読む。
