import { reset, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readCollection } from "../src/collection-cache.js";
import { readReplies, readThread } from "../src/reader.js";
import { XApi, XReadError } from "../src/x.js";

const rootUrl = "https://x.com/author/status/20";
const user = { id: "7", name: "Author", username: "author" };
const minute = 60_000;
beforeEach(reset);
afterEach(() => vi.restoreAllMocks());

function post(id: string, text: string, created: number) {
  return {
    id,
    text,
    author_id: "7",
    conversation_id: "20",
    created_at: new Date(created).toISOString(),
    referenced_posts: id === "20" ? [] : [{ type: "replied_to", id: "20" }],
  };
}

function search(id: string, text: string, next?: string) {
  return Response.json({
    data: [post(id, text, Date.now())],
    includes: { users: [user] },
    meta: { next_token: next },
  });
}

async function leaveBudget(micros: number) {
  const budget = env.PAID_BUDGET.getByName("x-reads");
  const used = await runInDurableObject(budget, (_instance, state) => {
    return state.storage.sql
      .exec<{ used: number }>("SELECT SUM(micros) AS used FROM reservations")
      .one().used;
  });
  const remaining = Number(env.DAILY_BUDGET_CENTS) * 10_000 - used;
  expect(await budget.reserve(remaining - micros)).toBeTruthy();
}

it("replays a complete reply result when a refreshed first page changes its cursor and the budget runs out", async () => {
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const root = post("20", "Root", start);
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: root }))
    .mockResolvedValueOnce(search("21", "Original first page", "old-cursor"))
    .mockResolvedValueOnce(search("22", "Original second page"));
  function replies(api: XApi, url: string, limit = 8) {
    const options = { sort: "recent", limit } as const;
    return readCollection(env.X_CACHE, api, "read_replies", url, options, () =>
      readReplies(api, url, options),
    );
  }
  const original = await replies(new XApi(env, fetcher), rootUrl);
  expect(original).toContain("Original first page");
  expect(original).toContain("Original second page");
  const { keys } = await env.X_CACHE.list({ prefix: "collection:v1:" });
  expect(keys).toHaveLength(1);
  const key = keys[0]?.name ?? "";
  const saved = await env.X_CACHE.get(key);
  expect(JSON.parse(saved ?? "{}").cachedAt).toBe(start);

  clock.mockReturnValue(start + 31 * minute);
  await leaveBudget(305_000);
  fetcher
    .mockResolvedValueOnce(Response.json({ data: root }))
    .mockResolvedValueOnce(search("23", "New first page", "new-cursor"));
  const api = new XApi(env, fetcher);
  const result = await replies(api, "https://mobile.twitter.com/author/status/20?s=20");
  expect(result).toBe(original);
  expect(api.staleSince).toBe(start);
  expect(fetcher).toHaveBeenCalledTimes(5);
  expect(await env.X_CACHE.get(key)).toBe(saved);
  await expect(replies(new XApi(env, fetcher), rootUrl, 3)).rejects.toMatchObject({
    localBudgetExhausted: true,
  });
  expect(fetcher).toHaveBeenCalledTimes(5);
});

it.each([false, true])(
  "checks visibility before replaying a thread that crosses the recent-to-archive boundary (deleted=%s)",
  async (deleted) => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const justUnderSixDays = start - 6 * 24 * 60 * minute + minute;
    const root = post("20", "First in thread", justUnderSixDays);
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: root, includes: { users: [user] } }))
      .mockResolvedValueOnce(search("21", "Second in thread"));
    const thread = (api: XApi) =>
      readCollection(env.X_CACHE, api, "read_thread", rootUrl, {}, () => readThread(api, rootUrl));
    const original = await thread(new XApi(env, fetcher));
    expect(original).toContain("Second in thread");
    clock.mockReturnValue(start + 2 * minute);
    if (deleted) {
      vi.spyOn(console, "error").mockImplementation(() => {});
      fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
      await expect(new XApi(env, fetcher, "refresh").lookup("21")).rejects.toMatchObject({
        kind: "unavailable",
      });
    }
    await leaveBudget(0);
    const api = new XApi(env, fetcher);
    if (deleted) {
      await expect(thread(api)).rejects.toMatchObject({ localBudgetExhausted: true });
      expect(api.staleSince).toBeUndefined();
    } else {
      expect(await thread(api)).toBe(original);
      expect(api.staleSince).toBe(start);
    }
    expect(fetcher).toHaveBeenCalledTimes(deleted ? 3 : 2);
  },
);

it("keeps the reader result when a backup write fails and avoids identical rewrites", async () => {
  const api = new XApi(env);
  api.oldestUsedAt = Date.now();
  api.usedPostIds.add("20");
  const puts = vi.spyOn(env.X_CACHE, "put");
  puts.mockRejectedValueOnce(new Error("KV write temporarily unavailable"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const call = () =>
    readCollection(env.X_CACHE, api, "read_thread", rootUrl, {}, async () => "Thread");
  expect(await call()).toBe("Thread");
  expect(await call()).toBe("Thread");
  expect(await call()).toBe("Thread");
  expect(puts).toHaveBeenCalledTimes(2);
  const denied = new XReadError("budget", "Upstream credits depleted");
  await expect(
    readCollection(env.X_CACHE, api, "read_thread", rootUrl, {}, async () => {
      throw denied;
    }),
  ).rejects.toBe(denied);
});

it("dates a new thread snapshot from the oldest source and never extends its retention", async () => {
  const start = Date.now();
  const oldest = start - 23 * 60 * minute;
  const clock = vi.spyOn(Date, "now").mockReturnValue(oldest);
  const root = post("20", "Retained root", oldest);
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: root, includes: { users: [user] } }))
    .mockResolvedValueOnce(search("21", "New response"));
  await new XApi(env, fetcher).lookup("20");
  clock.mockReturnValue(start);
  const thread = () => {
    const api = new XApi(env, fetcher);
    return readCollection(env.X_CACHE, api, "read_thread", rootUrl, {}, () =>
      readThread(api, rootUrl),
    );
  };
  expect(await thread()).toContain("New response");
  const { keys } = await env.X_CACHE.list({ prefix: "collection:v1:" });
  expect(keys).toHaveLength(1);
  const key = keys[0];
  if (!key) throw new Error("Missing collection snapshot");
  const snapshot = await env.X_CACHE.get<{ cachedAt: number }>(key.name, "json");
  expect(snapshot?.cachedAt).toBe(oldest);
  expect(key.expiration).toBe(Math.floor(oldest / 1000) + 7 * 86_400 + 1_800);
  clock.mockReturnValue(oldest + (7 * 24 * 60 + 31) * minute);
  await leaveBudget(0);
  await expect(thread()).rejects.toMatchObject({ localBudgetExhausted: true });
  expect(fetcher).toHaveBeenCalledTimes(2);
});
