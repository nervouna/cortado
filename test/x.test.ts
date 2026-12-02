import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SERVER_VERSION } from "../src/meta.js";
import { XApi } from "../src/x.js";

beforeEach(reset);
afterEach(() => vi.restoreAllMocks());

const post = { id: "20", text: "A post", author_id: "7", conversation_id: "20" };
const user = { id: "7", name: "A Reader", username: "reader" };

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
  expect(await budget.reserve(1_985_001)).toBeNull();
  expect(await budget.reserve(1_985_000)).toBeTruthy();
  expect((await api.lookup("20")).id).toBe("20");
  await expect(api.lookup("21")).rejects.toMatchObject({ kind: "budget" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("logs connection failures without credentials or request URLs and retains the reservation", async () => {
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
  await expect(api.lookup("20")).rejects.toMatchObject({
    kind: "temporary",
    message: "The connection to the X API failed.",
  });
  expect(log).toHaveBeenCalledWith("X API transport failure", {
    host: "api.x.com",
    name: "TypeError",
    message: "connection closed [redacted] [redacted]",
  });
  expect(await env.PAID_BUDGET.getByName("x-reads").reserve(1_940_001)).toBeNull();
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
  expect(log).toHaveBeenCalledWith("X API transport failure", {
    host: "api.x.com",
    name: "TimeoutError",
    message: "operation timed out",
  });
});

it("serializes concurrent reservations against a single UTC allowance", async () => {
  const budget = env.PAID_BUDGET.getByName("x-reads");
  const results = await Promise.all(Array.from({ length: 12 }, () => budget.reserve(400_000)));
  expect(results.filter(Boolean)).toHaveLength(5);
  const id = results.find((value) => value !== null);
  if (!id) throw new Error("The first reservation should succeed.");
  await budget.settle(id, 100_000);
  await budget.settle(id, 100_000);
  expect(await budget.reserve(300_001)).toBeNull();
  expect(await budget.reserve(300_000)).toBeTruthy();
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

it.each([
  [404, "Resource not found", "unavailable"],
  [200, "https://api.x.com/2/problems/resource-not-found", "unavailable"],
  [403, "https://api.x.com/2/problems/not-authorized-for-resource", "unavailable"],
  [403, "not enrolled", "access"],
  [402, "CreditsDepleted", "budget"],
  [429, "Too Many Requests", "temporary"],
  [401, "Unauthorized", "configuration"],
] as const)("classifies %i %s as %s", async (status, type, kind) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json({ errors: [{ type }] }, { status }));
  const api = new XApi(env, fetcher);
  await expect(api.lookup("20")).rejects.toMatchObject({ kind });
  expect(log).toHaveBeenCalledWith("X API request rejected", { host: "api.x.com", status, kind });
  if (kind === "unavailable") {
    await expect(api.lookup("20")).rejects.toMatchObject({ kind });
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
});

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
