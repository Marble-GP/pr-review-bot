# prbot — GitHub PR 自動レビュー (OpenCode ベース)

OpenCode CLI を利用して GitHub Pull Request を自動レビューするツールです。
インストールウィザードで必要なファイル一式を生成し、GitHub Actions で PR 作成/更新時に自動実行します。

## 特徴

- **CLI インストールウィザード** (`prbot init`) — 前提条件チェック、対話設定、ファイル生成まで一括
- **PR のコードを実行しない** — ベースコミットのみチェックアウトし、差分はテキストとして取得
- **最小権限** — deny 権限を `prbot-review` 専用エージェントにのみ適用（開発セッションへの影響なし）
- **トークン分離** — `GH_TOKEN` は OpenCode 子プロセスに渡さない
- **差分フィルタリング** — lockfile や取り込んだライブラリ（third_party 等）の除外
- **大きい PR の分割レビュー** — 上限を超える差分は分割して複数回レビューし、パート間で確認事項を共有、統合パスで 1 つの最終レビューにまとめる
- **dry-run** — ローカルでレビュー結果を確認してから投稿
- **多言語** — 日本語/英語のレビュー出力

## 前提条件

- Node.js >= 20
- Git
- GitHub CLI (`gh`) — 認証済み (`gh auth login`)
- OpenCode CLI (`opencode`) — プロバイダ認証済み (`opencode auth login <provider>`)

## インストール

```bash
# リポジトリをクローン or npm link
cd pr-review-bot
npm install -g .   # もしくは npm link
```

## 使い方

### 1. セットアップ

対象リポジトリのルートで実行:

```bash
prbot init
```

ウィザードが以下を対話で設定します:

- 対象リポジトリ (owner/name) — git remote から自動検出
- 使用モデル (provider/model) — 例: `anthropic/claude-sonnet-5-5`
- レビュー言語 (日本語/英語)
- ドラフト PR のスキップ
- 差分上限文字数 / タイムアウト / 分割レビューの最大回数
- 除外ファイルパターン
- 自動実行方法 (GitHub Actions / 手動)
- Actions ポリシーの作成 (公開リポジトリのみ。下記「3. 公開リポジトリでの Actions ポリシー」参照)

生成されるファイル:

| ファイル | 内容 |
|---|---|
| `.prbot.json` | prbot 設定 |
| `.prbot/review.mjs` | レビューランナー |
| `.prbot/lib/*.mjs` | ランナー依存モジュール |
| `.opencode/agents/prbot-review.md` | prbot 専用エージェント（権限はこのエージェントのみに適用） |
| `.github/workflows/prbot-review.yml` | 自動実行 (Actions 選択時) |

### 2. GitHub Secrets の登録

利用する LLM プロバイダの API キーをリポジトリの Secrets に登録してください
(例: `ANTHROPIC_API_KEY`)。

### 3. 公開リポジトリでの Actions ポリシー

GitHub は 2026-12-02 から、公開リポジトリでの `pull_request_target` を既定のポリシーでブロックしています。
許可するポリシーがないと、prbot のワークフローは **startup_failure** になり、ジョブが 1 つも起動しません
(run の Annotations に ``GitHub restricts `pull_request_target` on public repositories by default.`` と表示されます)。

`prbot init` はリポジトリが公開かどうかを調べ、必要なら次のポリシーの作成を提案します。

- 対象: `.github/workflows/prbot-review.yml` のみ (他のワークフローには影響しない)
- ルール: Restrict events で `pull_request_target` を許可
- Enforcement: Active

作成にはリポジトリの管理権限が必要です。手動で作る場合は、リポジトリの
Settings > Actions > Policies から同じ内容で作成してください。設定状況は `prbot doctor` で確認できます。
非公開リポジトリでは不要です。

> 既存の Actions ポリシーが prbot-review.yml に適用され、その許可イベントに `pull_request_target` が
> 含まれていない場合もブロックされます。`prbot doctor` が該当ポリシー名を表示するので、
> そのポリシーに `pull_request_target` を追加してください (prbot は既存ポリシーを変更しません)。

### 4. コミット & PR 作成

```bash
git add .prbot .prbot.json .opencode .github
git commit -m "chore: add prbot"
git push
```

PR を作成すると自動的にレビューが投稿されます。

### 5. 手動実行

```bash
# dry-run (投稿せず結果を表示)
node .prbot/review.mjs --pr 42 --dry-run

# 実際に投稿
node .prbot/review.mjs --pr 42

# prbot CLI 経由
prbot review --pr 42 --dry-run
```

### 6. 環境診断

```bash
prbot doctor
```

## 設定 (`.prbot.json`)

```json
{
  "repo": "owner/name",
  "model": "anthropic/claude-sonnet-5-5",
  "secretName": "ANTHROPIC_API_KEY",
  "language": "ja",
  "skipDrafts": true,
  "maxDiffChars": 120000,
  "timeoutMinutes": 15,
  "maxChunks": 5,
  "integrate": true,
  "fetchHeadFiles": true,
  "excludePaths": ["package-lock.json", "yarn.lock", "*.min.js", "**/third_party/**", "**/vendor/**"],
  "workflowMode": "actions"
}
```

| キー | 意味 |
|---|---|
| `maxDiffChars` | 1 回のレビューで OpenCode に渡す差分の上限文字数 |
| `timeoutMinutes` | OpenCode 1 回あたりのタイムアウト（分） |
| `maxChunks` | 大きい PR を分割レビューする最大回数（1〜20、既定 5） |
| `integrate` | 分割した場合に、全パートを突き合わせる統合パスを 1 回実行する（既定 `true`） |
| `fetchHeadFiles` | PR 適用後の変更ファイルを取得し、エージェントが読めるようにする（既定 `true`） |
| `excludePaths` | レビュー対象外のパス。`/` を含むパターンはパス全体、含まないものはファイル名に一致。`**/` は 0 階層以上のディレクトリに一致 |

### 大きい PR の分割レビュー（オーケストレーション）

差分が `maxDiffChars` を超える場合、先頭だけを切り出すことはせず、次のように分割してレビューします。

1. `excludePaths` に一致するファイルを除外する（既定で `third_party/`・`vendor/`・`node_modules/` 配下を除外）。
2. 残りをファイル単位で順に `maxDiffChars` 以内の塊に詰める。1 ファイルが上限を超える場合は変更箇所（ハンク）単位で分け、
   各断片にファイルヘッダを付ける。1 ハンクだけで上限を超える場合は、行単位の小ハンクに分け、行番号を計算し直した
   ハンクヘッダを付ける（内容は捨てない）。1 行だけで上限を超える場合（minify されたコードなど）だけ、その行を途中で切る。
3. PR 適用後の変更ファイルを `.prbot/work/<run>/pr-head/` に置く（`fetchHeadFiles`）。
4. 塊ごとに OpenCode を実行する（最大 `maxChunks` 回）。各回には「何回中何回目か」「この回のファイル」
   「PR の全変更ファイル一覧」「PR 適用後のファイルの場所」と、共有ボードの未回答の質問を渡す。
5. 分割した場合は統合パスを 1 回実行し（`integrate`）、PR 全体の最終レビューを作る。
6. 統合レビューを本文に、パート別の結果を折りたたみ（`<details>`）にして、1 件のレビューとして投稿する。

#### PR 適用後のファイル

Actions でチェックアウトしているのはベースコミットだけなので、そのままでは PR で追加・変更された内容は
差分からしか見えません。`fetchHeadFiles` が有効な場合、変更ファイル（除外・削除されたものを除く）の
PR 適用後の内容を GitHub API でテキストとして取得し、作業ディレクトリに置きます。各パートと統合パスは、
別パートのファイルで定義された関数などを、ここから読んで確認できます。

- ファイルは書き出すだけで、実行しません。差分と同じく、信頼できない入力として扱うよう指示します。
- OpenCode が設定や指示として読み込み得るファイル（`.opencode/`、`AGENTS.md`、`CLAUDE.md`、`opencode.json(c)`）、
  `.github/`・`.prbot/`・`.git/` 配下、秘密情報系のファイル（`*.env`、`*.pem`、`*.key`）は置きません。
- 1 ファイル 1MB、合計 20MB、300 ファイルまでです。バイナリは置きません。
- ワークフローの権限は `contents: read` のままで動きます。

#### 共有ボード（パート間の確認事項）

各パートは、自分では確認できないことを質問（`ask`）として、前のパートの質問への答えを回答（`answer`）として、
出力の末尾の `prbot-crosscheck` ブロックに書けます。オーケストレーターは質問に ID（Q1, Q2, ...）を振り、
後続のパートに未回答の質問として渡します。質問と回答はすべて統合パスに渡し、投稿する本文からは取り除きます。
質問は 30 件まで、1 件 500 文字までです。

#### 統合パス

全パートの結果と共有ボードを添付して OpenCode を 1 回実行し、次を行わせます。

- PR の概要とリスクのまとめ
- 指摘の重複をまとめ、パート間の矛盾を解消する
- 未回答の質問を、PR 適用後のファイルを読んで確認する
- パートをまたぐ問題（インターフェースの不一致、呼び出し側やテストの不足など）を探す

統合パスが失敗した場合は、パート別の結果をそのまま投稿し、その旨を注記します。

#### レビューできなかったファイル

レビューできなかったファイルは、投稿するレビューの末尾に**ファイル名で**明記します。

- `maxChunks` を超えてレビューしなかったファイル
- 一部だけをレビューしたファイル
- 失敗したパート

一部のパートが失敗しても、成功したパートの結果は投稿します。全パートが失敗した場合は投稿せず、ジョブを失敗させます。
失敗の詳細（stderr）はジョブログにだけ出し、PR のコメントには載せません。

#### 所要時間とコスト

OpenCode の実行回数は最大で `maxChunks + 1`（統合パス）回です。所要時間は最大で `timeoutMinutes × (maxChunks + 1)` です。
ランナーはこの持ち時間を超えそうになると残りのパートを打ち切り、取れた結果だけを投稿します。
生成されるワークフローのジョブタイムアウトは `timeoutMinutes × (maxChunks + 1) + 15` 分（上限 360 分）です。
既存のワークフローの `timeout-minutes` がこれより短い場合は `prbot doctor` が警告するので、その値に合わせて変更してください。
分割しない小さな PR は、従来どおり 1 回だけ実行します。

## レビュー観点のカスタマイズ

`.opencode/agents/prbot-review.md` の本文（システムプロンプト）を編集することで、
レビュー観点や出力形式をカスタマイズできます。このファイルの permissions は
`prbot-review` エージェントにのみ適用され、通常の開発セッションには影響しません。

## セキュリティ

### 信頼モデル（重要）

PR のコードは **チェックアウトも実行もしません**。生成されるワークフローは次の前提で動作します。

- `pull_request_target` を使用するため、ワークフロー定義は常にデフォルトブランチの最新のものが使われる。
  PR 側でワークフローを書き換えても、マージされるまで実行されない。
- チェックアウトするのは `github.sha`（`pull_request_target` ではデフォルトブランチの最新コミット）のみ。
  ワークフロー定義と同じコミットのランナー（`.prbot/`）が動くため、main で prbot を更新すると既存の PR にもすぐ反映される。
  `persist-credentials: false` により git 設定にトークンも残さない。
- PR の差分は `gh pr diff` で、PR 適用後のファイルは GitHub API で、テキストとして取得し、OpenCode には読み取り用に渡すだけ。

> **v1.3 より前のワークフローを使っている場合**: `ref: ${{ github.event.pull_request.base.sha }}` は PR 作成時の
> ベースのまま更新されません。そのため main で prbot を更新しても、既存の PR では古いランナーが動き続けます。
> `ref: ${{ github.sha }}` に変更してください（`prbot doctor` が検出します）。
- フォークからの PR は Secrets と書き込みトークンを与えないため、ジョブの `if` 条件で既定スキップ。
  フォーク PR もレビューしたい場合は、`pull_request_target` の権限付き環境で
  信頼できない入力を扱うリスクを理解した上で条件を変更してください。

### トークンと環境変数の分離

`review.mjs` は子プロセスごとに環境変数を分離します。

- `gh`（信頼済み CLI）には `GH_TOKEN` を含む通常の環境を渡す。
- `opencode` には許可リスト方式の最小環境のみを渡し、`GH_TOKEN` / `GITHUB_TOKEN` は渡さない。
  プロバイダの `*_API_KEY` と `OPENCODE_MODEL`、実行に必要な OS 変数のみ。

これにより、レビュー対象 diff に含まれる悪意ある指示（プロンプトインジェクション）で
GitHub トークンを窃取・悪用されることはありません。

### OpenCode の権限（prbot 専用エージェントにスコープ）

権限はプロジェクトルートの設定ファイルには書きません。
`.opencode/agents/prbot-review.md` として prbot 専用エージェントを定義し、
そのエージェントにのみ次の deny を適用します。

- `shell` / `execute` — 任意コマンド実行
- `webfetch` / `websearch` — 外部ネットワークアクセス
- `edit`（write/patch 含む） — ファイル変更
- `subagent` / `skill` / `question` — 追加の実行経路
- `external_directory` — プロジェクト外のファイル参照（`~/.ssh` や OpenCode の認証情報など）
- `*.env`, `*.env.*`, `*.pem`, `*.key` の読み取り — 秘密情報の参照

読み取り・glob・grep のみ許可されるため、レビューに必要な情報だけを扱えます。
作業ファイル（指示文・差分）は `.prbot/work/` に作成し、プロジェクト外へは出ません
（`.prbot/work/` は `.gitignore` に追加されます）。

> **なぜエージェントスコープか**: OpenCode はプロジェクトルートの `opencode.jsonc` を
> そのディレクトリで開く**すべてのセッション**に適用します。v1.0.x はここに deny を
> 書いていたため、人間の開発セッションから shell / edit / execute が奪われる問題が
> ありました。v1.1 以降は `prbot-review` エージェント専用の権限定義のみを生成し、
> `opencode.jsonc` と `AGENTS.md` は作成しません。

### 残るリスク

- LLM プロバイダへの送信内容（差分とリポジトリの一部ファイル）は外部サービスに渡ります。
  機密リポジトリではプロバイダのデータポリシーを確認してください。
- 同一リポジトリ内の PR 作成者はレビュー結果を通じて API 利用量を消費できます。
- `OPENCODE_API_KEY` などの Secret は Organization Secrets で一元管理し、
  必要最小限のリポジトリにのみスコープしてください。

## v1.0.x からの移行

旧版はプロジェクトルートに `opencode.jsonc`（permissions 全体に適用）と `AGENTS.md`
（全エージェントに「編集禁止」を指示）を生成していました。これらは
**そのディレクトリで開く開発セッションすべてに適用される**ため、以下を実行してください。

```bash
# 1. prbot が生成したファイルを削除（自分で書いた内容があれば中身を確認してから）
#    - opencode.jsonc に permissions の deny が含まれている場合
#    - AGENTS.md が「PR Review Bot — レビュー方針」で始まる場合
# 2. 最新版で再生成
prbot init
# 3. 差分をコミット
git add .opencode .prbot .prbot.json .github
git commit -m "chore: migrate prbot to agent-scoped permissions"
```

`prbot doctor` は旧版生成物を検出して警告します。


## トラブルシューティング

- `opencode run` が失敗する → `opencode auth login <provider>` で認証確認
- `gh pr view` が失敗する → `gh auth status` で認証確認
- 「レビューしていません」とファイルが列挙される → `maxChunks` を増やす、`excludePaths` で生成物や取り込んだライブラリを除外する、
  または PR を分ける
- 「全体の制限時間に達したため実行しませんでした」 → `timeoutMinutes` を見直す（ワークフローの `timeout-minutes` も合わせて変更）
- run が startup_failure になりジョブが起動しない → 公開リポジトリで `pull_request_target` がブロックされている。
  `prbot doctor` で確認し、「3. 公開リポジトリでの Actions ポリシー」の手順でポリシーを作成する。
  startup_failure の run は再実行できないため、作成後に PR を更新 (push、または close/reopen) してレビューを起動し直す。

## ライセンス

MIT
