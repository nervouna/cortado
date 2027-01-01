# cortado

Read a public X post, follow the author's thread, or bring a slice of the replies into a conversation with Claude, ChatGPT, or Gemini CLI. Cortado is a read-only remote MCP server that runs on Cloudflare Workers. Each deployment has one owner.

## Tools

| Tool           | When to use it                                                                                                                                                                     |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_post`    | Read the linked post or X Article, including an inline quote, media links, and alt text when available. For a long Article, pass the next `offset` shown at the end to continue.   |
| `read_thread`  | Follow up to 20 posts in the author's self-reply chain. A link in the middle includes earlier posts by that author. A reply from another account breaks the chain.                 |
| `read_replies` | Read up to `limit` replies (1–20, default 8). Set `sort` to `"popular"` (default) or `"recent"`. Set `include_nested: true` to include second-level replies within the same total. |

All three tools take a `url`. Paste the link as copied from X, including query parameters. Links on `x.com`, `twitter.com`, their mobile hosts, and `/i/web/status/` links are supported. For a native `/i/article/` link, `read_post` looks for the publishing post. If X cannot resolve it, use the publishing post's status URL. Results are Markdown with attribution, timestamps, expanded links, and engagement counts where the source supplies them.

For `popular`, Cortado requests up to 100 direct replies in X Search relevance order, filters calls to known bots, and ranks the candidates by likes + replies + reposts + quotes. `recent` samples up to 20 newest direct replies. Each result reports how many candidates X returned, their time range, whether another search page exists, and how many bot calls or replies Cortado filtered. The reply count on the publishing post may include replies outside the search results. Optional second-level replies appear under their parent with their own search coverage. In author threads, an Article appears as a title and link. Use `read_post` for its full text and media.

The primary source is X API v2. Single-post reads can fall back to FxTwitter, with the source identified in the result. Thread and discussion reads use the official API. Cortado caches posts and Articles for 24 hours and reply lists and thread searches for 30 minutes. Engagement counts reflect the time of the cached read. When the remaining daily budget cannot cover a refresh, Cortado can serve a saved result for up to seven more days. The result shows its cache time in UTC and the reason it was not refreshed. A request with no usable snapshot returns a budget error. See the [design notes](docs/design.md) for coverage and billing.

## Connect a client

The configured endpoint is `https://cortado.damao-labs.workers.dev/mcp`. For your own deployment, use its public HTTPS origin followed by `/mcp`. Enter the owner password on Cortado's authorization page. The X bearer token belongs in the Worker secret store.

### Claude

1. Open **Customize → Connectors** on Claude web or desktop. Choose **Add → Add custom connector**.
2. Enter `cortado` and the MCP URL. Continue with **Sign in now** and **Register automatically**.
3. Select **Connect**, check the requesting client and destination on Cortado's page, and authorize. Enable the connector in a chat.

Workspace owners may need to add the connector before members can see it. [Claude custom connector guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

### ChatGPT

1. In ChatGPT on the web, open **Plugins** and select **+ → Add custom MCP server**. In the legacy Apps interface, use **Settings → Apps → Create**.
2. Enter `cortado` and the MCP URL. Select **OAuth** and **Dynamic Client Registration** if asked for a registration method. Leave static credentials blank.
3. Review the permissions, create the plugin, and complete Cortado's authorization prompt when it opens. Install the plugin for yourself. In a new conversation, type `@` and select `cortado`.

This requires an account or workspace with custom MCP access. In managed workspaces the creation permission is **Create plugins with MCPs**. [OpenAI setup guide](https://developers.openai.com/api/docs/guides/custom-mcp-server) and [plan and workspace requirements](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

### Gemini CLI

On a machine with a browser, merge this entry into `~/.gemini/settings.json`. Replace the example host with your deployment host.

```json
{
  "mcpServers": {
    "cortado": {
      "httpUrl": "https://cortado.example.com/mcp"
    }
  }
}
```

Start Gemini CLI, run `/mcp auth cortado`, and authorize in the browser. Keep the CLI running for the localhost callback. Run `/mcp list` to see the tools. Other Gemini clients need support for remote MCP over Streamable HTTP and OAuth. [Gemini CLI MCP guide](https://geminicli.com/docs/tools/mcp-server/)

### Verify the connection

In each client, try a public post with a recognizable answer:

> Use Cortado's read_post on https://mobile.twitter.com/jack/status/20?s=20 and give me the author's handle, the text, and the source the tool reported.

Open the tool call in the conversation and check for `@jack` and “just setting up my twttr” in the result. To test discussion reads, choose a recent post with public replies and ask for its three newest replies using `read_replies`.

## Run locally

Use Node.js 24 LTS, or Node.js 22.12 or later in the 22.x line. From the project directory:

```sh
npm ci
npm run check
npm run build
cp .dev.vars.example .dev.vars
npm run dev -- --var PUBLIC_ORIGIN:http://127.0.0.1:8787
```

Set the secrets in the ignored `.dev.vars` file when testing real sign-in or X reads. The test suite uses synthetic upstream responses and runs without API credits. Use `http://127.0.0.1:8787/mcp` with a local client.

## Deploy your own

The [launch issue](https://github.com/nervouna/cortado/issues/1) tracks the first hosted deployment and the owner’s Claude and ChatGPT connection checks.

1. Set `PUBLIC_ORIGIN` in [wrangler.jsonc](wrangler.jsonc) to the HTTPS origin for your Worker, without a trailing slash. The default uses `workers.dev`. For a custom domain, bind it to the Worker in Cloudflare and set `PUBLIC_ORIGIN` to that domain.
2. Review `DAILY_BUDGET_CENTS` in the same file. The default is USD 5 per UTC day (500 cents). Set it to `0` to disable new paid reads. Cached results remain available.
3. Prepare the Worker secrets. Generate an owner password of at least 16 characters and obtain an app-only bearer token from a funded X developer app. For the first deployment, put `OAUTH_OWNER_PASSWORD` and `X_BEARER_TOKEN` in an ignored `.env.production` file. Wrangler uploads the values as encrypted secrets. [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

4. Sign in to the target Cloudflare account and deploy from the branch with the deployment PR:

   ```sh
   npx wrangler login
   npm run deploy -- --secrets-file .env.production
   ```

   Wrangler provisions two KV namespaces (`OAUTH_KV`, `X_CACHE`) and the SQLite-backed `PAID_BUDGET` Durable Object. [Cloudflare resource provisioning](https://developers.cloudflare.com/changelog/post/2025-10-24-automatic-resource-provisioning/)

5. On subsequent releases, run `npm run deploy`. After Wrangler publishes a version, the command reads @jack's first post from X once, then reads it again from KV. The check requires matching content and verifies the upstream request and cache hit counts returned by the Worker. It posts those counts and the Worker version to the branch's PR using the authenticated GitHub CLI. Set `CORTADO_SMOKE_PR` to select a PR by number. A failed smoke test exits nonzero after publishing its results. The Worker version is already live at that point.

Run `npm run smoke` to repeat the live read and cache replay. To run the full five-case suite on demand, use `npm run smoke -- --full`. It also checks @addyosmani's Article, recent and popular replies, and the author's thread. Both modes use the same daily budget. The full suite can make multiple paid X calls on cache misses. The standalone command defaults to the Cortado endpoint above. Set `CORTADO_MCP_URL` for another deployment or a custom domain. In a terminal, open the printed loopback address on the same machine and authorize with the owner password. For a noninteractive run, supply a current Cortado OAuth access token for that endpoint in `CORTADO_MCP_ACCESS_TOKEN`. Use `npm run smoke -- --report-pr` to post a repeated check. GitHub receives only the per-case results.

## Diagnose X reads

In [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/), filter by the Worker name and the message `X API request rejected`. Check the endpoint, status, response format, recognized [X problem types](https://docs.x.com/openapi.json) and numeric codes. The `signals` field lists keyword matches that can help interpret an error. A value of `none` means no known signal matched. `cloudflareChallenge` checks the [challenge header](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/detect-response/). `xTransaction` records whether the response included a transaction header.

Use `problemTypes` to distinguish causes within a broad Cortado error kind. For HTTP 403 with `spend-cap-reached`, check the [X spending limit](https://docs.x.com/x-api/getting-started/pricing#spending-limits) for the current billing cycle. Changing Cortado's daily budget or reconnecting the MCP client cannot reset that limit.

For connection and timeout errors, filter by `X API transport failure`. Cortado logs a fixed category for the exception and omits its free-form message. Both events omit request URLs, search terms, identifiers, credentials and raw response bodies. The Worker disables invocation logs and traces and redacts URL query strings. A cached read can complete without producing either event.

## Contributing and license

For bug reports, patches, and test fixtures, see the [contribution guide](CONTRIBUTING.md). The server code is available under the [MIT License](LICENSE). Posts, Articles, and media belong to their respective rights holders.
