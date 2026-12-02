import { hasUnavailablePost, POST_FRESH_SECONDS, STALE_RETENTION_SECONDS } from "./cache-policy.js";
import {
  articleContent,
  count,
  expandLinks,
  type Fields,
  fields,
  items,
  mediaVariant,
  type Post,
  str,
  webUrl,
} from "./content.js";
import { USER_AGENT } from "./meta.js";

const RETAIN_SECONDS = POST_FRESH_SECONDS + STALE_RETENTION_SECONDS;

class UnavailableFallback extends Error {}

export function fallbackCacheKey(id: string): string {
  return `fx:v1:status:${id}`;
}

interface Snapshot {
  post: Post;
  cachedAt: number;
}

export class FallbackCache {
  constructor(
    private readonly kv: KVNamespace,
    private readonly fetchPost: typeof fetchFallback = fetchFallback,
  ) {}

  async cached(id: string): Promise<(Snapshot & { staleSince?: number }) | null> {
    const value = await this.kv.get<Snapshot>(fallbackCacheKey(id), "json");
    if (
      !value ||
      value.post?.id !== id ||
      value.post.source !== "FxTwitter" ||
      !Number.isFinite(value.cachedAt)
    )
      return null;
    const age = Date.now() - value.cachedAt;
    if (
      age < 0 ||
      age >= RETAIN_SECONDS * 1000 ||
      (await hasUnavailablePost(this.kv, [id], value.cachedAt))
    )
      return null;
    const post = await this.visibleQuote(value.post, value.cachedAt);
    return {
      post,
      cachedAt: value.cachedAt,
      staleSince: age >= POST_FRESH_SECONDS * 1000 ? value.cachedAt : undefined,
    };
  }

  private async visibleQuote(post: Post, verifiedAt: number): Promise<Post> {
    if (post.quote && (await hasUnavailablePost(this.kv, [post.quote.id], verifiedAt)))
      return { ...post, quote: undefined };
    return post;
  }

  async read(id: string, verifiedAt = 0): Promise<Post> {
    const cached = await this.cached(id);
    if (cached && cached.staleSince === undefined) return cached.post;
    if (await hasUnavailablePost(this.kv, [id], verifiedAt))
      throw new UnavailableFallback("X reported this post as unavailable.");
    const key = fallbackCacheKey(id);
    let post: Post;
    try {
      post = await this.visibleQuote(await this.fetchPost(id), 0);
    } catch (error) {
      if (error instanceof UnavailableFallback) await this.kv.delete(key);
      throw error;
    }
    await this.kv.put(key, JSON.stringify({ post, cachedAt: Date.now() }), {
      expirationTtl: RETAIN_SECONDS,
    });
    return post;
  }
}

function fallbackMedia(raw: Fields): Post["media"] {
  const result: Post["media"] = [];
  const media = fields(raw.media);
  const statusMedia = [...items(media.photos), ...items(media.videos)];
  if (media.external) statusMedia.push(fields(media.external));
  for (const entry of statusMedia) {
    const url = webUrl(entry.url);
    if (url)
      result.push({ type: str(entry.type) || "media", url, alt: str(entry.altText) || undefined });
  }
  const article = fields(raw.article);
  const attachments = [fields(article.cover_media), ...items(article.media_entities)];
  for (const entry of attachments) {
    const info = fields(entry.media_info);
    const video = mediaVariant(fields(info.video_info).variants);
    const url = video || webUrl(info.original_img_url) || webUrl(info.media_url_https);
    if (url && !result.some((item) => item.url === url)) {
      result.push({
        type: str(info.type) || "image",
        url,
        alt: str(info.ext_alt_text) || undefined,
      });
    }
  }
  return result;
}

function normalizeStatus(raw: Fields, expandQuote: boolean): Post {
  const author = fields(raw.author);
  const quote = fields(raw.quote);
  const date = new Date(str(raw.created_at));
  const facets = items(fields(raw.raw_text).facets).filter((facet) => facet.type === "url");
  const urls = facets.map((facet) => ({ url: facet.original, expanded_url: facet.replacement }));
  const quoteAvailable =
    expandQuote && quote.type === "status" && fields(quote.author).protected !== true;
  return {
    id: str(raw.id),
    authorId: str(author.id),
    handle: str(author.screen_name),
    name: str(author.name),
    createdAt: Number.isFinite(date.getTime()) ? date.toISOString() : "",
    text: expandLinks(str(raw.text), urls),
    parentId: str(fields(raw.replying_to).status) || undefined,
    metrics: {
      likes: count(raw.likes),
      replies: count(raw.replies),
      reposts: count(raw.reposts),
      quotes: count(raw.quotes),
      bookmarks: count(raw.bookmarks),
      views: count(raw.views),
    },
    article: articleContent(raw.article),
    quoteId: str(quote.id) || undefined,
    quote: quoteAvailable ? normalizeStatus(quote, false) : undefined,
    media: fallbackMedia(raw),
    source: "FxTwitter",
  };
}

export async function fetchFallback(id: string, fetcher: typeof fetch = fetch): Promise<Post> {
  if (!/^[1-9]\d{0,18}$/.test(id)) throw new Error("Invalid X post ID.");
  let response: Response;
  try {
    response = await fetcher(`https://api.fxtwitter.com/2/status/${id}`, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new Error("The FxTwitter fallback could not reach its data source. Try again later.");
  }
  const result = fields(await response.json().catch(() => null));
  const raw = fields(result.status);
  const status = response.ok ? count(result.code) : response.status;
  if (raw.reason === "private" || fields(raw.author).protected === true)
    throw new UnavailableFallback("FxTwitter reports that this post is protected.");
  if (status === 401 || status === 403) {
    const message = `FxTwitter rejected the request (status ${status}).`;
    if (raw.type === "tombstone" || raw.reason === "deleted")
      throw new UnavailableFallback(message);
    throw new Error(message);
  }
  if (raw.reason === "deleted")
    throw new UnavailableFallback("FxTwitter reports that this post was deleted.");
  if (status === 404)
    throw new UnavailableFallback("Post not found on FxTwitter. It was deleted or does not exist.");
  if (status === 429) throw new Error("The FxTwitter fallback is rate limited. Try again later.");
  if (raw.type === "tombstone")
    throw new UnavailableFallback("FxTwitter reports that this post is unavailable.");
  if (status !== 200 || raw.type !== "status" || raw.id !== id || !str(fields(raw.author).id)) {
    throw new Error("FxTwitter could not return a readable public post.");
  }
  return normalizeStatus(raw, true);
}
