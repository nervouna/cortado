# Publish Cortado and verify the hosted clients

The Worker, OAuth flow and three MCP tools are ready for deployment. Keep the public deployment and the two client receipts in this issue. Record the client, tool name, public post URL, reported source and outcome. Keep passwords, bearer tokens, authorization codes, callback query strings and private conversation links out of the issue.

## Owner setup

- [ ] Create the public repository `nervouna/cortado` or authorize an identity that can create it. The connected GitHub App returned HTTP 403 “Resource not accessible by integration” for repository creation. Publish the Cortado source and open this tracking issue in that repository.
- [ ] Authorize Wrangler for the intended Cloudflare account. The deployment attempt stopped because the non-interactive environment has no Cloudflare API token. Confirm that `cortado.damao-labs.workers.dev` is the desired origin, or set `PUBLIC_ORIGIN` and bind the chosen custom domain.
- [ ] Create or select an X developer app, fund API credits, and confirm post lookup and full-archive search access. Review the default `DAILY_BUDGET_CENTS=200` (USD 2 per UTC day) against the app's current rates.
- [ ] Deploy with `npm run deploy`. Wrangler provisions the two KV namespaces and the SQLite-backed Durable Object. Set the Worker secrets `OAUTH_OWNER_PASSWORD` (a unique, generated password of at least 16 characters) and `X_BEARER_TOKEN` in Cloudflare's secret store. The [README](https://github.com/nervouna/cortado#deploy-your-own) includes the commands.

## Production acceptance

- [ ] Confirm that the unauthenticated MCP endpoint responds with HTTP 401, points to the correct protected-resource metadata, and advertises the intended HTTPS issuer. Record the deployed Worker version.
- [ ] In Claude, connect via owner OAuth and call `read_post` with `https://mobile.twitter.com/jack/status/20?s=20`. Confirm the tool result includes `@jack`, the post text and its source.
- [ ] In ChatGPT, connect independently via owner OAuth and call `read_post` with `https://x.com/i/web/status/20`. Record the same fields from the tool result.
- [ ] Use the configured official X API to verify one Article by publishing-post URL and native Article URL, one multi-post self-reply chain, and one reply discussion with both sorts and second-level replies. Record `Source: X API` for the paid path. The public Article fixture has status ID `2012378465664745795` and Article ID `2012310917812502528`.
- [ ] Confirm a repeated identical official read hits KV inside its TTL. Verify a zero-budget cache miss returns the budget error before dispatch. Restore the owner's intended cap after the check.

## Verification already completed

- `npm ci`, `npm run cf-typegen -- --check`, `npm run check` and `npm run build`. TypeScript, Biome and 88 tests in seven files passed. The build command bundles the deployable Worker with Wrangler's dry-run mode.
- The authenticated MCP SDK exercised the same post through `x.com`, `twitter.com`, `mobile.x.com`, `mobile.twitter.com`, query strings and `/i/web/status/`. Fixtures cover native Article IDs, the publisher's status URL, old conversations, author changes inside a thread, both reply sorts, total nested limits, 404 and protected responses, partial output, cache hits, concurrent budget admissions and exhaustion.
- A local Wrangler Worker completed dynamic registration, S256 PKCE, owner consent, token exchange, MCP initialization, tool discovery and two real `read_post` calls through the SDK. The environment's outbound proxy carried the real FxTwitter JSON requests. Status 20 returned `@jack` and “just setting up my twttr”. The published Article returned “The Shorthand Guide to Everything Claude Code” and 15,388 characters of Markdown. Both tools identified FxTwitter. No paid X credentials were used.
- Chromium rendered the real consent page at 320×568, 390×844 and 1280×800 pixels in light and dark mode checks. All three fit the viewport horizontally. The password field and action buttons were each 46 pixels high.

The production Worker is pending deployment. Official paid responses have only been exercised with fixtures. Live tool receipts from Claude and ChatGPT remain open.
