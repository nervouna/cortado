import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SERVER_VERSION } from "../src/meta.js";
import { XApi } from "../src/x.js";

beforeEach(reset);
afterEach(() => vi.restoreAllMocks());

const post = { id: "20", text: "A post", author_id: "7", conversation_id: "20" };
const user = { id: "7", name: "A Reader", username: "reader" };
const dailyBudgetMicros = Number(env.DAILY_BUDGET_CENTS) * 10_000;

it("uses the current projection, caches normalized results and bills the returned resources", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      data: post,
      includes: { users: [user] },
    }),
  );
  const api = new XApi(env, fetcher);
  expect((await api.lookup("20")).handle).toBe("reader");
  expect((await api.lookup("20")).source).toBe("X API");
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.contexts[0]).toBeUndefined();
  const [input, init] = fetcher.mock.calls[0] ?? [];
  const url = new URL(String(input));
  expect(url.origin + url.pathname).toBe("https://api.x.com/2/tweets/20");
  expect(url.searchParams.get("post.fields")).toContain("article");
  expect(url.searchParams.get("expansions")).toContain("referenced_posts");
  expect(init?.redirect).toBe("manual");
  expect(new Headers(init?.headers).get("User-Agent")).toBe(
    `Cortado/${SERVER_VERSION} (+https://github.com/nervouna/cortado)`,
  );
  const budget = env.PAID_BUDGET.getByName("x-reads");
  expect(await budget.reserve(dailyBudgetMicros - 15_000 + 1)).toBeNull();
  expect(await budget.reserve(dailyBudgetMicros - 15_000)).toBeTruthy();
  expect((await api.lookup("20")).id).toBe("20");
  await expect(api.lookup("21")).rejects.toMatchObject({ kind: "budget" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([
  ["replyRoot", 5_000],
  ["quotedPost", 15_000],
  ["post", 30_000],
] as const)(
  "logs a %s connection failure safely and retains its reservation",
  async (projection, reserved) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const api = new XApi(
      env,
      vi
        .fn<typeof fetch>()
        .mockRejectedValue(
          new TypeError(
            `connection closed https://api.x.com/2/private?query=test Bearer ${env.X_BEARER_TOKEN}`,
          ),
        ),
    );
    await expect(api.lookup("20", projection)).rejects.toMatchObject({
      kind: "temporary",
      message: "The connection to the X API failed.",
    });
    expect(log).toHaveBeenCalledExactlyOnceWith({
      message: "X API transport failure",
      host: "api.x.com",
      endpoint: "lookup",
      name: "TypeError",
    });
    const budget = env.PAID_BUDGET.getByName("x-reads");
    expect(await budget.reserve(dailyBudgetMicros - reserved + 1)).toBeNull();
    expect(await budget.reserve(dailyBudgetMicros - reserved)).toBeTruthy();
  },
);

it("expands only the resources needed for each lookup of the same post", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ data: { id: "20", created_at: "2026-12-01T00:00:00Z" } }),
    )
    .mockResolvedValueOnce(Response.json({ data: post, includes: { users: [user] } }))
    .mockResolvedValueOnce(Response.json({ data: post, includes: { users: [user] } }));
  const api = new XApi(env, fetcher);
  expect((await api.lookup("20", "replyRoot")).createdAt).toBe("2026-12-01T00:00:00Z");
  expect((await api.lookup("20", "quotedPost")).handle).toBe("reader");
  await api.lookup("20");
  const queries = fetcher.mock.calls.map(([url]) => new URL(String(url)).searchParams);
  expect(queries).toHaveLength(3);
  expect(queries[0]?.get("post.fields")?.split(",").sort()).toEqual([
    "created_at",
    "public_metrics",
    "withheld",
  ]);
  expect(queries[0]?.has("expansions")).toBe(false);
  expect(queries[0]?.has("user.fields")).toBe(false);
  expect(queries[0]?.has("media.fields")).toBe(false);
  const quoteExpansions = queries[1]?.get("expansions")?.split(",");
  expect(quoteExpansions).toContain("author_id");
  expect(quoteExpansions).toContain("attachments.media_keys");
  expect(quoteExpansions).not.toContain("referenced_posts");
  expect(queries[1]?.has("media.fields")).toBe(true);
  expect(queries[2]?.get("expansions")?.split(",")).toContain("referenced_posts");
});

it("reports and logs a timeout while reading the response", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const stream = new ReadableStream({
    start(controller) {
      controller.error(new DOMException("operation timed out", "TimeoutError"));
    },
  });
  const api = new XApi(env, async () => new Response(stream));
  await expect(api.lookup("20")).rejects.toMatchObject({
    kind: "temporary",
    message: "The X API request timed out.",
  });
  expect(log).toHaveBeenCalledExactlyOnceWith({
    message: "X API transport failure",
    host: "api.x.com",
    endpoint: "lookup",
    name: "TimeoutError",
  });
});

it("discards arbitrary transport exception names and messages", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const api = new XApi(env, async () => {
    throw Object.assign(new Error("private text"), { name: env.X_BEARER_TOKEN });
  });
  await expect(api.lookup("20")).rejects.toMatchObject({ kind: "temporary" });
  expect(log).toHaveBeenCalledExactlyOnceWith({
    message: "X API transport failure",
    host: "api.x.com",
    endpoint: "lookup",
    name: "UnknownError",
  });
});

it("serializes concurrent reservations against a single UTC allowance", async () => {
  const budget = env.PAID_BUDGET.getByName("x-reads");
  const reservation = dailyBudgetMicros / 5;
  const actual = reservation / 4;
  const released = reservation - actual;
  const results = await Promise.all(Array.from({ length: 12 }, () => budget.reserve(reservation)));
  expect(results.filter(Boolean)).toHaveLength(5);
  const id = results.find((value) => value !== null);
  if (!id) throw new Error("The first reservation should succeed.");
  await budget.settle(id, actual);
  await budget.settle(id, actual);
  expect(await budget.reserve(released + 1)).toBeNull();
  expect(await budget.reserve(released)).toBeTruthy();
});

it("preserves page boundaries, archive lower bounds and empty responses in KV", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json({ meta: { result_count: 0 } }));
  const api = new XApi(env, fetcher);
  const query = "in_reply_to_tweet_id:20";
  expect((await api.search(query, { archive: true })).posts).toEqual([]);
  await api.search(query, { archive: true });
  await api.search(query, {
    archive: true,
    sinceId: "20",
    order: "relevancy",
    nextToken: "page-2",
  });
  await api.search(query, { archive: false, sinceId: "20" });
  const urls = fetcher.mock.calls.map(([url]) => new URL(String(url)));
  expect(urls).toHaveLength(3);
  expect(urls[0]?.pathname).toBe("/2/tweets/search/all");
  expect(urls[0]?.searchParams.get("start_time")).toBe("2006-03-21T00:00:00Z");
  expect(urls[1]?.searchParams.has("start_time")).toBe(false);
  expect(urls[1]?.searchParams.get("since_id")).toBe("20");
  expect(urls[1]?.searchParams.get("next_token")).toBe("page-2");
  expect(urls[1]?.searchParams.get("sort_order")).toBe("relevancy");
  expect(urls[2]?.pathname).toBe("/2/tweets/search/recent");
});

it("requests 100 reply candidates without expansions when only 50 cents remain", async () => {
  const budget = env.PAID_BUDGET.getByName("x-reads");
  expect(await budget.reserve(dailyBudgetMicros - 500_000)).toBeTruthy();
  const data = Array.from({ length: 100 }, (_, index) => ({
    id: String(index + 1),
    text: "Reply",
    public_metrics: { like_count: index },
  }));
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data }));
  const api = new XApi(env, fetcher);
  const result = await api.search("in_reply_to_tweet_id:20", {
    archive: false,
    maxResults: 100,
    order: "relevancy",
    replyCandidates: true,
  });
  expect(result.posts).toHaveLength(100);
  expect(result.posts[99]?.metrics.likes).toBe(99);
  const params = new URL(String(fetcher.mock.calls[0]?.[0])).searchParams;
  expect(params.get("max_results")).toBe("100");
  expect(params.get("sort_order")).toBe("relevancy");
  expect(params.get("post.fields")?.split(",").sort()).toEqual([
    "created_at",
    "note_post",
    "public_metrics",
    "text",
    "withheld",
  ]);
  expect(params.has("expansions")).toBe(false);
  expect(params.has("user.fields")).toBe(false);
  expect(params.has("media.fields")).toBe(false);
  expect(await budget.reserve(1)).toBeNull();
});

it("caches partial candidate pages separately from expanded search results", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        data: [post],
        errors: [{ title: "An unavailable post was omitted" }],
        meta: { next_token: "page-2" },
      }),
    )
    .mockResolvedValueOnce(Response.json({ data: [post], includes: { users: [user] } }));
  const api = new XApi(env, fetcher);
  const query = "in_reply_to_tweet_id:20";
  const candidates = { archive: true, replyCandidates: true };
  const page = await api.search(query, candidates);
  expect(page).toMatchObject({ posts: [{ id: "20" }], nextToken: "page-2", partial: true });
  expect((await api.search(query, { archive: true })).posts[0]?.handle).toBe("reader");
  expect(await api.search(query, candidates)).toEqual(page);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(
    await env.PAID_BUDGET.getByName("x-reads").reserve(dailyBudgetMicros - 20_000),
  ).toBeTruthy();
});

it("retains the reservation when expanded search returns a partial response", async () => {
  const api = new XApi(env, async () =>
    Response.json({
      data: [post],
      includes: { posts: [{ id: "21", text: "A quote" }], users: [user] },
      errors: [{ type: "https://api.x.com/2/problems/resource-not-found" }],
    }),
  );
  const page = await api.search("conversation_id:20", { archive: true });
  expect(page).toMatchObject({ posts: [{ id: "20" }], partial: true });
  const budget = env.PAID_BUDGET.getByName("x-reads");
  expect(await budget.reserve(dailyBudgetMicros - 300_000 + 1)).toBeNull();
  expect(await budget.reserve(dailyBudgetMicros - 300_000)).toBeTruthy();
});

it("retains the full page reservation when expanded search returns an upstream error", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const api = new XApi(env, async () =>
    Response.json({ title: "Upstream failed" }, { status: 500 }),
  );
  await expect(api.search("conversation_id:20", { archive: true })).rejects.toMatchObject({
    kind: "temporary",
  });
  const budget = env.PAID_BUDGET.getByName("x-reads");
  expect(await budget.reserve(dailyBudgetMicros - 300_000 + 1)).toBeNull();
  expect(await budget.reserve(dailyBudgetMicros - 300_000)).toBeTruthy();
});

it("pauses paid reads when X returns unrequested expansions for a full candidate page", async () => {
  const data = Array.from({ length: 10 }, (_, index) => ({ id: String(index + 1), text: "Reply" }));
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ data, includes: { users: [user] } }));
  const api = new XApi(env, fetcher);
  await expect(
    api.search("in_reply_to_tweet_id:20", { archive: false, replyCandidates: true }),
  ).rejects.toMatchObject({ kind: "budget" });
  await expect(api.lookup("21")).rejects.toMatchObject({ kind: "budget" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([
  [404, "Resource not found", "unavailable", "none"],
  [200, "https://api.x.com/2/problems/resource-not-found", "unavailable", "none"],
  [403, "https://api.x.com/2/problems/not-authorized-for-resource", "unavailable", "none"],
  [403, "not enrolled", "access", "not-enrolled"],
  [402, "CreditsDepleted", "budget", "credits"],
  [429, "Too Many Requests", "temporary", "rate-limit"],
  [401, "Unauthorized", "configuration", "restricted"],
] as const)("classifies %i %s as %s", async (status, type, kind, signals) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json({ errors: [{ type }] }, { status }));
  const api = new XApi(env, fetcher);
  await expect(api.lookup("20")).rejects.toMatchObject({ kind });
  expect(log).toHaveBeenCalledExactlyOnceWith({
    message: "X API request rejected",
    host: "api.x.com",
    endpoint: "lookup",
    status,
    kind,
    format: "json",
    errorFields: "type",
    problemTypes: type.startsWith("https://") ? type.split("/").at(-1) : "none",
    codes: "none",
    signals,
    cloudflareChallenge: false,
    xTransaction: false,
  });
  if (kind === "unavailable") {
    await expect(api.lookup("20")).rejects.toMatchObject({ kind });
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
});

it("records only known X diagnostics across top-level and nested errors", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const api = new XApi(env, async () =>
    Response.json(
      {
        type: "https://api.x.com/2/problems/client-forbidden",
        detail: `Client IP not allowed: 192.0.2.1\nBearer ${env.X_BEARER_TOKEN}`,
        errors: [
          { code: 453, message: "Access level restricted for @private" },
          { code: 453, type: "https://example.org/private", detail: "Query: private text" },
          { code: 123456789, type: env.X_BEARER_TOKEN, value: "private post" },
        ],
      },
      { status: 403, headers: { "x-transaction-id": "private-id", "set-cookie": "private" } },
    ),
  );
  await expect(api.search("private search", { archive: true })).rejects.toMatchObject({
    kind: "access",
    message: "The X app lacks permission for this endpoint or network.",
  });
  expect(log).toHaveBeenCalledExactlyOnceWith({
    message: "X API request rejected",
    host: "api.x.com",
    endpoint: "archive-search",
    status: 403,
    kind: "access",
    format: "json",
    errorFields: "type,detail,message,code",
    problemTypes: "client-forbidden",
    codes: "453",
    signals: "ip-allowlist,access-level,permissions,restricted",
    cloudflareChallenge: false,
    xTransaction: true,
  });
});

it("recognizes spend caps and nested string error codes without copying account data", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const api = new XApi(env, async () =>
    Response.json(
      {
        type: "https://api.x.com/2/problems/spend-cap-reached",
        detail: "Spend cap reached for payer 123456.",
        error: { code: "453", message: "private" },
      },
      { status: 403 },
    ),
  );
  await expect(api.lookup("20")).rejects.toMatchObject({ kind: "access" });
  expect(log).toHaveBeenCalledExactlyOnceWith({
    message: "X API request rejected",
    host: "api.x.com",
    endpoint: "lookup",
    status: 403,
    kind: "access",
    format: "json",
    errorFields: "type,detail,error,message,code",
    problemTypes: "spend-cap-reached",
    codes: "453",
    signals: "spend-cap,billing",
    cloudflareChallenge: false,
    xTransaction: false,
  });
});

it.each([
  ["<html>Just a moment... private content</html>", "html", "challenge"],
  ["Access denied: @private", "other", "blocked"],
  ["", "empty", "none"],
] as const)(
  "identifies non-JSON rejections without logging the body (%s)",
  async (body, format, signals) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const api = new XApi(
      env,
      async () =>
        new Response(body, {
          status: 403,
          headers: format === "html" ? { "cf-mitigated": "challenge" } : {},
        }),
    );
    await expect(api.search("private search", { archive: false })).rejects.toMatchObject({
      kind: "access",
      message:
        "X denied this request. The post may be protected or this app may lack access to the endpoint.",
    });
    expect(log).toHaveBeenCalledExactlyOnceWith({
      message: "X API request rejected",
      host: "api.x.com",
      endpoint: "recent-search",
      status: 403,
      kind: "access",
      format,
      errorFields: "none",
      problemTypes: "none",
      codes: "none",
      signals,
      cloudflareChallenge: format === "html",
      xTransaction: false,
    });
  },
);

it("pauses paid reads when a response exceeds the modeled expansion bound", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
    Response.json({
      data: post,
      includes: { users: Array.from({ length: 6 }, () => user) },
    }),
  );
  const api = new XApi(env, fetcher);
  await expect(api.lookup("20")).rejects.toMatchObject({ kind: "budget" });
  await expect(api.lookup("21")).rejects.toMatchObject({ kind: "budget" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("distinguishes an app IP restriction from a protected post", async () => {
  const api = new XApi(env, async () =>
    Response.json(
      {
        type: "https://api.x.com/2/problems/not-authorized-for-resource",
        detail: "Client IP not allowed",
      },
      { status: 403 },
    ),
  );
  await expect(api.lookup("20")).rejects.toMatchObject({ kind: "access" });
});

it("reports a search error even when X sends an empty array", async () => {
  const api = new XApi(env, async () =>
    Response.json({
      data: [],
      errors: [{ title: "Usage cap" }],
      meta: { result_count: 0 },
    }),
  );
  await expect(api.search("conversation_id:20", { archive: true })).rejects.toMatchObject({
    kind: "budget",
  });
});

it("does not follow an upstream redirect or expose its destination", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.redirect("https://other.example/", 302));
  const api = new XApi(env, fetcher);
  await expect(api.lookup("20")).rejects.toMatchObject({ kind: "invalid" });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe("manual");
});

const day = 86_400;
const discussion = "in_reply_to_tweet_id:20";

async function storedPage() {
  const { keys } = await env.X_CACHE.list({ prefix: "x:v1:" });
  expect(keys).toHaveLength(1);
  const key = keys[0];
  if (!key?.expiration) throw new Error("Expected one X cache key with an expiration.");
  const entry = await env.X_CACHE.get<{ page: unknown; cachedAt: number }>(key.name, "json");
  if (!entry) throw new Error("Expected a cached page.");
  return { key, entry };
}

it.each([
  ["post", day, (api: XApi) => api.lookup("20")],
  ["quoted post", day, (api: XApi) => api.lookup("20", "quotedPost")],
  ["reply root", 1_800, (api: XApi) => api.lookup("20", "replyRoot")],
  ["search", 1_800, (api: XApi) => api.search(discussion, { archive: true })],
  [
    "reply candidates",
    1_800,
    (api: XApi) => api.search(discussion, { archive: false, replyCandidates: true }),
  ],
  [
    "Article search",
    day,
    (api: XApi) => api.search('url:"x.com/i/article/20"', { archive: true, articleLookup: true }),
  ],
] as const)(
  "keeps a %s page fresh for %i seconds and retains it for seven more days",
  async (_name, freshSeconds, read) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: post }));
    const api = new XApi(env, fetcher);
    const result = await read(api);
    const { key, entry } = await storedPage();
    expect(entry.cachedAt).toBeGreaterThan(Date.now() - 60_000);
    expect(entry.cachedAt).toBeLessThanOrEqual(Date.now());
    const retention = freshSeconds + 7 * day;
    const actualExpiration = key.expiration ?? 0;
    expect(
      Math.abs(actualExpiration - Math.floor(entry.cachedAt / 1_000) - retention),
    ).toBeLessThan(3);

    const budget = env.PAID_BUDGET.getByName("x-reads");
    expect(await budget.reserve(dailyBudgetMicros - 5_000)).toBeTruthy();
    const cutoff = Date.now() - freshSeconds * 1_000;
    await env.X_CACHE.put(key.name, JSON.stringify({ ...entry, cachedAt: cutoff + 5_000 }));
    const cacheOnly = new XApi(env, fetcher, "cache-only");
    expect(await read(cacheOnly)).toEqual(result);
    expect(cacheOnly.staleSince).toBeUndefined();
    const staleAt = cutoff - 5_000;
    await env.X_CACHE.put(key.name, JSON.stringify({ ...entry, cachedAt: staleAt }));
    await expect(read(cacheOnly)).rejects.toMatchObject({ kind: "cache-miss" });
    expect(await read(api)).toEqual(result);
    expect(api.staleSince).toBe(staleAt);
    const expiredAt = Date.now() - (retention + 60) * 1_000;
    await env.X_CACHE.put(key.name, JSON.stringify({ ...entry, cachedAt: expiredAt }));
    await expect(read(api)).rejects.toMatchObject({ kind: "budget", localBudgetExhausted: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
  },
);

it("reports the oldest stale timestamp and preserves the original lifetime of legacy pages", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: post }));
  const api = new XApi(env, fetcher);
  await api.lookup("20");
  const { key, entry } = await storedPage();
  const budget = env.PAID_BUDGET.getByName("x-reads");
  expect(await budget.reserve(dailyBudgetMicros - 5_000)).toBeTruthy();
  const older = Date.now() - 3 * day * 1_000;
  const newer = older + day * 1_000;
  for (const time of [newer, older, newer]) {
    await env.X_CACHE.put(key.name, JSON.stringify({ ...entry, cachedAt: time }));
    expect((await api.lookup("20")).id).toBe("20");
  }
  expect(api.staleSince).toBe(older);
  expect(api.oldestUsedAt).toBe(older);
  const legacyValue = JSON.stringify({ page: entry.page });
  await env.X_CACHE.put(key.name, legacyValue, { expirationTtl: 120 });
  const legacyExpiration = (await env.X_CACHE.list()).keys[0]?.expiration;
  const cacheOnly = new XApi(env, fetcher, "cache-only");
  expect((await cacheOnly.lookup("20")).id).toBe("20");
  expect(cacheOnly.staleSince).toBeUndefined();
  expect(cacheOnly.oldestUsedAt).toBeNull();
  expect((await api.lookup("20")).id).toBe("20");
  expect(api.staleSince).toBe(older);
  expect(api.oldestUsedAt).toBeNull();
  expect(await env.X_CACHE.get(key.name)).toBe(legacyValue);
  expect((await env.X_CACHE.list()).keys[0]?.expiration).toBe(legacyExpiration);
  await env.X_CACHE.put(key.name, JSON.stringify({ ...entry, cachedAt: newer }));
  expect((await api.lookup("20")).id).toBe("20");
  expect(api.staleSince).toBe(older);
  const refresh = new XApi(env, fetcher, "refresh");
  await expect(refresh.lookup("20")).rejects.toMatchObject({ kind: "budget" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("propagates upstream credit rejection and an overspend pause even with a stale page", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: post }))
    .mockResolvedValueOnce(Response.json({ title: "Credits depleted" }, { status: 402 }));
  const api = new XApi(env, fetcher);
  await api.lookup("20");
  const { key, entry } = await storedPage();
  await env.X_CACHE.put(
    key.name,
    JSON.stringify({ ...entry, cachedAt: Date.now() - 2 * day * 1_000 }),
  );
  await expect(api.lookup("20")).rejects.toMatchObject({
    kind: "budget",
    localBudgetExhausted: false,
  });
  const budget = env.PAID_BUDGET.getByName("x-reads");
  const reservation = await budget.reserve(1);
  if (!reservation) throw new Error("Expected a reservation before the pause.");
  await budget.settle(reservation, 2);
  await expect(api.lookup("20")).rejects.toMatchObject({
    kind: "budget",
    localBudgetExhausted: false,
  });
  expect(api.staleSince).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("invalidates a cached projection when another lookup confirms the post was removed", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: post }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  const api = new XApi(env, fetcher);
  await api.lookup("20", "replyRoot");
  await expect(api.lookup("20")).rejects.toMatchObject({ kind: "unavailable" });
  const cacheOnly = new XApi(env, fetcher, "cache-only");
  await expect(cacheOnly.lookup("20", "replyRoot")).rejects.toMatchObject({ kind: "cache-miss" });
  expect(cacheOnly.sawUnavailable).toBe(true);
  const budget = env.PAID_BUDGET.getByName("x-reads");
  expect(await budget.reserve(dailyBudgetMicros - 35_000)).toBeTruthy();
  await expect(api.lookup("20", "replyRoot")).rejects.toMatchObject({ kind: "budget" });
  expect(api.staleSince).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("checks a single lookup's cache without disabling later upstream reads", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: post }));
  const api = new XApi(env, fetcher);
  await expect(api.lookup("20", "post", true)).rejects.toMatchObject({ kind: "cache-miss" });
  expect(fetcher).not.toHaveBeenCalled();
  await api.lookup("20");
  expect((await api.lookup("20", "post", true)).id).toBe("20");
  expect(api.readStats).toEqual({ upstreamRequests: 1, cacheHits: 1 });
});
