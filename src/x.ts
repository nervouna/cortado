import {
  DISCUSSION_FRESH_SECONDS,
  hasUnavailablePost,
  POST_FRESH_SECONDS,
  STALE_RETENTION_SECONDS,
  unavailableCacheKey,
} from "./cache-policy.js";
import { fields, items, normalizePosts, type Post, str } from "./content.js";
import { fallbackCacheKey } from "./fallback.js";
import { USER_AGENT } from "./meta.js";
import { rejectionDetails } from "./x-diagnostics.js";

type ErrorKind =
  | "unavailable"
  | "temporary"
  | "budget"
  | "configuration"
  | "invalid"
  | "access"
  | "cache-miss";
type ReadMode = "refresh" | "cache-only";
export class XReadError extends Error {
  constructor(
    public readonly kind: ErrorKind,
    message: string,
    public readonly localBudgetExhausted = false,
  ) {
    super(message);
  }
}

export interface SearchOptions {
  archive: boolean;
  sinceId?: string;
  nextToken?: string;
  order?: "recency" | "relevancy";
  maxResults?: number;
  replyCandidates?: boolean;
  articleLookup?: boolean;
}

export function markStale(api: { staleSince?: number }, cachedAt: number): void {
  api.staleSince = Math.min(api.staleSince ?? cachedAt, cachedAt);
}

interface Page {
  posts: Post[];
  nextToken?: string;
  partial?: boolean;
}

function pagePostIds(page: Page): Set<string> {
  const ids = new Set<string>();
  for (const post of page.posts) {
    ids.add(post.id);
    if (post.quoteId) ids.add(post.quoteId);
    if (post.quote) ids.add(post.quote.id);
  }
  return ids;
}

type CacheEntry = { page: Page; cachedAt?: number } | { error: string };

const POST_MICROS = 5_000;
const USER_MICROS = 10_000;
const ESTIMATED_REFERENCES_PER_POST = 3;
type LookupProjection = "post" | "quotedPost" | "replyRoot";
type Projection = LookupProjection | "replyCandidates";
const MEDIA_EXPANSIONS = "attachments.media_keys,article.cover_media,article.media_entities";
const DISPLAY_FIELDS = "created_at,entities,note_post,public_metrics,text,withheld";
const AUTHOR_AND_MEDIA_FIELDS = {
  "user.fields": "id,name,username",
  "media.fields": "alt_text,media_key,preview_image_url,type,url,variants",
};
const PROJECTIONS: Record<Projection, Record<string, string>> = {
  post: {
    "post.fields": `article,article_title,attachments,conversation_id,${DISPLAY_FIELDS}`,
    expansions: `author_id,referenced_posts,${MEDIA_EXPANSIONS}`,
    ...AUTHOR_AND_MEDIA_FIELDS,
  },
  quotedPost: {
    "post.fields": `article,article_title,attachments,${DISPLAY_FIELDS}`,
    expansions: `author_id,${MEDIA_EXPANSIONS}`,
    ...AUTHOR_AND_MEDIA_FIELDS,
  },
  replyRoot: { "post.fields": "created_at,public_metrics,withheld" },
  replyCandidates: { "post.fields": "created_at,public_metrics,text,note_post,withheld" },
};

function reservationCost(url: URL, slots: number): number {
  const expansions = new Set(url.searchParams.get("expansions")?.split(","));
  const authors = expansions.has("author_id") ? slots : 0;
  const referencedPosts = expansions.has("referenced_posts")
    ? slots * ESTIMATED_REFERENCES_PER_POST
    : 0;
  return (slots + referencedPosts) * POST_MICROS + authors * USER_MICROS;
}

function failure(status: number, payload: unknown, lookup: boolean): XReadError {
  const problem = fields(payload);
  const errors = [problem, ...items(problem.errors)];
  const reason = errors
    .map((e) => [e.type, e.title, e.detail].map(str).join(" "))
    .join(" ")
    .toLowerCase();
  if (status === 402 || /creditsdepleted|credits.depleted|usage.cap/.test(reason)) {
    return new XReadError("budget", "X reports that its credits or usage allowance are exhausted.");
  }
  if (/client ip not allowed|ip allowlist|client-forbidden/.test(reason))
    return new XReadError("access", "The X app lacks permission for this endpoint or network.");
  if (
    lookup &&
    (status === 404 ||
      /resource-not-found|not found|could not find|does not exist|deleted/.test(reason))
  ) {
    return new XReadError(
      "unavailable",
      "X could not find this post. It may have been deleted or the ID may not exist.",
    );
  }
  if (
    lookup &&
    /not-authorized-for-resource|protected|withheld|not authorized to see/.test(reason)
  ) {
    return new XReadError(
      "unavailable",
      "This post is protected, withheld, or otherwise unavailable to this X app.",
    );
  }
  if (status === 401)
    return new XReadError("configuration", "X rejected the Worker's bearer token.");
  if (status === 403)
    return new XReadError(
      "access",
      "X denied this request. The post may be protected or this app may lack access to the endpoint.",
    );
  if (status === 429)
    return new XReadError("temporary", "X rate-limited this request. Try again later.");
  if (status >= 500) return new XReadError("temporary", "X is temporarily unavailable.");
  return new XReadError(
    "invalid",
    "X could not complete this request. Check the post URL and the app's API access.",
  );
}

async function cacheKey(url: URL): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url.href));
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `x:v1:${hash}`;
}

export class XApi {
  readonly readStats = { upstreamRequests: 0, cacheHits: 0 };
  readonly usedPostIds = new Set<string>();
  staleSince?: number;
  oldestUsedAt?: number | null;
  sawUnavailable = false;

  constructor(
    private readonly env: Env,
    private readonly fetcher: typeof fetch = fetch,
    private readMode?: ReadMode,
  ) {}

  async lookup(
    id: string,
    projection: LookupProjection = "post",
    cacheOnly = false,
  ): Promise<Post> {
    if (!/^[1-9]\d{0,18}$/.test(id)) throw new XReadError("invalid", "Invalid X post ID.");
    const freshSeconds = projection === "replyRoot" ? DISCUSSION_FRESH_SECONDS : POST_FRESH_SECONDS;
    let page: Page;
    try {
      page = await this.request(`/2/tweets/${id}`, {}, 1, projection, freshSeconds, cacheOnly);
    } catch (error) {
      if (error instanceof XReadError && error.kind === "unavailable") {
        this.sawUnavailable = true;
        await this.env.X_CACHE.delete(fallbackCacheKey(id));
      }
      throw error;
    }
    const post = page.posts.find((item) => item.id === id);
    if (!post)
      throw new XReadError(
        "unavailable",
        "X did not return the requested post. It may be deleted, protected, or nonexistent.",
      );
    return post;
  }

  search(query: string, options: SearchOptions): Promise<Page> {
    const size = options.maxResults ?? 10;
    if (!Number.isInteger(size) || size < 10 || size > 100)
      throw new XReadError("invalid", "Invalid X search page size.");
    const params: Record<string, string> = {
      query,
      max_results: String(size),
      sort_order: options.order ?? "recency",
    };
    if (options.sinceId) params.since_id = options.sinceId;
    else if (options.archive) params.start_time = "2006-03-21T00:00:00Z";
    if (options.nextToken) params.next_token = options.nextToken;
    return this.request(
      options.archive ? "/2/tweets/search/all" : "/2/tweets/search/recent",
      params,
      size,
      options.replyCandidates ? "replyCandidates" : "post",
      options.articleLookup ? POST_FRESH_SECONDS : DISCUSSION_FRESH_SECONDS,
    );
  }

  private async request(
    path: string,
    params: Record<string, string>,
    size: number,
    projection: Projection,
    freshSeconds: number,
    cacheOnly = false,
  ): Promise<Page> {
    const url = new URL(path, "https://api.x.com");
    url.search = new URLSearchParams({ ...PROJECTIONS[projection], ...params }).toString();
    const lookup = !params.query;
    const refresh = this.readMode === "refresh" && lookup;
    if (this.readMode === "refresh") this.readMode = "cache-only";
    const key = await cacheKey(url);
    let cached = refresh ? null : await this.env.X_CACHE.get<CacheEntry>(key, "json");
    if (cached && "error" in cached) {
      this.readStats.cacheHits++;
      throw new XReadError("unavailable", cached.error);
    }
    if (
      cached &&
      (await hasUnavailablePost(this.env.X_CACHE, pagePostIds(cached.page), cached.cachedAt ?? 0))
    ) {
      this.sawUnavailable = true;
      cached = null;
    }
    const age = cached?.cachedAt === undefined ? undefined : (Date.now() - cached.cachedAt) / 1000;
    if (cached && (age === undefined || (age >= 0 && age < freshSeconds))) {
      this.readStats.cacheHits++;
      return this.usePage(cached.page, cached.cachedAt);
    }
    if ((this.readMode === "cache-only" || cacheOnly) && !refresh) {
      throw new XReadError(
        "cache-miss",
        "No fresh cached X API result is available for this read.",
      );
    }
    if (!this.env.X_BEARER_TOKEN)
      throw new XReadError(
        "configuration",
        "X_BEARER_TOKEN is missing. The official X API is required for this operation.",
      );
    const budget = this.env.PAID_BUDGET.getByName("x-reads");
    const reserved = reservationCost(url, size);
    const admission = await budget.admit(reserved);
    if ("reason" in admission) {
      if (admission.reason === "invalid")
        throw new XReadError("budget", "Cortado's daily X API budget is invalid.");
      if (admission.reason === "paused")
        throw new XReadError(
          "budget",
          "Cortado has paused paid reads after an unexpected X resource charge.",
        );
      if (
        !this.readMode &&
        cached &&
        cached.cachedAt !== undefined &&
        age !== undefined &&
        age >= freshSeconds &&
        age < freshSeconds + STALE_RETENTION_SECONDS
      ) {
        this.readStats.cacheHits++;
        markStale(this, cached.cachedAt);
        return this.usePage(cached.page, cached.cachedAt);
      }
      throw new XReadError(
        "budget",
        "Cortado's remaining daily budget cannot cover this X request. The allowance resets at 00:00 UTC.",
        true,
      );
    }
    let response: Response;
    let body: unknown;
    let nonJson = "";
    const endpoint = lookup ? "lookup" : path.endsWith("/all") ? "archive-search" : "recent-search";
    try {
      const fetcher = this.fetcher;
      this.readStats.upstreamRequests++;
      response = await fetcher(url.href, {
        headers: { Authorization: `Bearer ${this.env.X_BEARER_TOKEN}`, "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(12_000),
        redirect: "manual",
      });
      const text = await response.text();
      try {
        body = JSON.parse(text);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        nonJson = text;
      }
    } catch (cause) {
      const name = str(fields(cause).name);
      console.error({
        message: "X API transport failure",
        host: url.host,
        endpoint,
        name: ["TimeoutError", "AbortError", "TypeError"].includes(name) ? name : "UnknownError",
      });
      if (name === "TimeoutError")
        throw new XReadError("temporary", "The X API request timed out.");
      throw new XReadError("temporary", "The connection to the X API failed.");
    }
    const payload = fields(body);
    const errors = items(payload.errors);
    const data = Array.isArray(payload.data) ? payload.data : payload.data ? [payload.data] : [];
    if (!response.ok || (data.length === 0 && errors.length > 0)) {
      const error = failure(response.status, payload, lookup);
      console.error({
        message: "X API request rejected",
        host: url.host,
        endpoint,
        status: response.status,
        kind: error.kind,
        ...rejectionDetails(response, body, nonJson),
      });
      if (error.kind === "unavailable") {
        await this.cacheUnavailable(key, path, error.message);
      }
      throw error;
    }
    const meta = fields(payload.meta);
    if (!payload.data && (lookup || meta.result_count !== 0)) {
      throw new XReadError("invalid", "X returned an incomplete response.");
    }
    const includes = fields(payload.includes);
    const extra = items(includes.posts ?? includes.tweets);
    const actual =
      (data.length + extra.length) * POST_MICROS + items(includes.users).length * USER_MICROS;
    if (errors.length === 0 || projection === "replyCandidates" || actual > reserved)
      await budget.settle(admission.id, actual);
    if (actual > reserved) {
      throw new XReadError(
        "budget",
        "X returned more billable resources than expected. Cortado has paused new paid reads for this UTC day.",
      );
    }
    if (lookup && fields(data[0]).withheld) {
      const message = "X reports that this post is withheld.";
      await this.cacheUnavailable(key, path, message);
      throw new XReadError("unavailable", message);
    }
    const page: Page = {
      posts: normalizePosts(payload),
      nextToken: str(meta.next_token) || undefined,
    };
    if (errors.length > 0) page.partial = true;
    const cachedAt = Date.now();
    await this.env.X_CACHE.put(key, JSON.stringify({ page, cachedAt }), {
      expirationTtl: freshSeconds + STALE_RETENTION_SECONDS,
    });
    return this.usePage(page, cachedAt);
  }

  private usePage(page: Page, cachedAt?: number): Page {
    for (const id of pagePostIds(page)) this.usedPostIds.add(id);
    if (cachedAt === undefined) this.oldestUsedAt = null;
    else if (this.oldestUsedAt !== null) {
      this.oldestUsedAt = Math.min(this.oldestUsedAt ?? cachedAt, cachedAt);
    }
    return page;
  }

  private async cacheUnavailable(key: string, path: string, message: string): Promise<void> {
    const id = path.slice("/2/tweets/".length);
    await Promise.all([
      this.env.X_CACHE.put(key, JSON.stringify({ error: message }), { expirationTtl: 60 }),
      this.env.X_CACHE.put(unavailableCacheKey(id), JSON.stringify(Date.now()), {
        expirationTtl: POST_FRESH_SECONDS + STALE_RETENTION_SECONDS,
      }),
    ]);
  }
}
