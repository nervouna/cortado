import { describe, expect, it, vi } from "vitest";
import type { Post } from "../src/content.js";
import { readPost, readReplies, readThread } from "../src/reader.js";
import { type XApi, XReadError } from "../src/x.js";

function post(id: string, attributes: Partial<Post> = {}): Post {
  return {
    id,
    name: "Writer",
    handle: "writer",
    authorId: "55",
    text: `Body of post ${id}.`,
    createdAt: "2018-05-05T12:00:00.000Z",
    metrics: {},
    conversationId: "11",
    media: [],
    source: "X API",
    ...attributes,
  };
}

function api() {
  const lookup = vi.fn<XApi["lookup"]>();
  const search = vi.fn<XApi["search"]>();
  search.mockResolvedValue({ posts: [] });
  return { lookup, search };
}

const status = "https://mobile.twitter.com/i/web/status/11?s=20";

describe("single post", () => {
  it("uses the ID from the status URL and returns sourced Markdown", async () => {
    const x = api();
    x.lookup.mockResolvedValue(post("11"));
    await expect(readPost(x, status)).resolves.toContain("Source: X API");
    expect(x.lookup).toHaveBeenCalledWith("11");
  });

  it("does not replace a known Article with a different fallback Article", async () => {
    const x = api();
    x.lookup.mockResolvedValue(post("11", { article: { id: "81", title: "Original", text: "" } }));
    const fallback = async () =>
      post("11", {
        source: "FxTwitter",
        article: { id: "82", title: "Other", text: "Different article." },
      });
    const result = await readPost(x, status, fallback);
    expect(result).toContain("Original");
    expect(result).toContain("Article body unavailable");
    expect(result).not.toContain("Different article.");
  });

  it.each(["temporary", "configuration"] as const)(
    "uses the single-post fallback for %s",
    async (kind) => {
      const x = api();
      x.lookup.mockRejectedValue(new XReadError(kind, "Official source unavailable"));
      const fallback = vi.fn().mockResolvedValue(post("11", { source: "FxTwitter" }));
      await expect(readPost(x, status, fallback)).resolves.toContain("Source: FxTwitter");
      expect(fallback).toHaveBeenCalledWith("11");
    },
  );

  it.each(["budget", "unavailable", "invalid", "access"] as const)(
    "propagates %s without fallback",
    async (kind) => {
      const x = api();
      const error = new XReadError(kind, kind);
      x.lookup.mockRejectedValue(error);
      const fallback = vi.fn();
      await expect(readPost(x, status, fallback)).rejects.toBe(error);
      expect(fallback).not.toHaveBeenCalled();
    },
  );

  it("finds an actual Article publisher on a later archive page", async () => {
    const x = api();
    const articleUrl = "https://x.com/i/article/987";
    x.search.mockResolvedValueOnce({ posts: [post("80", { text: articleUrl })], nextToken: "2" });
    x.search.mockResolvedValueOnce({
      posts: [post("81", { article: { id: "987", title: "Paper", text: "Body of the Article." } })],
    });
    await expect(readPost(x, articleUrl)).resolves.toContain("Body of the Article.");
    expect(x.lookup).not.toHaveBeenCalled();
    expect(x.search).toHaveBeenLastCalledWith(
      expect.stringContaining("url:"),
      expect.objectContaining({ archive: true, nextToken: "2" }),
    );
  });

  it("verifies a title-only Article candidate against the public copy of the same publishing post", async () => {
    const x = api();
    x.search.mockResolvedValueOnce({
      posts: [
        post("79", { text: "I shared a link." }),
        post("80", { article: { title: "Wrong Article", text: "" } }),
        post("81", { article: { title: "Paper", text: "" } }),
      ],
    });
    const fallback = vi
      .fn()
      .mockResolvedValueOnce(
        post("80", {
          source: "FxTwitter",
          article: { id: "123", title: "Wrong Article", text: "Wrong body." },
        }),
      )
      .mockResolvedValueOnce(
        post("81", {
          source: "FxTwitter",
          article: { id: "987", title: "Paper", text: "Verified body." },
        }),
      );
    const result = await readPost(x, "https://x.com/i/article/987", fallback);
    expect(result).toContain("Verified body.");
    expect(result).toContain("Source: FxTwitter");
    expect(fallback.mock.calls).toEqual([["80"], ["81"]]);
  });

  it("reports an unresolved Article and never passes the Article ID to FxTwitter", async () => {
    const x = api();
    const fallback = vi.fn();
    await expect(readPost(x, "https://x.com/i/article/987", fallback)).rejects.toThrow(
      /publishing post/,
    );
    expect(fallback).not.toHaveBeenCalled();
  });

  it("keeps a stale publishing post from X when its Article body was unavailable", async () => {
    const x = Object.assign(api(), { staleSince: Date.UTC(2026, 0, 1) });
    x.lookup.mockResolvedValue(post("11", { article: { id: "987", title: "Paper", text: "" } }));
    const fallback = vi.fn();
    const result = await readPost(x, status, fallback);
    expect(result).toContain("Source: X API");
    expect(result).toContain("Article body unavailable");
    expect(fallback).not.toHaveBeenCalled();
  });

  it("resolves a stale Article search from its cached pages without consulting FxTwitter", async () => {
    const x = Object.assign(api(), { staleSince: Date.UTC(2026, 0, 1) });
    x.search.mockResolvedValueOnce({
      posts: [post("80", { article: { title: "Unverified title", text: "" } })],
      nextToken: "2",
    });
    x.search.mockResolvedValueOnce({
      posts: [post("81", { article: { id: "987", title: "Paper", text: "Saved Article body." } })],
    });
    const fallback = vi.fn();
    const result = await readPost(x, "https://x.com/i/article/987", fallback);
    expect(result).toContain("Source: X API");
    expect(result).toContain("Saved Article body.");
    expect(fallback).not.toHaveBeenCalled();
  });

  it("tries the public fallback when official data has only an Article title", async () => {
    const x = api();
    x.lookup.mockResolvedValue(post("11", { article: { title: "Paper", text: "" } }));
    const fallback = vi
      .fn()
      .mockResolvedValue(
        post("11", { source: "FxTwitter", article: { title: "Paper", text: "fallback body" } }),
      );
    const text = await readPost(x, status, fallback);
    expect(text).toContain("fallback body");
    expect(text).toContain("Source: FxTwitter");
  });

  it("hydrates one official quote by ID when the expansion has no author metadata", async () => {
    const x = api();
    const partial = post("44", { handle: "", name: "" });
    x.lookup.mockResolvedValueOnce(post("11", { quote: partial, quoteId: "44" }));
    x.lookup.mockResolvedValueOnce(
      post("44", { name: "Quoted writer", quoteId: "99", quote: post("99") }),
    );
    const result = await readPost(x, status);
    expect(result).toContain("Quoted writer");
    expect(result).toContain("Body of post 44.");
    expect(result).not.toContain("Body of post 99.");
    expect(x.lookup.mock.calls).toEqual([["11"], ["44", "quotedPost"]]);
  });

  it("marks unavailable quotes and propagates budget errors without a fallback", async () => {
    const x = api();
    const seed = post("11", { quoteId: "44" });
    const fallback = vi.fn();
    x.lookup
      .mockResolvedValueOnce(seed)
      .mockRejectedValueOnce(new XReadError("unavailable", "Deleted quote."));
    await expect(readPost(x, status, fallback)).resolves.toContain("Quoted post unavailable");
    const error = new XReadError("budget", "Daily spend limit.");
    x.lookup.mockResolvedValueOnce(seed).mockRejectedValueOnce(error);
    await expect(readPost(x, status, fallback)).rejects.toBe(error);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("paginates a long Article through its final paragraph", async () => {
    const x = api();
    x.lookup.mockResolvedValue(
      post("11", { article: { title: "Paper", text: `${"word ".repeat(3500)}Final paragraph.` } }),
    );
    const first = await readPost(x, status);
    expect(first).not.toContain("Final paragraph.");
    const offset = Number(first.match(/offset (\d+)\./)?.[1]);
    expect(offset).toBe(16_000);
    const second = await readPost(x, status, undefined, offset);
    expect(second).toContain("Final paragraph.");
    expect(second).not.toContain("Continue with");
    await expect(readPost(x, status, undefined, 40_000)).rejects.toThrow(/offset/);
  });
});

describe("author threads", () => {
  it("links Articles and quoted Articles without their body or media", async () => {
    const x = api();
    const article = post("11", {
      article: { id: "81", title: "Field guide", text: "Full Article body." },
      media: [{ type: "photo", url: "https://cdn.example/cover.jpg" }],
    });
    const reply = post("12", {
      parentId: "11",
      quoteId: "11",
      quote: article,
      media: [{ type: "photo", url: "https://cdn.example/reply.jpg" }],
    });
    const untitled = post("13", {
      parentId: "12",
      article: { title: "", text: "Another Article body." },
    });
    x.lookup.mockResolvedValue(article);
    x.search.mockResolvedValue({ posts: [reply, untitled] });
    const thread = await readThread(x, status);
    expect(thread).toContain("Showing 3 connected post(s)");
    expect(thread.match(/\[Article\]\(https:\/\/x\.com\/i\/article\/81\)/g)).toHaveLength(2);
    expect(thread).toContain("> ### Field guide");
    expect(thread).toContain("[Article](https://x.com/writer/status/13)");
    expect(thread).toContain("Source: X API");
    expect(thread).toContain("Body of post 12.");
    expect(thread).toContain("https://cdn.example/reply.jpg");
    expect(thread).not.toContain("Article body.");
    expect(thread).not.toContain("Body of post 11.");
    expect(thread).not.toContain("https://cdn.example/cover.jpg");

    const full = await readPost(x, status);
    expect(full).toContain("Full Article body.");
    expect(full).toContain("https://cdn.example/cover.jpg");
    const replies = await readReplies(x, status);
    expect(replies).toContain("> Full Article body.");
    expect(replies).toContain("https://cdn.example/cover.jpg");
  });

  it("walks backward from a middle post and forward through self-replies only", async () => {
    const x = api();
    const seed = post("13", { parentId: "12" });
    x.lookup.mockResolvedValueOnce(seed).mockResolvedValueOnce(post("11"));
    x.search.mockResolvedValueOnce({
      posts: [
        post("12", { parentId: "11" }),
        post("15", { parentId: "13" }),
        post("14", { parentId: "12" }),
        post("16", { parentId: "15", authorId: "888" }),
        post("17", { parentId: "16" }),
      ],
    });
    const result = await readThread(x, "https://x.com/any/status/13");
    expect(x.lookup.mock.calls).toEqual([["13"], ["11"]]);
    for (const id of ["11", "12", "13", "15"]) expect(result).toContain(`Body of post ${id}.`);
    for (const id of ["14", "16", "17"]) expect(result).not.toContain(`Body of post ${id}.`);
    expect(result.indexOf("Body of post 12.")).toBeLessThan(result.indexOf("Body of post 13."));
    expect(x.search).toHaveBeenCalledWith(
      "conversation_id:11 from:writer",
      expect.objectContaining({ archive: true, sinceId: "11" }),
    );
  });

  it("stops before a different author's parent and marks a missing earlier parent", async () => {
    const x = api();
    const seed = post("12", { parentId: "11" });
    x.lookup.mockResolvedValueOnce(seed).mockResolvedValueOnce(post("11", { authorId: "66" }));
    const url = "https://x.com/writer/status/12";
    expect(await readThread(x, url)).not.toContain("Body of post 11.");
    x.lookup
      .mockResolvedValueOnce(seed)
      .mockRejectedValueOnce(new XReadError("unavailable", "deleted"));
    expect(await readThread(x, url)).toContain("earlier parent post is unavailable");
  });

  it("finds the first self-reply when recent archive pages skip across it", async () => {
    const x = api();
    x.lookup.mockResolvedValue(post("11"));
    x.search.mockResolvedValueOnce({ posts: [post("40", { parentId: "39" })], nextToken: "2" });
    x.search.mockResolvedValueOnce({ posts: [post("39", { parentId: "38" })], nextToken: "3" });
    x.search.mockResolvedValueOnce({ posts: [post("12", { parentId: "11" })] });
    const result = await readThread(x, status);
    expect(result).toContain("Body of post 12.");
    expect(result).not.toContain("Body of post 39.");
    expect(x.search).toHaveBeenLastCalledWith(
      "in_reply_to_tweet_id:11 from:writer",
      expect.objectContaining({ sinceId: "11" }),
    );
  });

  it("caps search pages, output size, and number of displayed posts", async () => {
    const x = api();
    x.lookup.mockResolvedValue(post("11"));
    const replies = Array.from({ length: 20 }, (_, i) =>
      post(String(12 + i), { parentId: String(11 + i), text: "x".repeat(3000) }),
    );
    x.search.mockResolvedValueOnce({ posts: replies.slice(0, 10), nextToken: "2" });
    x.search.mockResolvedValueOnce({ posts: replies.slice(10), nextToken: "3" });
    const result = await readThread(x, status);
    expect(result).toContain("Showing 20 connected");
    expect(result).toContain("two-page sample");
    expect(result.length).toBeLessThan(13_000);
    expect(x.search).toHaveBeenCalledTimes(2);
  });
});

describe("reply discussion", () => {
  const directPopular = "in_reply_to_tweet_id:11 -from:grok -from:threadreaderapp -from:bot";

  it("ranks older popular replies across four pages before enriching the selected posts", async () => {
    const x = api();
    const examples = new Map<string, Partial<Post>>([
      ["190", { text: "@grok translate this", metrics: { likes: 1000 } }],
      ["146", { text: "The article mentions @grok as an example.", metrics: { likes: 70 } }],
      ["117", { metrics: { likes: 40, replies: 15, reposts: 12, quotes: 8 } }],
    ]);
    const newest = Date.parse("2018-05-06T00:00:00Z");
    const full = Array.from({ length: 100 }, (_, index) => {
      const offset = index === 25 ? 24 : index;
      const id = String(200 - offset);
      return post(id, {
        parentId: "11",
        createdAt: new Date(newest - offset * 1_000).toISOString(),
        ...examples.get(id),
      });
    });
    const candidates = full.map((reply) => ({
      ...reply,
      authorId: "",
      name: "",
      handle: "",
      parentId: undefined,
      conversationId: undefined,
    }));
    for (let i = 0; i < 4; i++) {
      x.search.mockResolvedValueOnce({
        posts: candidates.slice(i * 25, (i + 1) * 25),
        nextToken: String(i + 2),
        partial: i === 2,
      });
    }
    x.lookup.mockImplementation(async (id) => {
      if (id === "11") return post(id, { metrics: { replies: 400 } });
      const reply = full.find((entry) => entry.id === id);
      if (!reply) throw new Error(`Unknown post ${id}`);
      return reply;
    });

    const result = await readReplies(x, status, { limit: 2 });
    expect(x.search.mock.calls).toEqual(
      [undefined, "2", "3", "4"].map((nextToken) => [
        directPopular,
        {
          archive: true,
          sinceId: "11",
          order: "relevancy",
          maxResults: 25,
          replyCandidates: true,
          nextToken,
        },
      ]),
    );
    expect(x.lookup.mock.calls).toEqual([["11", "replyRoot"], ["117"], ["146"]]);
    expect(result).toContain("Showing 2 of 98 sampled");
    expect(result).toContain(
      "Direct search requested X sort_order=relevancy and returned 99 unique candidates across 4 pages (more pages available).",
    );
    expect(result).toContain("partial results");
    expect(result).toContain("publishing post reports 400 replies");
    expect(result).toContain(
      "Direct candidate times range from 2018-05-05T23:58:21.000Z to 2018-05-06T00:00:00.000Z.",
    );
    expect(result).toContain("Cortado filtered 1 bot");
    expect(result).toContain("Body of post 117.");
    expect(result).toContain("The article mentions @grok as an example.");
    expect(result.indexOf("Body of post 117.")).toBeLessThan(
      result.indexOf("The article mentions"),
    );
    expect(result).not.toContain("@grok translate this");
  });

  it("ranks sampled direct replies by engagement on a historical post", async () => {
    const x = api();
    x.lookup.mockResolvedValue(post("11"));
    x.search.mockResolvedValueOnce({
      posts: [
        post("12", { parentId: "11", metrics: { likes: 4 } }),
        post("13", { parentId: "11", metrics: { likes: 1, reposts: 6 } }),
        post("14", { parentId: "13", metrics: { likes: 100 } }),
      ],
    });
    const result = await readReplies(x, status, { limit: 1 });
    expect(result).toContain("Body of post 13.");
    expect(result).not.toContain("Body of post 14.");
    expect(result).not.toContain("Body of post 12.");
    expect(result).toContain("Showing 1 of 2 sampled");
    expect(x.search).toHaveBeenCalledWith(
      directPopular,
      expect.objectContaining({ archive: true, sinceId: "11", order: "relevancy" }),
    );
  });

  it("looks up repeated quotes once and leaves quotes in discarded replies unread", async () => {
    const x = api();
    x.lookup.mockResolvedValueOnce(post("11")).mockResolvedValueOnce(post("90"));
    x.search.mockResolvedValueOnce({
      posts: [
        post("12", { parentId: "11", quoteId: "80" }),
        post("13", { parentId: "11", quoteId: "90", metrics: { likes: 2 } }),
        post("14", { parentId: "11", quoteId: "90", metrics: { likes: 3 } }),
      ],
    });
    const result = await readReplies(x, status, { limit: 2 });
    expect(result.match(/Body of post 90\./g)).toHaveLength(2);
    expect(result).not.toContain("Body of post 80.");
    expect(x.lookup.mock.calls).toEqual([
      ["11", "replyRoot"],
      ["90", "quotedPost"],
    ]);
  });

  it.each(["recent", "popular"] as const)(
    "sorts %s replies within each level and enforces the total limit",
    async (sort) => {
      const x = api();
      x.lookup.mockResolvedValue(post("11", { createdAt: new Date().toISOString() }));
      x.search.mockResolvedValueOnce({
        posts: [
          post("12", { parentId: "11", metrics: { likes: 15 } }),
          post("13", { parentId: "11" }),
        ],
      });
      const parentId = sort === "recent" ? "13" : "12";
      x.search.mockResolvedValueOnce({
        posts: [
          post("15", { parentId, metrics: { likes: 10 } }),
          post("16", { parentId }),
          post("17", { parentId: "16", metrics: { likes: 20 } }),
          post("18", { parentId, handle: "ThreadReaderApp", metrics: { likes: 30 } }),
        ],
        partial: true,
      });
      const result = await readReplies(x, status, { sort, limit: 2, include_nested: true });
      const childId = sort === "recent" ? "16" : "15";
      const order = sort === "recent" ? "recency" : "relevancy";
      expect(result).toContain(`Body of post ${parentId}.`);
      expect(result).toContain(`**Reply to ${parentId}**`);
      expect(result).toContain(`Body of post ${childId}.`);
      expect(result.match(/Source: X API/g)).toHaveLength(2);
      expect(result).toContain(`Second-level search requested X sort_order=${order}`);
      expect(result).toContain("partial results");
      expect(result).toContain("Cortado filtered 1 bot");
      expect(x.search.mock.calls[0]?.[1]).toMatchObject({ archive: false, order });
      const otherId = sort === "recent" ? "12" : "13";
      expect(x.search.mock.calls[1]).toEqual([
        `in_reply_to_tweet_id:${parentId} OR in_reply_to_tweet_id:${otherId}`,
        expect.objectContaining({ archive: false, order, maxResults: 10 }),
      ]);
      expect(x.search).toHaveBeenCalledTimes(2);
    },
  );

  it("defaults to eight direct replies and deduplicates overlapping pages", async () => {
    const x = api();
    x.lookup.mockResolvedValue(post("11"));
    const replies = Array.from({ length: 10 }, (_, i) => post(String(12 + i), { parentId: "11" }));
    x.search.mockResolvedValueOnce({ posts: replies, nextToken: "2" });
    x.search.mockResolvedValueOnce({ posts: replies.slice(0, 1) });
    const result = await readReplies(x, status);
    expect(result).toContain("Showing 8 of 10 sampled");
    expect(x.search).toHaveBeenCalledTimes(2);
  });

  it("continues past empty pages and reports a repeated cursor without searching again", async () => {
    const x = api();
    x.lookup.mockResolvedValue(post("11"));
    x.search.mockResolvedValueOnce({ posts: [], nextToken: "2" });
    x.search.mockResolvedValueOnce({ posts: [post("12", { parentId: "11" })], nextToken: "2" });
    const result = await readReplies(x, status);
    expect(x.search.mock.calls.map(([, options]) => options.nextToken)).toEqual([undefined, "2"]);
    expect(result).toContain("Body of post 12.");
    expect(result).toContain("pagination stopped on a repeated cursor");
    expect(result).not.toContain("more pages available");
  });

  it("distinguishes filtered discussions from empty results and skips their second-level searches", async () => {
    const x = api();
    x.lookup.mockResolvedValue(post("11"));
    x.search.mockResolvedValueOnce({
      posts: [post("12", { parentId: "11", text: "@grok translate this" })],
    });
    const result = await readReplies(x, status, { include_nested: true });
    expect(result).toContain("Cortado filtered 1 bot");
    expect(result).toContain("pagination exhausted");
    expect(result).toContain("No direct replies remained after filtering");
    expect(result).not.toContain("X returned no visible direct replies");
    expect(x.search).toHaveBeenCalledTimes(1);
    expect(x.lookup.mock.calls).toEqual([["11", "replyRoot"]]);
  });

  it("rechecks selected replies and keeps children of excluded parents out of the result", async () => {
    const x = api();
    x.search.mockResolvedValueOnce({
      posts: ["90", "80", "70", "60", "50"].map((id) =>
        post(id, { handle: "", authorId: "", name: "" }),
      ),
    });
    x.search.mockResolvedValueOnce({ posts: [post("95", { parentId: "90" })] });
    x.lookup.mockImplementation(async (id) => {
      if (id === "11") return post(id);
      if (id === "90") return post(id, { parentId: "11", handle: "grok" });
      if (id === "80") return post(id, { parentId: "99" });
      if (id === "70") throw new XReadError("unavailable", "This reply was deleted.");
      return post(id, { parentId: "11" });
    });
    const result = await readReplies(x, status, { limit: 2, include_nested: true });
    expect(result).toContain("Body of post 60.");
    expect(result).toContain("Body of post 50.");
    for (const id of ["90", "80", "70", "95"]) expect(result).not.toContain(`Body of post ${id}.`);
    expect(result).toContain("Cortado filtered 1 bot");
    expect(result).toContain("Could not verify 2 direct candidates during post lookup.");
  });

  it("propagates a later page's budget error instead of returning a shorter sample", async () => {
    const x = api();
    const error = new XReadError("budget", "Daily budget exhausted on page three.");
    x.lookup.mockResolvedValue(post("11"));
    x.search.mockResolvedValueOnce({ posts: [post("12", { parentId: "11" })], nextToken: "2" });
    x.search.mockResolvedValueOnce({ posts: [], nextToken: "3" });
    x.search.mockRejectedValueOnce(error);
    await expect(readReplies(x, status, { limit: 1 })).rejects.toBe(error);
    expect(x.search.mock.calls.map(([, options]) => options.order)).toEqual([
      "relevancy",
      "relevancy",
      "relevancy",
    ]);
    expect(x.lookup.mock.calls).toEqual([["11", "replyRoot"]]);
  });

  it("propagates the budget error when enriching a selected candidate", async () => {
    const x = api();
    const error = new XReadError("budget", "Daily budget exhausted before lookup.");
    x.lookup.mockResolvedValueOnce(post("11")).mockRejectedValueOnce(error);
    x.search.mockResolvedValueOnce({ posts: [post("12", { handle: "", name: "", authorId: "" })] });
    await expect(readReplies(x, status)).rejects.toBe(error);
    expect(x.search).toHaveBeenCalledTimes(1);
    expect(x.lookup.mock.calls).toEqual([["11", "replyRoot"], ["12"]]);
  });

  it("distinguishes an empty visible discussion from a budget error", async () => {
    const x = api();
    x.lookup.mockResolvedValue(post("11"));
    await expect(readReplies(x, status)).resolves.toContain("no visible direct replies");
    const error = new XReadError("budget", "Spend limit reached");
    x.search.mockRejectedValueOnce(error);
    await expect(readReplies(x, status)).rejects.toBe(error);
  });
});
