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
    throw new Error("FxTwitter reports that this post is protected.");
  if (status === 401 || status === 403)
    throw new Error(`FxTwitter rejected the request (status ${status}).`);
  if (raw.reason === "deleted") throw new Error("FxTwitter reports that this post was deleted.");
  if (status === 404)
    throw new Error("Post not found on FxTwitter. It was deleted or does not exist.");
  if (status === 429) throw new Error("The FxTwitter fallback is rate limited. Try again later.");
  if (raw.type === "tombstone") throw new Error("FxTwitter reports that this post is unavailable.");
  if (status !== 200 || raw.type !== "status" || raw.id !== id || !str(fields(raw.author).id)) {
    throw new Error("FxTwitter could not return a readable public post.");
  }
  return normalizeStatus(raw, true);
}
