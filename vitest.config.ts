import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      remoteBindings: false,
      miniflare: {
        bindings: {
          PUBLIC_ORIGIN: "https://cortado.test",
          OAUTH_OWNER_PASSWORD: "local-test-owner-passphrase",
          X_BEARER_TOKEN: "local-fixture-only",
        },
      },
    }),
  ],
});
