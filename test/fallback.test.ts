import { describe, expect, it, vi } from "vitest";
import { renderPost } from "../src/content.js";
import { fetchFallback } from "../src/fallback.js";
import { SERVER_VERSION } from "../src/meta.js";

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
