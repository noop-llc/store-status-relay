# Store Statusの中継(セルフホスト型)

[English](README.md)

MacのメニューバーアプリStore Statusに、App Storeの審査の状態が変わったことをすぐ伝えるためのCloudflare Workerです。自分のCloudflareのアカウントに置いて使います。置かなくてもStore Statusは10分ごとに確認するので、中継は早く気づきたい人のためのものです。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/noop-llc/store-status-relay)

## 置き方

1. Store Statusの設定の「すぐ知らせる(セルフホスト型)」で「秘密を作ってコピー」を押す
2. 上のボタン(設定の「Cloudflare に置く…」も同じ画面)を開き、`RELAY_SECRET`の欄に貼って置く。Cloudflareのアカウントと、コードを写すGitHubかGitLabのアカウントが要る
3. 置き終わると出る`https://….workers.dev`のURLをStore Statusに入れ、「接続を確かめる」を押す

`RELAY_SECRET`を入れ直すときは、Cloudflareの「Workers & Pages」でWorkerを開き、「Settings」の「Variables and Secrets」で変えます。

### コマンドで置く場合

```bash
npm install
npx wrangler deploy
npx wrangler secret put RELAY_SECRET
```

## 持つものと持たないもの

- App Store ConnectのAPIキーなど、ストアの認証情報は持ちません。ストアのAPIも呼びません
- 持つ秘密は`RELAY_SECRET`の1つだけです。App Store Connectのwebhookの署名を確かめる鍵と、Macがつなぐときのトークンは、ここから導きます
- 届いた変化(アプリのID、変化の種類、前後の状態、時刻)をDurable Objectに7日間、1,000件まで貯めます。本文はログに出しません
- 無料プランで動きます。中継のURLに届くリクエストは、断ったものも無料枠に数えられます

## 仕組み

App Store Connectのwebhookを受け、署名を確かめて、つながっているMacへWebSocketで流します。Macは合図を受けると、手元のキーでApp Store Connectを確認し直します。webhookはStore StatusがApp Store Connectに作ります。

## 開発

```bash
npm install
npm test
npm run typecheck
```

## ライセンス

[MIT](LICENSE)
