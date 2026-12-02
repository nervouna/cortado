import { assert, describe, expect, it } from "vitest";
import { matchesArticle, normalizePosts, renderPost } from "../src/content.js";

const post = {
  id: "120",
  author_id: "5",
  created_at: "2025-09-19T08:30:00.000Z",
  conversation_id: "101",
  text: "Truncated",
  note_post: {
    text: "🚀 https://t.co/aBC and https://t.co/aBCD",
    entities: {
      urls: [
        {
          url: "https://t.co/aBC",
          expanded_url: "https://origin.example",
          unwound_url: "https://long.example/complete",
        },
        { url: "https://t.co/aBCD", expanded_url: "https://other.example/page" },
      ],
    },
  },
  referenced_posts: [
    { type: "replied_to", id: "101" },
    { type: "quoted", id: "40" },
  ],
  public_metrics: {
    like_count: 11,
    reply_count: 0,
    repost_count: 12,
    quote_count: 1,
    impression_count: 100,
  },
  attachments: { media_keys: ["photo", "video", "gif"] },
};

const includes = {
  users: [
    { id: "5", name: "Cal", username: "cal" },
    { id: "6", name: "Lee", username: "lee" },
  ],
  posts: [
    {
      id: "40",
      author_id: "6",
      text: "Quoted body",
      referenced_posts: [{ type: "quoted", id: "120" }],
    },
  ],
  media: [
    {
      media_key: "photo",
      type: "photo",
      url: "https://cdn.example/photo.jpg",
      alt_text: "Red barn",
    },
    {
      media_key: "video",
      type: "video",
      preview_image_url: "https://cdn.example/thumb.jpg",
      variants: [
        { content_type: "application/x-mpegURL", url: "https://cdn.example/video.m3u8" },
        { content_type: "video/mp4", bit_rate: 2500, url: "https://cdn.example/high.mp4" },
        { content_type: "video/mp4", bit_rate: 400, url: "https://cdn.example/low.mp4" },
      ],
    },
    { media_key: "gif", type: "animated_gif", preview_image_url: "https://cdn.example/gif.jpg" },
  ],
};

describe("official post rendering", () => {
  it("renders note text, metrics, media and one quoted post", () => {
    const [item] = normalizePosts({ data: post, includes });
    assert(item);
    expect(item).toMatchObject({ parentId: "101", conversationId: "101", authorId: "5" });
    const markdown = renderPost(item);
    for (const expected of [
      "Cal (@cal)",
      post.created_at,
      "Source: X API",
      "https://x.com/cal/status/120",
      "🚀 https://long.example/complete and https://other.example/page",
      "0 replies",
      "12 reposts",
      "> **Lee (@lee)**",
      "> Quoted body",
      "https://cdn.example/photo.jpg",
      "alt: Red barn",
      "https://cdn.example/high.mp4",
      "animated_gif preview: <https://cdn.example/gif.jpg>",
    ])
      expect(markdown).toContain(expected);
    for (const absent of ["t.co", "media_key", "low.mp4", "Truncated", "[object Object]"]) {
      expect(markdown).not.toContain(absent);
    }
  });

  it("supports search pages and legacy aliases, and labels unavailable quotes", () => {
    const result = normalizePosts({
      data: [
        {
          id: "6",
          note_tweet: { text: "Long note" },
          public_metrics: { retweet_count: 3 },
          referenced_tweets: [{ type: "quoted", id: "8" }],
        },
        { id: "7", text: "Other" },
      ],
    });
    expect(result.map((item) => item.id)).toEqual(["6", "7"]);
    const first = result[0];
    assert(first);
    const output = renderPost(first);
    expect(output).toContain("Long note");
    expect(output).toContain("3 reposts");
    expect(output).toContain("Quoted post unavailable: <https://x.com/i/web/status/8>");
    expect(output).not.toContain("0 likes");
  });

  it("renders Article text and resolves entities in the Article's own scope", () => {
    const [item] = normalizePosts({
      data: {
        id: "5",
        article: {
          id: "4",
          title: "A manual",
          text: "Refer to https://t.co/abc.",
          entities: {
            urls: [{ url: "https://t.co/abc", expanded_url: "https://manual.example/abc" }],
          },
        },
      },
    });
    assert(item);
    expect(renderPost(item)).toContain("### A manual\n\nRefer to https://manual.example/abc.");
    expect(matchesArticle(item, "4")).toBe(true);
    expect(matchesArticle(item, "5")).toBe(false);
  });

  it("requires attached Article metadata and verifies the Article ID independently of body mentions", () => {
    const link = "https://mobile.x.com/i/article/8?s=20";
    const [mention, linked, wrong, ambiguous] = normalizePosts({
      data: [
        { id: "1", text: link },
        { id: "2", text: link, article: { title: "Unknown body" } },
        { id: "3", text: link, article: { id: "3" } },
        { id: "4", text: `See ${link}`, article: { title: "Another essay" } },
      ],
    });
    assert(mention && linked && wrong && ambiguous);
    expect(matchesArticle(mention, "8")).toBe(false);
    expect(matchesArticle(linked, "8")).toBe(true);
    expect(matchesArticle(wrong, "8")).toBe(false);
    expect(matchesArticle(ambiguous, "8")).toBe(false);
    expect(renderPost(linked)).toContain("Article body unavailable");
  });

  it("resolves Article cover and inline media, and never renders withheld quote text", () => {
    const [item] = normalizePosts({
      data: {
        id: "12",
        text: "See this.",
        referenced_posts: [{ type: "quoted", id: "30" }],
        article: {
          id: "45",
          cover_media: { media_key: "photo" },
          media_entities: ["photo", "video"],
        },
      },
      includes: {
        ...includes,
        posts: [{ id: "30", text: "Withheld content", withheld: { country_codes: ["US"] } }],
      },
    });
    assert(item);
    expect(item.media).toHaveLength(2);
    expect(item.media.map((item) => item.url)).toEqual([
      "https://cdn.example/photo.jpg",
      "https://cdn.example/high.mp4",
    ]);
    expect(renderPost(item)).not.toContain("Withheld content");
  });

  it("preserves the body when long media descriptions consume the collection budget", () => {
    const [item] = normalizePosts({
      data: {
        id: "12",
        text: "Keep this in small discussion windows.",
        attachments: { media_keys: ["photo"] },
      },
      includes: {
        media: [
          {
            media_key: "photo",
            type: "photo",
            url: "https://cdn.example/f.jpg",
            alt_text: "a".repeat(2000),
          },
        ],
      },
    });
    assert(item);
    const markdown = renderPost(item, 500);
    expect(markdown).toContain("Keep this in small discussion windows.");
    expect(markdown.length).toBeLessThanOrEqual(500);
    expect(markdown).toContain("[… truncated]");
  });

  it("keeps source and measured engagement when the context limit clips long content", () => {
    const [item] = normalizePosts({
      data: { id: "100", text: "🔑".repeat(1500), public_metrics: { reply_count: 0 } },
    });
    assert(item);
    const markdown = renderPost(item, 300);
    expect(markdown.length).toBeLessThanOrEqual(300);
    expect(markdown).toContain("[… truncated]");
    expect(markdown).toContain("Source: X API");
    expect(markdown).toContain("0 replies");
    expect(markdown.isWellFormed()).toBe(true);
  });
});
