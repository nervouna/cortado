import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SERVER_NAME, SERVER_VERSION } from "./meta.js";
import { readPost, readReplies, readThread } from "./reader.js";
import { XApi } from "./x.js";

const url = z.string().min(1).max(2048).describe("The X or Twitter URL.");
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };

async function markdown(read: () => Promise<string>) {
  try {
    return { content: [{ type: "text" as const, text: await read() }] };
  } catch (error) {
    const text = error instanceof Error ? error.message : "Cortado could not complete this read.";
    return { isError: true, content: [{ type: "text" as const, text }] };
  }
}

export function createServer(env: Env): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const api = new XApi(env);
  server.registerTool(
    "read_post",
    {
      title: "Read a post or Article",
      description:
        "Read a public X post or Article as sourced Markdown. For a long result, pass the offset supplied at the end of the previous page.",
      inputSchema: z.object({ url, offset: z.number().int().nonnegative().optional() }),
      annotations,
    },
    ({ url, offset }) => markdown(() => readPost(api, url, undefined, offset)),
  );
  server.registerTool(
    "read_thread",
    {
      title: "Read an author's thread",
      description: "Follow the selected author's contiguous self-replies around this post.",
      inputSchema: z.object({ url }),
      annotations,
    },
    ({ url }) => markdown(() => readThread(api, url)),
  );
  server.registerTool(
    "read_replies",
    {
      title: "Read a reply discussion",
      description:
        "Read direct replies, optionally with second-level replies. Sort a bounded sample by engagement or newest first. The limit includes nested replies.",
      inputSchema: z.object({
        url,
        sort: z.enum(["popular", "recent"]).optional(),
        limit: z.number().int().min(1).max(20).optional(),
        include_nested: z.boolean().optional(),
      }),
      annotations,
    },
    ({ url, ...options }) => markdown(() => readReplies(api, url, options)),
  );
  return server;
}
