import { fields, items, normalizePosts, type Post, str } from "./content.js";
import { USER_AGENT } from "./meta.js";

type ErrorKind = "unavailable" | "temporary" | "budget" | "configuration" | "invalid" | "access";
export class XReadError extends Error {
  constructor(
    public readonly kind: ErrorKind,
    message: string,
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
}

interface Page {
  posts: Post[];
  nextToken?: string;
  partial?: boolean;
}

type CacheEntry = { page: Page } | { error: string };

const POST_MICROS = 5_000;
const USER_MICROS = 10_000;
const MAX_POSTS_WITH_REFERENCES = 4;
const REPLY_CANDIDATE_FIELDS = {
  "post.fields": "created_at,public_metrics,text,note_post,withheld",
};
const FIELDS = {
  "post.fields":
    "article,article_title,attachments,conversation_id,created_at,entities,note_post,public_metrics,text,withheld",
  expansions:
    "author_id,referenced_posts,attachments.media_keys,article.cover_media,article.media_entities",
  "user.fields": "id,name,username",
  "media.fields": "alt_text,media_key,preview_image_url,type,url,variants",
};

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

function logField(text: string, token: string): string {
  return text
    .replaceAll(token, "[redacted]")
    .replace(/\bBearer\s+\S+|\S*[/?]\S*/gi, "[redacted]")
    .replace(/\s+/g, " ")
    .slice(0, 300);
}

export class XApi {
  constructor(
    private readonly env: Env,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async lookup(id: string): Promise<Post> {
    if (!/^[1-9]\d{0,18}$/.test(id)) throw new XReadError("invalid", "Invalid X post ID.");
    const page = await this.request(`/2/tweets/${id}`, {}, 1);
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
      options.replyCandidates,
    );
  }

  private async request(
    path: string,
    params: Record<string, string>,
    size: number,
    replyCandidates = false,
  ): Promise<Page> {
    const url = new URL(path, "https://api.x.com");
    const projection = replyCandidates ? REPLY_CANDIDATE_FIELDS : FIELDS;
    url.search = new URLSearchParams({ ...projection, ...params }).toString();
    const key = await cacheKey(url);
    const cached = await this.env.X_CACHE.get<CacheEntry>(key, "json");
    if (cached) {
      if ("error" in cached) throw new XReadError("unavailable", cached.error);
      return cached.page;
    }
    if (!this.env.X_BEARER_TOKEN)
      throw new XReadError(
        "configuration",
        "X_BEARER_TOKEN is missing. The official X API is required for this operation.",
      );
    const budget = this.env.PAID_BUDGET.getByName("x-reads");
    const costPerResult = replyCandidates
      ? POST_MICROS
      : MAX_POSTS_WITH_REFERENCES * (POST_MICROS + USER_MICROS);
    const reserved = size * costPerResult;
    const reservation = await budget.reserve(reserved);
    if (!reservation)
      throw new XReadError(
        "budget",
        "Cortado's remaining daily budget cannot cover this X request. The allowance resets at 00:00 UTC.",
      );
    let response: Response;
    let body: unknown;
    try {
      const fetcher = this.fetcher;
      response = await fetcher(url.href, {
        headers: { Authorization: `Bearer ${this.env.X_BEARER_TOKEN}`, "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(12_000),
        redirect: "manual",
      });
      body = await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
    } catch (cause) {
      const error = fields(cause);
      const name = str(error.name) || "UnknownError";
      const message = str(error.message) || "No error message";
      console.error("X API transport failure", {
        host: url.host,
        name: logField(name, this.env.X_BEARER_TOKEN),
        message: logField(message, this.env.X_BEARER_TOKEN),
      });
      if (name === "TimeoutError")
        throw new XReadError("temporary", "The X API request timed out.");
      throw new XReadError("temporary", "The connection to the X API failed.");
    }
    const payload = fields(body);
    const lookup = !params.query;
    const errors = items(payload.errors);
    const data = Array.isArray(payload.data) ? payload.data : payload.data ? [payload.data] : [];
    if (!response.ok || (data.length === 0 && errors.length > 0)) {
      const error = failure(response.status, payload, lookup);
      console.error("X API request rejected", {
        host: url.host,
        status: response.status,
        kind: error.kind,
      });
      if (error.kind === "unavailable") {
        await this.env.X_CACHE.put(key, JSON.stringify({ error: error.message }), {
          expirationTtl: 60,
        });
      }
      throw error;
    }
    const meta = fields(payload.meta);
    if (!payload.data && (lookup || meta.result_count !== 0)) {
      throw new XReadError("invalid", "X returned an incomplete response.");
    }
    if (lookup && fields(data[0]).withheld) {
      const message = "X reports that this post is withheld.";
      await this.env.X_CACHE.put(key, JSON.stringify({ error: message }), { expirationTtl: 60 });
      throw new XReadError("unavailable", message);
    }
    const posts = normalizePosts(payload);
    const includes = fields(payload.includes);
    const extra = items(includes.posts ?? includes.tweets);
    const actual =
      (data.length + extra.length) * POST_MICROS + items(includes.users).length * USER_MICROS;
    if (replyCandidates || errors.length === 0 || actual > reserved)
      await budget.settle(reservation, actual);
    if (actual > reserved) {
      throw new XReadError(
        "budget",
        "X returned more billable resources than expected. Cortado has paused new paid reads for this UTC day.",
      );
    }
    const page: Page = { posts, nextToken: str(meta.next_token) || undefined };
    if (errors.length > 0) page.partial = true;
    await this.env.X_CACHE.put(key, JSON.stringify({ page }), {
      expirationTtl: lookup ? 300 : 120,
    });
    return page;
  }
}
