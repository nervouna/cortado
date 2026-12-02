import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import {
  POST_FRESH_SECONDS,
  STALE_RETENTION_SECONDS,
  unavailableCacheKey,
} from "../src/cache-policy.js";
import { renderPost } from "../src/content.js";
import { FallbackCache, fallbackCacheKey, fetchFallback } from "../src/fallback.js";
import { SERVER_VERSION } from "../src/meta.js";
import { readPost } from "../src/reader.js";
import { XApi, XReadError } from "../src/x.js";

const raw = {
  type: "status",
  id: "123",
  author: { id: "5", name: "Faye", screen_name: "faye" },
  created_at: "Tue Mar 21 20:50:14 +0000 2006",
  likes: 0,
  text: "https://t.co/a",
  raw_text: {
    facets: [
      { type: "url", original: "https://t.co/a", replacement: "https://news.example/story" },
    ],
  },
  media: { photos: [{ type: "photo", url: "https://cdn.example/photo.jpg", altText: "Tree" }] },
  article: {
    id: "10",
    title: "A garden",
    preview_text: "Excerpt",
    content: {
      blocks: [
        { type: "header-two", text: "Seeds" },
        { type: "unstyled", text: "Sow in rows." },
        { type: "atomic", text: " ", entityRanges: [{ key: 0 }] },
      ],
      entityMap: [{ key: "0", value: { type: "MARKDOWN", data: { markdown: "More **notes**" } } }],
    },
    media_entities: [{ media_info: { original_img_url: "https://cdn.example/seeds.jpg" } }],
  },
  quote: {
    type: "status",
    id: "20",
    author: { id: "3", screen_name: "tea", name: "Tea" },
    text: "Yes.",
  },
};

describe("FxTwitter single-post fallback", () => {
  it("requests one JSON status without credentials and attributes the article, media and quote", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ code: 200, status: raw }));
    const result = await fetchFallback("123", fetcher);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.fxtwitter.com/2/status/123",
      expect.objectContaining({
        headers: {
          Accept: "application/json",
          "User-Agent": `Cortado/${SERVER_VERSION} (+https://github.com/nervouna/cortado)`,
        },
        redirect: "manual",
      }),
    );
    const markdown = renderPost(result);
    for (const expected of [
      "Source: FxTwitter",
      "Faye (@faye)",
      "2006-03-21T20:50:14.000Z",
      "0 likes",
      "https://news.example/story",
      "### A garden",
      "#### Seeds",
      "Sow in rows.",
      "More **notes**",
      "https://cdn.example/seeds.jpg",
      "alt: Tree",
      "> Yes.",
    ])
      expect(markdown).toContain(expected);
    for (const absent of ["raw_text", "Excerpt", "t.co"]) expect(markdown).not.toContain(absent);
  });

  it.each([
    [401, {}, /rejected the request \(status 401\)/],
    [403, {}, /rejected the request \(status 403\)/],
    [403, { type: "tombstone", reason: "private" }, /post is protected/],
    [404, { reason: "deleted" }, /was deleted/],
    [404, {}, /deleted or does not exist/],
    [429, {}, /rate limited/],
    [500, {}, /could not return/],
    [200, { ...raw, author: { protected: true } }, /post is protected/],
    [200, { ...raw, id: "wrong" }, /could not return/],
    [200, { type: "tombstone", reason: "suspended" }, /unavailable/],
  ] as const)("explains provider outcome %s", async (code, status, message) => {
    await expect(
      fetchFallback("123", async () => Response.json({ code, status }, { status: code })),
    ).rejects.toThrow(message);
  });

  it("returns a readable error for invalid JSON, IO failure and an invalid id", async () => {
    await expect(fetchFallback("123", async () => new Response("Bad gateway"))).rejects.toThrow(
      "readable public post",
    );
    await expect(
      fetchFallback("123", async () => {
        throw new Error("network");
      }),
    ).rejects.toThrow("could not reach");
    const fetcher = vi.fn<typeof fetch>();
    await expect(fetchFallback("bogus", fetcher)).rejects.toThrow("Invalid X post ID");
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("FxTwitter snapshots", () => {
  beforeEach(reset);

  const url = "https://x.com/i/web/status/123";
  const day = POST_FRESH_SECONDS * 1000;

  function fixtures() {
    const upstream = vi.fn<typeof fetch>();
    const cache = new FallbackCache(env.X_CACHE, (id) => fetchFallback(id, upstream));
    const x = {
      lookup: vi.fn<XApi["lookup"]>(),
      search: vi.fn<XApi["search"]>(),
      staleSince: undefined as number | undefined,
    };
    return { upstream, cache, x };
  }

  async function save(cache: FallbackCache, upstream: Mock<typeof fetch>, age: number) {
    upstream.mockResolvedValueOnce(Response.json({ code: 200, status: raw }));
    const post = await cache.read("123");
    const cachedAt = Date.now() - age;
    await env.X_CACHE.put(fallbackCacheKey("123"), JSON.stringify({ post, cachedAt }));
    return { post, cachedAt };
  }

  it("reuses a free read for 24 hours and refreshes it after that", async () => {
    const { upstream, cache } = fixtures();
    const { post } = await save(cache, upstream, day - 60_000);
    expect(await cache.read("123")).toEqual(post);
    expect(upstream).toHaveBeenCalledTimes(1);
    await env.X_CACHE.put(
      fallbackCacheKey("123"),
      JSON.stringify({ post, cachedAt: Date.now() - day - 1 }),
    );
    upstream.mockResolvedValueOnce(Response.json({ code: 200, status: { ...raw, likes: 42 } }));
    expect((await cache.read("123")).metrics.likes).toBe(42);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("avoids another paid lookup after a successful fallback and prefers a later official snapshot", async () => {
    const { upstream, cache } = fixtures();
    upstream.mockResolvedValueOnce(Response.json({ code: 200, status: raw }));
    const official = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const first = await readPost(new XApi(env, official), url, cache);
    expect(first).toContain("Source: FxTwitter");
    const snapshot = await cache.cached("123");
    await env.X_CACHE.put(
      fallbackCacheKey("123"),
      JSON.stringify({ post: snapshot?.post, cachedAt: Date.now() - 600_000 }),
    );
    const second = await readPost(
      new XApi(env, official),
      "https://mobile.twitter.com/faye/status/123?s=20",
      cache,
    );
    expect(second).toBe(first);
    expect(official).toHaveBeenCalledTimes(1);
    expect(upstream).toHaveBeenCalledTimes(1);

    official.mockResolvedValueOnce(
      Response.json({
        data: { id: "123", author_id: "5", text: "New official body." },
        includes: { users: [{ id: "5", username: "faye" }] },
      }),
    );
    await new XApi(env, official, "refresh").lookup("123");
    const newest = await readPost(new XApi(env, official), url, cache);
    expect(newest).toContain("Source: X API");
    expect(newest).toContain("New official body.");
    expect(official).toHaveBeenCalledTimes(2);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("removes a known unavailable quote from an otherwise usable fallback snapshot", async () => {
    const { upstream, cache } = fixtures();
    await save(cache, upstream, day / 2);
    await env.X_CACHE.put(unavailableCacheKey("20"), JSON.stringify(Date.now()));
    const result = await readPost(new XApi(env, vi.fn<typeof fetch>()), url, cache);
    expect(result).toContain("Source: FxTwitter");
    expect(result).toContain("Quoted post unavailable");
    expect(result).not.toContain("Yes.");
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("serves a saved fallback when the local budget denies an uncached official lookup", async () => {
    const { upstream, cache, x } = fixtures();
    const { cachedAt } = await save(cache, upstream, day * 2);
    x.lookup.mockRejectedValue(new XReadError("budget", "Daily budget exhausted", true));
    const markdown = await readPost(x, url, cache);
    expect(markdown).toContain("Source: FxTwitter");
    expect(markdown).toContain("Sow in rows.");
    expect(x.staleSince).toBe(cachedAt);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("retains an official snapshot with a body and uses a matching cached fallback for a title", async () => {
    const { upstream, cache, x } = fixtures();
    const { post, cachedAt } = await save(cache, upstream, day * 2);
    const article = { id: "10", title: "A garden", text: "Official Article body." };
    const publisher = { ...post, source: "X API" as const, quoteId: undefined, quote: undefined };
    x.staleSince = cachedAt + 10_000;
    x.lookup.mockResolvedValueOnce({ ...publisher, article });
    expect(await readPost(x, url, cache)).toContain("Official Article body.");
    x.lookup.mockResolvedValueOnce({ ...publisher, article: { ...article, text: "" } });
    expect(await readPost(x, url, cache)).toContain("Source: FxTwitter");
    expect(x.staleSince).toBe(cachedAt);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("preserves upstream budget errors and expires the saved fallback after eight days", async () => {
    const { upstream, cache, x } = fixtures();
    const { post } = await save(cache, upstream, day * 2);
    const denied = new XReadError("budget", "X credits exhausted");
    x.lookup.mockRejectedValueOnce(denied);
    await expect(readPost(x, url, cache)).rejects.toBe(denied);
    await env.X_CACHE.put(
      fallbackCacheKey("123"),
      JSON.stringify({ post, cachedAt: Date.now() - day - STALE_RETENTION_SECONDS * 1000 }),
    );
    const local = new XReadError("budget", "Daily budget exhausted", true);
    x.lookup.mockRejectedValueOnce(local);
    await expect(readPost(x, url, cache)).rejects.toBe(local);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("removes the saved post when FxTwitter reports it private or X reports it missing", async () => {
    const { upstream, cache } = fixtures();
    await save(cache, upstream, day * 2);
    upstream.mockResolvedValueOnce(
      Response.json({ code: 403, status: { reason: "private" } }, { status: 403 }),
    );
    await expect(cache.read("123")).rejects.toThrow(/protected/);
    expect(await cache.cached("123")).toBeNull();
    await save(cache, upstream, day * 2);
    const official = new XApi(env, async () => Response.json({}, { status: 404 }));
    await expect(readPost(official, url, cache)).rejects.toThrow(/could not find/);
    expect(await cache.cached("123")).toBeNull();
    expect(upstream).toHaveBeenCalledTimes(3);
  });
});
