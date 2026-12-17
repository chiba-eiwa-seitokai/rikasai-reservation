# rikasai-reservation（梨花祭 入場管理システム）

千葉英和高校 生徒会 文化祭「梨花祭」の入場予約・受付を管理するウェブアプリケーションです。

- 生徒が学校メールでOTPログインし、招待枠（ゲストスロット）から招待リンクを発行
- ゲストは招待リンクから予約し、QRコード付きの入場チケットを取得
- 受付でQRを読み取ってチェックイン、管理画面で予約状況・入場レポートを確認

## 技術構成（本番）

- **バックエンド**: Node.js + Express（`app.js`）
- **データベース**: PostgreSQL（Supabase）— 接続は `db-postgres.js`、`DATABASE_URL` で指定
- **ホスティング**: Vercel（`api/index.js` 経由のサーバーレス、`vercel.json` でルーティング）
- **フロントエンド**: プレーンな HTML / CSS / JavaScript（`server/public/`）
- **メール送信**: Nodemailer（`EMAIL_USER_1..N` の複数アカウントでフェイルオーバー）

> 注意: `system_manual.md` の一部は初期のローカル版（データベースにJSONファイルを使う構成）を前提に書かれています。現在デプロイされている本番システムは上記のとおり PostgreSQL + Vercel 構成です。

## 主な環境変数

`.env`（本番は Vercel の環境変数）に以下を設定します。

| 変数 | 用途 |
|---|---|
| `DATABASE_URL` | PostgreSQL 接続文字列 |
| `JWT_SECRET` | 管理者認証・トークン署名用のシークレット |
| `EMAIL_USER_1` / `EMAIL_PASSWORD_1` | メール送信アカウント（Gmailのアプリパスワード）。`_2`, `_3`… を足すと自動でフェイルオーバー対象に |
| `FRONTEND_URL` | 本番URL（招待リンクやCORSに使用） |
| `GUEST_SLOTS_PER_STUDENT` | 生徒1人あたりの招待枠数の既定値（既定: 3） |
| `SYSTEM_NAME` | システム表示名の既定値（既定: 梨花祭2026） |
| `FESTIVAL_DATES` | 開催日（カンマ区切り、既定: `2026-07-17,2026-07-18`） |

※ システム名・招待枠数・開催日は管理画面のシステム設定からDB側で上書きできます（DB値が優先）。ゲスト向けの一般入場案内には最後の開催日を、チケット画像には全開催日を表示します。

## ローカル開発

```bash
npm install
# .env を用意（最低限 DATABASE_URL と JWT_SECRET）
npm start   # node app.js
```

起動後、`http://localhost:3007` にアクセスします。

## 主なURL

- `/student/` … 生徒ダッシュボード（OTPログイン・招待リンク発行）
- `/guest/` … ゲスト予約ページ
- `/admin/` … 管理者ダッシュボード
- `/admin/verify.html` … 受付QRリーダー

詳しい操作手順は `system_manual.md` を参照してください。

## Issue 駆動の自動開発

信頼されたメンバーが Issue に `ready` を付けると、ローカルの Codex 自動タスクが1時間ごとに検出し、実装・テスト・独立レビューを経て Draft PR を作成します。ChatGPT の既存利用枠を使い、自動マージは行いません。利用方法と停止・復旧手順は [Software Factory](docs/software-factory.md) を参照してください。

検証コマンド: `npm run check`、`npm test`（本番 DB やメールへの接続は不要）。
