# kanten

Claude Code などのコーディングエージェントに仕事を任せているとき、人がどれだけ割り込んでいるか（介入）と、エージェントが人をどれだけ待っているかを測る。トークンの量と、プランの利用上限の使用率、費用の見積もりも並べて出す。エージェントを人の監督なしで長く走らせるための施策が効いているかを、数字で確かめるための道具である。

今は Claude Code のログと、有効にした追加の収集元（Codex・GitHub・Orca）から日ごとのデータを作り、介入の内訳と仕事の種類をキーワードで分け、Web 画面で見るところまでできている。設計は [docs/research.md](docs/research.md)、出力の形は [docs/data.md](docs/data.md) にある。

## 測るもの

- 介入：人が打ったメッセージの数と内訳（新規依頼・判断、操作、OK だけの返事、差し戻し、状況確認）、仕事の種類（開発・資料・調査・障害対応・議論・小さな質問）ごとの数、時間帯の分布
- 待ち時間：エージェントの最後の返事から、人の次のメッセージまで
- 自走：エージェントの作業時間のうち、人ではなく自動化ツールが始めたセッションの割合（自走度）。bot のセッションは分けて数え、自走度に入れない
- 余計な介入の割合：新規依頼・判断以外の介入（操作・OK だけの返事・差し戻し・状況確認）が介入に占める割合
- 成果：マージされた PR、完了した項目など（追加の収集元から）
- トークン：週ごとの、人が始めた・自動・bot の内訳（キャッシュの読み込みを除く）。日ごと・プロジェクトごとのトークン数（入力・出力・キャッシュ）と、今月の合計と前の月の同じ日までの合計。費用の見積もりは設定で消せる
- プランの利用上限：Claude Code と Codex の、週の枠と 5 時間の枠の使用率とリセットの時刻、週の枠の使用率の推移

自動化ツールがエージェントに差し込んだ指示は、人のメッセージとして数えない。見分けるルールは設定ファイルで足せる。

## プライバシーの方針

- データは自分のマシンの中だけに置く。ログも集計の結果も、どこにも送らない
- 出力にはメッセージの本文を残さない。残すのは件数・分類・時刻・トークン数だけである
- 既定で外に出るのは、費用の見積もりに使う価格表（LiteLLM の公開の JSON）の取得だけである。`pricing.fetch` を `false` にすると取得を止めて同梱の写しを使い、`pricing.enabled` を `false` にすると費用の見積もりそのものを止める
- プランの利用上限は、使用率とリセットの時刻だけを残す。statusLine の入力にある作業ディレクトリやトランスクリプトのパスは残さない
- 追加の収集元の GitHub を有効にしたときだけ、`gh` で GitHub の API に自分の PR の一覧と、その PR の GitHub Actions の結果を問い合わせる
- 対象外にするプロジェクトは設定ファイルで指定できる
- テストのデータは作り物だけを使う

## 使い方

Node 24 以上と pnpm が要る。pnpm は Corepack で入れられる（`corepack enable`）。このリポジトリを clone し、その中で次を実行する。

```sh
pnpm install
pnpm kanten --help
pnpm kanten collect --since 2026-11-01
```

`collect` は Claude Code のログ（`~/.claude/projects` など）を前回の続きから読み、日ごとのデータを `~/.local/share/kanten/daily/` に書く。最初の 1 回は全部を読むので時間がかかる。

```sh
pnpm kanten serve
```

`serve` は日ごとのデータを表示する画面を `http://127.0.0.1:8787/` で開く。待ち受けるアドレスとポートは設定の `web` か `--host`・`--port` で変えられる。画面は JavaScript も外部のファイルも読まず、サーバーが組み立てた HTML だけで表示する。上段には、自動化の進み具合として、施策のあとに自走度（エージェントの作業時間のうち、自動で始まったセッションの割合）が上がったかを 1 文で書き、介入 100 回あたりのマージされた PR、自走度、始めた人で分けたトークンの週ごとの推移を出す。直近 7 日の待ち時間の中央値も上段に並べる。マージされた PR のうち、人が手でマージしなかったものの割合も添える。PR は GitHub の収集元を有効にしたときだけ数え、資料作りや調査のように PR にならない仕事は入らない。その下に、余計な介入の割合と深夜の介入の割合の日ごとの推移を出す。介入の数は仕事の多い日と少ない日で大きく動くので、どれも割合で比べる。施策の日付と名前を設定の `initiatives` に書くと、グラフにその日の縦線を引く。画面の中身は [docs/data.md](docs/data.md#画面) にある。

![作り物のデータで表示した画面](docs/screenshots/desktop.png)

定額のプラン（Claude の Max など、Codex のプラン）で使っていて、API の価格に換算した費用に意味が無いときは、設定に `"pricing": { "enabled": false }` を書く。費用の数字が画面から消え、価格表も取りに行かない。

日ごとのデータの形（`schemaVersion`）が変わった版に上げたら、`pnpm kanten collect --rebuild` で作り直す。読み直すと、元のログがすでに消えている日のデータは失われるので、残したいときは先に `~/.local/share/kanten` を写しておく。

bot のセッションは、設定の `botProjects` に書いた作業ディレクトリのパターンで見分ける。初期値は Orca の bot の置き場所である。

設定は `~/.config/kanten/config.json` に書く。項目は [docs/data.md](docs/data.md#設定ファイル)、例は [config.example.json](config.example.json) にある。

## プランの利用上限を記録する

画面の「プランの利用状況」には、週の枠と 5 時間の枠の使用率を出す。上限はトークン数では公開されておらず、エージェントが報告する割合だけが分かる。

Codex は、設定で `codex.enabled` を有効にすれば、`collect` がセッションのログから使用率を読む。前の版の kanten ですでに読んだログの分も入れるには、一度 `kanten collect --rebuild` を実行する。

Claude Code はセッションのログに使用率を残さない。statusLine のコマンドに渡る JSON にだけ入るので、statusLine から `kanten statusline-record` を呼んで記録する。`~/.claude/settings.json` の `statusLine` を次のように書く。`/path/to/node` と `/path/to/kanten` は「常駐させる」の節と同じように置き換える。

```json
{
  "statusLine": {
    "type": "command",
    "command": "/path/to/node /path/to/kanten/src/cli.ts statusline-record -- ~/.claude/statusline.sh"
  }
}
```

`--` の後ろには、今使っている statusLine のコマンドを書く。kanten は同じ入力をそのコマンドに渡し、その出力をそのまま返すので、表示は変わらない。statusLine を使っていなければ、`--` から後ろを書かない。そのときは何も表示しない。使用率は Pro・Max などのプランで、セッションの最初の応答のあとから入る。記録の形は [docs/data.md](docs/data.md#プランの利用上限の使用率limits収集元yyyy-mm-ddjsonl) にある。

![作り物のデータで表示したプランの利用状況](docs/screenshots/plan.png)

## 常駐させる

Linux では、毎日の集計を systemd の user timer で動かし、画面を user service で常駐させられる。どちらもログインしているユーザーの権限で動くので、root は要らない。実行時に読む npm のパッケージは無いので、`pnpm install` をしなくても Node だけで動く。

次の 3 つのファイルを `~/.config/systemd/user/` に置く。`/path/to/node` は `command -v node` で出る Node 24 以上の実行ファイルに、`/path/to/kanten` は clone した場所に置き換える。systemd はログインシェルの `PATH` を読まないので、mise や nvm で入れた Node も絶対パスで書く。

`kanten-collect.service`：

```ini
[Unit]
Description=kanten: read new agent logs and write the daily data

[Service]
Type=oneshot
WorkingDirectory=/path/to/kanten
ExecStart=/path/to/node src/cli.ts collect
```

`kanten-collect.timer`：

```ini
[Unit]
Description=kanten: collect every day

[Timer]
OnCalendar=*-*-* 05:00
# 止まっていた間の分は、起動したときに取り返す
Persistent=true
RandomizedDelaySec=5min

[Install]
WantedBy=timers.target
```

`kanten-serve.service`：

```ini
[Unit]
Description=kanten: serve the screen

[Service]
WorkingDirectory=/path/to/kanten
ExecStart=/path/to/node src/cli.ts serve
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

置いたら、読み込んで有効にする。

```sh
systemctl --user daemon-reload
systemctl --user enable --now kanten-collect.timer kanten-serve.service
systemctl --user start kanten-collect.service   # 最初の 1 回をすぐに流す
```

ログアウトしている間も動かすには、`loginctl enable-linger` を 1 回実行しておく。

`collect` は、収集元が 1 つでも失敗すると終了コード 1 で、設定が読めないと 2 で終わる。そのため、失敗した日は unit が failed になり、`systemctl --user list-units --failed` に出る。理由は `journalctl --user -u kanten-collect.service -o cat` で読める。次の日に成功すれば、failed の表示は消える。

画面は既定で `127.0.0.1:8787` だけで待ち受ける。ほかの端末から開くときは、前にリバースプロキシを置く。Caddy なら次の 1 つのサイト設定で足りる（`8788` は外に開くポートの例）。画面には認証が無いので、信頼できるネットワークにだけ開く。

```caddyfile
:8788 {
	reverse_proxy 127.0.0.1:8787
}
```

追加の収集元は、設定で有効にしたときだけ動く。

| 収集元 | 設定 | 読むもの | 要るもの |
|---|---|---|---|
| Codex | `"codex": { "enabled": true }` | `~/.codex/sessions` のログ。セッション数・介入・待ち時間・トークン数 | なし |
| GitHub | `"github": { "enabled": true }` | 自分が作者か担当のマージ済みの PR。マージ数、手でマージした数、チェックが通ってからマージまでの時間 | ログイン済みの `gh` |
| Orca | `"orca": { "enabled": true }` | ワークスペースの数・状態・完了数と、自動実行の完了数 | 動いている Orca と `orca` CLI |

有効にした収集元が失敗したら、ほかの収集元の結果を書いたうえで、終了コード 1 で終わる。どの収集元がなぜ失敗したかは標準エラーに出る。

## 開発

```sh
pnpm run check      # lint・型検査・テストをまとめて流す
pnpm run lint:fix   # 整形と lint の自動修正
```

ソースは TypeScript で、Node の型の除去でビルドせずに動かす。画面を作り物のデータで見るときは、`node scripts/demo-data.ts <ディレクトリ>` でデータと設定を作り、`pnpm kanten serve --config <ディレクトリ>/config.json` で開く。テストは `test/` の `*.test.ts` に `node:test` で書く。道具を選んだ理由は [docs/research.md](docs/research.md#5-道具の選定) にある。

## ライセンス

MIT
