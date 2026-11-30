# kanten

Claude Code などのコーディングエージェントに仕事を任せているとき、人がどれだけ割り込んでいるか（介入）と、エージェントが人をどれだけ待っているかを測る。トークンの量と費用の見積もりも並べて出す。エージェントを人の監督なしで長く走らせるための施策が効いているかを、数字で確かめるための道具である。

今は Claude Code のログから日ごとのデータを作り、介入の内訳と仕事の種類をキーワードで分け、Web 画面で見るところまでできている。追加の収集元はこれから作る。設計は [docs/research.md](docs/research.md)、出力の形は [docs/data.md](docs/data.md) にある。

## 測るもの

- 介入：人が打ったメッセージの数と内訳（新規依頼・判断、操作、OK だけの返事、差し戻し、状況確認）、仕事の種類（開発・資料・調査・障害対応・議論・小さな質問）ごとの数、時間帯の分布
- 待ち時間：エージェントの最後の返事から、人の次のメッセージまで
- 自走：介入 1 回あたりのエージェントのターン数
- 成果：マージされた PR、完了した項目など（追加の収集元から）
- トークン：日ごと・プロジェクトごとのトークン数と費用の見積もり

自動化ツールがエージェントに差し込んだ指示は、人のメッセージとして数えない。見分けるルールは設定ファイルで足せる。

## プライバシーの方針

- データは自分のマシンの中だけに置く。ログも集計の結果も、どこにも送らない
- 出力にはメッセージの本文を残さない。残すのは件数・分類・時刻・トークン数だけである
- 既定で外に出るのは、費用の見積もりに使う価格表（LiteLLM の公開の JSON）の取得だけである。設定で止められ、止めたときは同梱の写しを使う
- 追加の収集元の GitHub を有効にしたときだけ、`gh` で GitHub の API に自分の PR の一覧などを問い合わせる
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

`serve` は日ごとのデータを表示する画面を `http://127.0.0.1:8787/` で開く。待ち受けるアドレスとポートは設定の `web` か `--host`・`--port` で変えられる。画面は JavaScript も外部のファイルも読まず、サーバーが組み立てた HTML だけで表示する。施策の日付と名前を設定の `initiatives` に書くと、グラフにその日の縦線を引く。画面の中身は [docs/data.md](docs/data.md#画面) にある。

![作り物のデータで表示した画面](docs/screenshots/desktop.png)

設定は `~/.config/kanten/config.json` に書く。項目は [docs/data.md](docs/data.md#設定ファイル)、例は [config.example.json](config.example.json) にある。

## 開発

```sh
pnpm run check      # lint・型検査・テストをまとめて流す
pnpm run lint:fix   # 整形と lint の自動修正
```

ソースは TypeScript で、Node の型の除去でビルドせずに動かす。画面を作り物のデータで見るときは、`node scripts/demo-data.ts <ディレクトリ>` でデータと設定を作り、`pnpm kanten serve --config <ディレクトリ>/config.json` で開く。テストは `test/` の `*.test.ts` に `node:test` で書く。道具を選んだ理由は [docs/research.md](docs/research.md#5-道具の選定) にある。

## ライセンス

MIT
