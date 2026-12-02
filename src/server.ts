import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { readCollection } from "./collection-cache.js";
import { FallbackCache } from "./fallback.js";
import { SERVER_NAME, SERVER_VERSION } from "./meta.js";
import { readPost, readReplies, readThread } from "./reader.js";
import { XApi } from "./x.js";

const url = z.string().min(1).max(2048).describe("The X or Twitter URL.");
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const readModeKey = "io.github.nervouna.cortado/read-mode";
const readStatsKey = "io.github.nervouna.cortado/read-stats";

function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

async function markdown(api: XApi, read: (api: XApi) => Promise<string>) {
  try {
    let text = await read(api);
    if (api.staleSince !== undefined) {
      const timestamp = new Date(api.staleSince).toISOString();
      text += `\n\n> **Stale cache.** The remaining daily budget could not cover a refresh. The oldest snapshot that could not be refreshed was cached at ${timestamp}.`;
    }
    return { content: [{ type: "text" as const, text }] };
  } catch (error) {
    const text = error instanceof Error ? error.message : "Cortado could not complete this read.";
    return toolError(text);
  }
}

export function createServer(env: Env): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  server.registerTool(
    "read_post",
    {
      title: "Read a post or Article",
      description:
        "Read a public X post or Article as sourced Markdown. For a long result, pass the offset supplied at the end of the previous page.",
      inputSchema: z.object({ url, offset: z.number().int().nonnegative().optional() }),
      annotations,
    },
    async ({ url, offset }, ctx) => {
      const mode = ctx.mcpReq._meta?.[readModeKey];
      if (mode !== undefined) {
        if (!ctx.http?.authInfo)
          return toolError("Read mode requires an authenticated MCP request.");
        if (mode !== "refresh" && mode !== "cache-only") {
          return {
            ...toolError("Unsupported read mode. Use refresh or cache-only."),
            _meta: { [readStatsKey]: { upstreamRequests: 0, cacheHits: 0 } },
          };
        }
      }
      const requestApi = new XApi(env, undefined, mode);
      const fallback = mode === undefined ? new FallbackCache(env.X_CACHE) : null;
      const result = await markdown(requestApi, (api) => readPost(api, url, fallback, offset));
      if (mode === undefined) return result;
      return { ...result, _meta: { [readStatsKey]: requestApi.readStats } };
    },
  );
  server.registerTool(
    "read_thread",
    {
      title: "Read an author's thread",
      description:
        "Follow the author's contiguous self-replies. Articles appear as titles and links.",
      inputSchema: z.object({ url }),
      annotations,
    },
    ({ url }) =>
      markdown(new XApi(env), (api) =>
        readCollection(env.X_CACHE, api, "read_thread", url, {}, () => readThread(api, url)),
      ),
  );
  server.registerTool(
    "read_replies",
    {
      title: "Read a reply discussion",
      description:
        "Read public replies with bot requests filtered. Popular ranks up to 100 X relevance candidates by engagement. Recent shows newest first. Search coverage is reported for each level. The limit includes nested replies.",
      inputSchema: z.object({
        url,
        sort: z.enum(["popular", "recent"]).optional(),
        limit: z.number().int().min(1).max(20).optional(),
        include_nested: z.boolean().optional(),
      }),
      annotations,
    },
    ({ url, ...options }) =>
      markdown(new XApi(env), (api) =>
        readCollection(env.X_CACHE, api, "read_replies", url, options, () =>
          readReplies(api, url, options),
        ),
      ),
  );
  return server;
}
