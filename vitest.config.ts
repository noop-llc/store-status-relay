import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // For tests only. Same as relaySecret in Fixtures/relay/derivation.json.
        bindings: { RELAY_SECRET: "pilotlight-test-relay-secret-0123456789abcdef" },
      },
    }),
  ],
});
