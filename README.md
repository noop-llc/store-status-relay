# Store Status Relay (Self-Hosted)

[日本語](README.ja.md)

A Cloudflare Worker that tells Store Status, a menu bar app for the Mac, as soon as an App Store review state changes. You run it in your own Cloudflare account. The relay is optional: without it, Store Status still checks every 10 minutes.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/noop-llc/store-status-relay)

## Setup

1. In Store Status, open Settings and click **Create & Copy Secret** under **Instant Updates (Self-Hosted)**.
2. Click the button above (**Deploy to Cloudflare…** in Settings opens the same page), paste the secret into the `RELAY_SECRET` field, and deploy. You need a Cloudflare account, and a GitHub or GitLab account to hold a copy of the code.
3. Enter the `https://….workers.dev` URL shown after deployment in Store Status and click **Test Connection**.

To change `RELAY_SECRET` later, open the Worker under **Workers & Pages** in the Cloudflare dashboard and go to **Settings** > **Variables and Secrets**.

### Deploying from the command line

```bash
npm install
npx wrangler deploy
npx wrangler secret put RELAY_SECRET
```

## What it stores

- It never holds store credentials such as App Store Connect API keys, and never calls any store API.
- Its only secret is `RELAY_SECRET`. The key that verifies App Store Connect webhook signatures and the token your Mac connects with are both derived from it.
- Events (app ID, event type, old and new state, and time) are kept in a Durable Object for 7 days, up to 1,000 events. Request bodies are never logged.
- It runs on the free plan. Every request to the relay URL counts toward the free quota, including rejected ones.

## How it works

The relay receives webhooks from App Store Connect, verifies their signatures, and streams the changes to your connected Mac over a WebSocket. Your Mac then checks App Store Connect again with its own key. Store Status creates the webhooks in App Store Connect for you.

## Development

```bash
npm install
npm test
npm run typecheck
```

## License

[MIT](LICENSE)
