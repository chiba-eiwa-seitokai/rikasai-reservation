# Software Factory

GitHub Issue に `ready` を付けると、この PC の Codex 自動タスクが1時間ごとに検出します。ChatGPT ログイン済みのローカル Codex CLI で実装し、構文検証と自動テスト、独立した読み取り専用セッションのコードレビューを経て Draft PR を作成します。人間が確認してマージします。

## 採用した既存機能

- スケジュール: Codex アプリの自動タスク。独自スケジューラー・常駐サービスは追加しません。
- AI: この PC の ChatGPT 認証済み Codex CLI。API キーへの切り替え・クレジット購入・認証ファイルの GitHub への転送はしません。Plus の利用上限に達した場合は停止します。
- 作業分離: Git worktree。排他制御: ローカル実行ロックと GitHub のブランチ作成 API。
- 検証: Node.js 標準のテストランナーと GitHub Actions。ローカルのアプリテストは既存の Codex Windows サンドボックス内で実行します。Actions に AI の秘密情報や本番の環境変数は登録しません。
- 公開: GitHub の通常のブランチ、Draft PR、COMMENT レビュー。自動承認・自動マージはしません。

参考実装は [mirai-gbot の Software Factory](https://github.com/team-mirai/mirai-gbot/blob/main/docs/software-factory.md) です。そこから状態管理・権限確認・実装と公開処理の分離を参考にしています。Claude/OpenRouter API や自動マージ処理は採用していません。

## 日常の使い方

1. Write 以上の権限を持つメンバーが Issue を作成します。目的・対象画面・受け入れ条件・検証方法を書いてください。
2. 内容を確認した Write 以上のメンバーが `ready` を付けます。外部ユーザーが作成した Issue は初期運用では対象外です。
3. 自動タスクが1回に1件を処理します。PC が起動し、Codex アプリが実行中で、GitHub と ChatGPT のログインが有効である必要があります。検出には最大約1時間かかります。
4. 着手すると `ready` を外し `factory-working` を付けます。作業期限は45分、実装プロセスは20分、レビューは10分で打ち切ります。
5. 検証とレビューを通過すると `factory/issue-<番号>` ブランチに Draft PR を作成し、Issue に `factory-pr` を付けます。
6. 人間が差分・CI・必要な画面操作を確認し、Draft を解除してマージします。AI の COMMENT レビューは人間の承認には数えません。

実行時にチェックするのは JavaScript の構文、制御ロジックのテスト、実際の Express アプリの認証・権限テスト、および追加された回帰テストです。認証テストは DB・メール・環境変数をテスト用に置き換え、localhost で実行します。UI、OTP、DB、実メール送信の網羅的な検証ではありません。AI には必要な個別検証も求め、実行できなければ停止させます。本番接続による検証はしません。

## 変更できる範囲

初期運用では `app.js`、`api/*.js`、`middleware/*.js`、`server/public/**`、`docs/**`、`README.md` と、新規の `tests/app-*.test.mjs` を許可します。機能変更時は新しい回帰テストを追加します。既存テストは変更できません。1回20ファイル・変更内容の合計1 MBまでです。依存関係、テストの制御、`.github`、`.codex`、`AGENTS.md`、DB実装・スキーマ、秘密情報、CSV・DBデータ、シンボリックリンクは人間が扱います。範囲外の変更を黙って破棄せず、処理全体を停止します。

## 停止と障害対応

- 特定の Issue を止める: `needs-human` を付けるか Issue を閉じます。公開直前に再確認します。着手後は `ready` が消費済みなので、ready の付け外しを停止操作に使わないでください。
- 全体を止める: Codex 自動タスクを一時停止し、GitHub のリポジトリ変数 `SOFTWARE_FACTORY_ENABLED` を `false` にします。
- エラー・時間切れ・要件の曖昧さ・テスト失敗・レビュー指摘・Issue本文変更・ベースブランチ更新時: `needs-human` を付け、自動再試行しません。Draft PR 作成後に記録処理が失敗した場合も、既存 PR とブランチが次の重複実行を防ぎます。
- 強制終了: 次の自動タスクで期限切れの `factory-working` を回収します。ブランチは残して再実行を防ぎます。ローカル実行ロックが残った場合は全処理が停止します。
- ローカルログ: `.git/software-factory/`。未公開作業: `.factory-work/` の worktree。ログには Issue・コードが含まれる場合があります。認証ファイルは保存しません。自動アップロードしません。

回収と状態確認:

```sh
node scripts/software-factory.mjs status
node scripts/software-factory.mjs recover
```

強制終了後は管理者が `run.lock` に記録された PID とその子プロセスが停止していることを確認してから、そのロックファイルだけを削除してください。自動で期限切れロックを削除して動いているプロセスと競合させることはしません。

再試行は人間の判断が必要です。既存 PR がある場合はその PR を人間が引き継ぎます。PR がなく再実行する場合は作業プロセスの停止を確認し、保存した作業を調べ、対象 Issue 専用のリモートブランチを削除してから `needs-human` を外し `ready` を付け直してください。自動の force push やブランチ削除はしません。

## 運用の前提と限界

- この自動タスクは信頼された個人の PC で、その人の GitHub/ChatGPT 権限を使います。ローカルの GitHub 認証自体を細粒度トークンへ縮小する仕組みではありません。Issue の作成者と ready の付与者をともに Write 以上に制限し、AI の環境から秘密情報に該当する環境変数を除去し、Codex のサンドボックスと公開前検査を使います。
- Issue 本文のプロンプトインジェクションを完全に排除する保証はありません。信頼できない指示や秘密情報を Issue に含めないでください。
- AI 実行中に Issue を編集すると、その結果は公開しません。編集後に人間が確認して再試行してください。
- GitHub Actions は `contents: read` のみ、認証情報を checkout に保持せず、公式 Action を SHA 固定しています。公開リポジトリの標準 Linux ランナーを使用します。
- main のブランチ保護で CI を必須にします。単独管理者でも運用できるよう、人間の承認数は強制しませんが、PR 経由を必須にします。ルールの管理権限を持つ人は設定を変更できるため、これは悪意ある管理者に対する隔離ではありません。
- Vercel の既存 GitHub 連携により、ブランチへの push で通常のプレビューデプロイが起動する場合があります。この仕組みから本番デプロイやデータ操作を直接呼び出すことはありません。

## 設定・更新

GitHub ラベルは `ready`、`factory-working`、`factory-pr`、`needs-human` を使います。リポジトリの `allow_auto_merge` は false に維持します。変数 `SOFTWARE_FACTORY_ENABLED=true` で実行を許可します。

Codex アプリの Scheduled に「梨花祭 Software Factory」という1時間ごとの自動タスクを登録しています。このローカル checkout から main を fetch し、変更のない `.factory-controller/` worktree を main に合わせてから、レビュー済みの制御スクリプトを実行します。導入 PR が main に入る前には通常運用を開始しません。制御スクリプトの変更も通常の PR でレビューしてください。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm run factory:status
```

CI の追加と Factory の制御テストはアプリ本体のセキュリティ監査を意味しません。追加 API 利用・有料サービス契約・クレジット購入が必要になった場合は、実行前に所有者の確認が必要です。

方式の根拠: [Codex 認証](https://learn.chatgpt.com/docs/auth)、[非対話実行](https://learn.chatgpt.com/docs/non-interactive-mode)、[定期タスク](https://learn.chatgpt.com/docs/automations)。公開リポジトリで ChatGPT の認証ファイルを CI に移す方法は、[公式の CI 認証手順](https://learn.chatgpt.com/docs/auth/ci-cd-auth) で対象外とされています。

## 導入時の検証記録

- 2026-12-09（JST）: Windows の Codex CLI 0.154.0 と ChatGPT 認証で、実装・チェック・独立レビュー・Draft PR の経路を検証。[Issue #31](https://github.com/chiba-eiwa-seitokai/rikasai-reservation/issues/31) から [Draft PR #32](https://github.com/chiba-eiwa-seitokai/rikasai-reservation/pull/32) を作成し、COMMENT レビュー・`factory-pr`・自動マージ無効を確認しました。
- 初期テストで発見した CLI オプション指定と Windows サンドボックス設定の互換性問題は修正済み。[Issue #29](https://github.com/chiba-eiwa-seitokai/rikasai-reservation/issues/29) と [#30](https://github.com/chiba-eiwa-seitokai/rikasai-reservation/issues/30) で、異常終了時に `needs-human` へ移り、PR作成と自動再試行を停止することを確認しました。
- 制御ポリシー・認証・プロセス終了の15件のテストがローカルで成功。子プロセスを伴う処理も時間切れ時に終了することを実測しました。検証中のコード改変、隠されたステージ済み差分、競合した実行、期限切れ判定にも回帰テストを追加しています。
- 最終制御コードでも [Issue #33](https://github.com/chiba-eiwa-seitokai/rikasai-reservation/issues/33) → [Draft PR #34](https://github.com/chiba-eiwa-seitokai/rikasai-reservation/pull/34) の経路が成功。依存関係の再現、15件の検証、アプリテストのサンドボックス実行、独立レビュー、PR作成を確認しました。
- [導入 PR #35](https://github.com/chiba-eiwa-seitokai/rikasai-reservation/pull/35) の GitHub Actions CI は成功。制御コード全体の最終独立レビューも approve・指摘なしです。main には管理者にも適用される PR 必須・GitHub Actions の checks 必須・force push/削除禁止を設定しました。
- 検証用 Issue と PR は閉じています。main へマージしていません。
