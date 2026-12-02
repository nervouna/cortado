import { reset, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  type CallToolResult,
  Client,
  type JSONValue,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServer } from "../src/server.js";

const modeKey = "io.github.nervouna.cortado/read-mode";
const statsKey = "io.github.nervouna.cortado/read-stats";
const upstream = vi.fn<typeof fetch>();
let client: Client;

beforeEach(async () => {
  await reset();
  upstream.mockReset().mockRejectedValue(new Error("Unexpected fixture request"));
  vi.stubGlobal("fetch", upstream);
  const handler = createMcpHandler(() => createServer(env));
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", env.PUBLIC_ORIGIN), {
    fetch(input, init) {
      const request = new Request(input instanceof Request ? input.url : String(input), init);
      return handler.fetch(request, {
        authInfo: { token: "test", clientId: "read-mode-test", scopes: [] },
      });
    },
  });
  client = new Client({ name: "read-mode-test", version: "1.0" });
  await client.connect(transport);
});

afterEach(async () => {
  await client.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function read(id: string, mode?: JSONValue) {
  return client.callTool({
    name: "read_post",
    arguments: { url: `https://x.com/i/web/status/${id}` },
    _meta: mode === undefined ? {} : { [modeKey]: mode },
  });
}

function post(id: string, text: string, extra: Record<string, unknown> = {}) {
  return Response.json({
    data: { id, text, author_id: "7", created_at: "2026-01-01T00:00:00Z", ...extra },
    includes: { users: [{ id: "7", name: "Reader", username: "reader" }] },
  });
}

async function reservations() {
  const budget = env.PAID_BUDGET.getByName("x-reads");
  return runInDurableObject(budget, (_instance, state) => {
    return state.storage.sql.exec("SELECT COUNT(*) AS count FROM reservations").one().count;
  });
}

async function exhaustBudget() {
  const budget = env.PAID_BUDGET.getByName("x-reads");
  const used = await runInDurableObject(budget, (_instance, state) => {
    return state.storage.sql
      .exec<{ used: number }>("SELECT SUM(micros) AS used FROM reservations")
      .one().used;
  });
  expect(await budget.reserve(Number(env.DAILY_BUDGET_CENTS) * 10_000 - used)).toBeTruthy();
}

async function setCacheTimes(times: Record<string, number | undefined>) {
  const { keys } = await env.X_CACHE.list({ prefix: "x:v1:" });
  const changed = [];
  for (const { name } of keys) {
    const entry = await env.X_CACHE.get<{ page: { posts: { id: string }[] } }>(name, "json");
    const id = entry?.page?.posts[0]?.id;
    if (!entry || !id || !Object.hasOwn(times, id)) continue;
    await env.X_CACHE.put(name, JSON.stringify({ ...entry, cachedAt: times[id] }));
    changed.push(id);
  }
  expect(changed.sort()).toEqual(Object.keys(times).sort());
}

function markdown(result: CallToolResult): string {
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("Expected a Markdown tool response");
  expect(result.isError, block.text).toBeFalsy();
  return block.text;
}

it("refreshes the primary lookup over X despite its KV entry and serves that version from KV", async () => {
  upstream
    .mockResolvedValueOnce(post("20", "Old fixture"))
    .mockResolvedValueOnce(post("20", "Updated fixture"));
  const ordinary = await read("20");
  expect(ordinary.content).toEqual([
    { type: "text", text: expect.stringContaining("Old fixture") },
  ]);
  expect(ordinary._meta?.[statsKey]).toBeUndefined();
  const refreshed = await read("20", "refresh");
  expect(refreshed.content).toEqual([
    { type: "text", text: expect.stringContaining("Updated fixture") },
  ]);
  expect(refreshed._meta?.[statsKey]).toEqual({ upstreamRequests: 1, cacheHits: 0 });
  const cached = await read("20", "cache-only");
  expect(cached.content).toEqual(refreshed.content);
  expect(cached._meta?.[statsKey]).toEqual({ upstreamRequests: 0, cacheHits: 1 });
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(await reservations()).toBe(2);
});

it.each(["cache-only", "refresh-all", null, false])(
  "rejects a cache miss or invalid mode %j without reserving funds or contacting either provider",
  async (mode) => {
    const result = await read("20", mode);
    expect(result.isError).toBe(true);
    const expected = mode === "cache-only" ? /cache/i : /unsupported read mode/i;
    expect(result.content).toEqual([{ type: "text", text: expect.stringMatching(expected) }]);
    expect(result._meta?.[statsKey]).toEqual({ upstreamRequests: 0, cacheHits: 0 });
    expect(upstream).not.toHaveBeenCalled();
    expect(await reservations()).toBe(0);
  },
);

it("counts cached negative results as hits and lets a fresh lookup replace them", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  upstream.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const missing = await read("20", "refresh");
  expect(missing.isError).toBe(true);
  expect(missing._meta?.[statsKey]).toEqual({ upstreamRequests: 1, cacheHits: 0 });
  const cached = await read("20", "cache-only");
  expect(cached.content).toEqual(missing.content);
  expect(cached.isError).toBe(true);
  expect(cached._meta?.[statsKey]).toEqual({ upstreamRequests: 0, cacheHits: 1 });
  upstream.mockResolvedValueOnce(post("20", "Available again"));
  const recovered = await read("20", "refresh");
  expect(recovered.content).toEqual([
    { type: "text", text: expect.stringContaining("Available again") },
  ]);
  expect(recovered._meta?.[statsKey]).toEqual({ upstreamRequests: 1, cacheHits: 0 });
  expect(upstream).toHaveBeenCalledTimes(2);
});

it("does not spend the one refresh lookup on an uncached Article search", async () => {
  const result = await client.callTool({
    name: "read_post",
    arguments: { url: "https://x.com/i/article/29" },
    _meta: { [modeKey]: "refresh" },
  });
  expect(result.isError).toBe(true);
  expect(result._meta?.[statsKey]).toEqual({ upstreamRequests: 0, cacheHits: 0 });
  expect(upstream).not.toHaveBeenCalled();
  expect(await reservations()).toBe(0);
});

it("counts a rejected upstream lookup and never tries FxTwitter in refresh mode", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  upstream.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const result = await read("20", "refresh");
  expect(result.isError).toBe(true);
  expect(result._meta?.[statsKey]).toEqual({ upstreamRequests: 1, cacheHits: 0 });
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(await reservations()).toBe(1);
});

it("reports no dispatch when the remaining budget cannot admit a refresh", async () => {
  const budget = env.PAID_BUDGET.getByName("x-reads");
  expect(await budget.reserve(Number(env.DAILY_BUDGET_CENTS) * 10_000)).toBeTruthy();
  const result = await read("20", "refresh");
  expect(result.isError).toBe(true);
  expect(result._meta?.[statsKey]).toEqual({ upstreamRequests: 0, cacheHits: 0 });
  expect(upstream).not.toHaveBeenCalled();
});

it("requires KV for a follow-up quote lookup and keeps concurrent reads independent", async () => {
  const quote = { referenced_posts: [{ type: "quoted", id: "21" }] };
  upstream.mockResolvedValueOnce(post("20", "Quoting post", quote));
  const missingQuote = await read("20", "refresh");
  expect(missingQuote.isError).toBe(true);
  expect(missingQuote._meta?.[statsKey]).toEqual({ upstreamRequests: 1, cacheHits: 0 });
  expect(upstream).toHaveBeenCalledTimes(1);
  const cachedRoot = await read("20", "cache-only");
  expect(cachedRoot.isError).toBe(true);
  expect(cachedRoot._meta?.[statsKey]).toEqual({ upstreamRequests: 0, cacheHits: 1 });
  upstream.mockResolvedValueOnce(post("21", "Quoted fixture"));
  const hydrated = await read("20");
  expect(hydrated.content).toEqual([
    { type: "text", text: expect.stringContaining("Quoted fixture") },
  ]);
  upstream.mockResolvedValueOnce(post("20", "Updated quoting post", quote));
  const [refresh, cached] = await Promise.all([read("20", "refresh"), read("20", "cache-only")]);
  expect(refresh.content).toEqual([
    { type: "text", text: expect.stringContaining("Quoted fixture") },
  ]);
  expect(refresh._meta?.[statsKey]).toEqual({ upstreamRequests: 1, cacheHits: 1 });
  expect(cached._meta?.[statsKey]).toEqual({ upstreamRequests: 0, cacheHits: 2 });
  expect(upstream).toHaveBeenCalledTimes(3);
  expect(await reservations()).toBe(3);
});

it("does not fetch a missing Article body from FxTwitter in either controlled mode", async () => {
  upstream.mockResolvedValueOnce(
    post("20", "Publishing post", { article: { id: "29", title: "Article title" } }),
  );
  const refreshed = await read("20", "refresh");
  expect(refreshed.content).toEqual([
    { type: "text", text: expect.stringContaining("Article body unavailable") },
  ]);
  const cached = await read("20", "cache-only");
  expect(cached.content).toEqual(refreshed.content);
  expect(cached._meta?.[statsKey]).toEqual({ upstreamRequests: 0, cacheHits: 1 });
  expect(upstream).toHaveBeenCalledTimes(1);
});

it.each([
  { name: "read_post", rootAgeMinutes: 24 * 60 + 1, staleAgeMinutes: 24 * 60 + 1 },
  { name: "read_thread", rootAgeMinutes: 20 * 60, staleAgeMinutes: 60 },
  { name: "read_replies", rootAgeMinutes: 31, staleAgeMinutes: 32 },
])(
  "labels $name with the oldest snapshot that could not be refreshed",
  async ({ name, rootAgeMinutes, staleAgeMinutes }) => {
    const url = "https://x.com/i/web/status/20";
    const args = name === "read_replies" ? { url, sort: "recent" } : { url };
    const root =
      name === "read_replies"
        ? Response.json({ data: { id: "20", created_at: "2026-01-01T00:00:00Z" } })
        : post("20", "Original fixture", { conversation_id: "20" });
    upstream.mockResolvedValueOnce(root);
    if (name !== "read_post") {
      upstream.mockResolvedValueOnce(
        Response.json({
          data: [
            {
              id: "21",
              text: "Reply fixture",
              author_id: "7",
              conversation_id: "20",
              created_at: "2026-01-02T00:00:00Z",
              referenced_posts: [{ type: "replied_to", id: "20" }],
            },
          ],
          includes: { users: [{ id: "7", name: "Reader", username: "reader" }] },
        }),
      );
    }
    const call = () => client.callTool({ name, arguments: args });
    const live = markdown(await call());
    const expected = name === "read_post" ? "Original fixture" : "Reply fixture";
    expect(live).toContain(expected);
    expect(live).not.toMatch(/stale cache/i);
    const minute = 60_000;
    const now = Date.now();
    const targetTime = now - rootAgeMinutes * minute;
    const oldest = now - staleAgeMinutes * minute;
    await setCacheTimes(
      name === "read_post" ? { "20": targetTime } : { "20": targetTime, "21": oldest },
    );
    if (name === "read_replies") {
      const pages = await env.X_CACHE.list({ prefix: "x:v1:" });
      for (const key of pages.keys) await env.X_CACHE.delete(key.name);
      const snapshots = await env.X_CACHE.list({ prefix: "collection:v1:" });
      const key = snapshots.keys[0]?.name;
      if (!key) throw new Error("Expected a saved reply discussion");
      const snapshot = await env.X_CACHE.get<Record<string, unknown>>(key, "json");
      await env.X_CACHE.put(key, JSON.stringify({ ...snapshot, cachedAt: oldest }));
    }
    upstream.mockResolvedValueOnce(post("23", "Fresh fixture"));
    await read("23");
    await exhaustBudget();
    const initialFetches = upstream.mock.calls.length;
    const [stale, fresh] = await Promise.all([call(), read("23")]);
    const staleText = markdown(stale);
    expect(staleText).toContain(live);
    expect(staleText).toMatch(/stale cache/i);
    expect(staleText).toMatch(/daily budget/i);
    expect(staleText).toContain(
      `The oldest snapshot that could not be refreshed was cached at ${new Date(oldest).toISOString()}.`,
    );
    if (name === "read_thread") expect(staleText).not.toContain(new Date(targetTime).toISOString());
    const freshText = markdown(fresh);
    expect(freshText).toContain("Fresh fixture");
    expect(freshText).not.toMatch(/stale cache/i);
    expect(upstream).toHaveBeenCalledTimes(initialFetches);
    if (name === "read_post") {
      for (const mode of ["refresh", "cache-only"]) {
        const strict = await read("20", mode);
        expect(strict.isError).toBe(true);
        expect(strict._meta?.[statsKey]).toEqual({ upstreamRequests: 0, cacheHits: 0 });
      }
      expect(upstream).toHaveBeenCalledTimes(initialFetches);
    }
  },
);

it("serves a legacy positive entry within its original KV expiry without a stale notice", async () => {
  upstream.mockResolvedValueOnce(post("20", "Legacy fixture"));
  await read("20");
  await setCacheTimes({ "20": undefined });
  await exhaustBudget();
  const text = markdown(await read("20"));
  expect(text).toContain("Legacy fixture");
  expect(text).not.toMatch(/stale cache/i);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it("reports invalid budget configuration without serving stale data or calling X or FxTwitter", async () => {
  upstream.mockResolvedValueOnce(post("20", "Expired fixture"));
  await read("20");
  await setCacheTimes({ "20": Date.now() - 25 * 3_600_000 });
  const budget = env.PAID_BUDGET.getByName("x-reads");
  await runInDurableObject(budget, (instance) => {
    vi.spyOn(Object.getPrototypeOf(instance), "admit").mockReturnValueOnce({ reason: "invalid" });
  });
  const result = await read("20");
  expect(result.isError).toBe(true);
  expect(result.content).toEqual([
    { type: "text", text: expect.stringMatching(/budget is invalid/i) },
  ]);
  expect(upstream).toHaveBeenCalledTimes(1);
});
