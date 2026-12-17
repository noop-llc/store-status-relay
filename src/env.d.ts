// `wrangler types` does not know about secrets, so declare this one here (set with `wrangler secret put RELAY_SECRET`).
// The generated types contain both a global Env and Cloudflare.Env, so add it to both.
interface Env {
  RELAY_SECRET: string;
}
declare namespace Cloudflare {
  interface Env {
    RELAY_SECRET: string;
  }
}
