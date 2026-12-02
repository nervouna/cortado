export type Fields = Record<string, unknown>;

export interface Post {
  id: string;
  authorId: string;
  handle: string;
  name: string;
  createdAt: string;
  text: string;
  parentId?: string;
  conversationId?: string;
  metrics: {
    likes?: number;
    replies?: number;
    reposts?: number;
    quotes?: number;
    bookmarks?: number;
    views?: number;
  };
  article?: { id?: string; title: string; text: string };
  repostId?: string;
  quoteId?: string;
  quote?: Post;
  media: { type: string; url: string; alt?: string }[];
  source: "X API" | "FxTwitter";
}

export function fields(value: unknown): Fields {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Fields;
  return {};
}

export function items(value: unknown): Fields[] {
  return Array.isArray(value) ? value.map(fields) : [];
}

export function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function webUrl(value: unknown): string {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\s<>]/.test(value)) return "";
  return URL.canParse(value) ? value : "";
}

function indexById(records: Fields[], key = "id"): Map<string, Fields> {
  const index = new Map<string, Fields>();
  for (const entry of records) {
    const id = str(entry[key]);
    if (id) index.set(id, entry);
  }
  return index;
}

export function expandLinks(text: string, urls: Fields[]): string {
  const replacements = new Map<string, string>();
  for (const entity of urls) {
    const long = webUrl(entity.unwound_url) || webUrl(entity.expanded_url);
    if (long) replacements.set(str(entity.url), long);
  }
  return text.replace(
    /https?:\/\/t\.co\/[0-9A-Za-z]+/g,
    (match) => replacements.get(match) ?? match,
  );
}

function formattedBlocks(state: Fields): string {
  const entities = indexById(items(state.entities ?? state.entityMap), "key");
  const paragraphs: string[] = [];
  const prefixes: Record<string, string> = {
    "header-one": "### ",
    "header-two": "#### ",
    "unordered-list-item": "- ",
    "ordered-list-item": "1. ",
    blockquote: "> ",
  };
  for (const block of items(state.blocks)) {
    let line = expandLinks(str(block.text), items(fields(block.data).urls)).trim();
    if (block.type === "atomic") {
      const parts: string[] = [];
      for (const range of items(block.entity_ranges ?? block.entityRanges)) {
        const entity = fields(entities.get(String(range.key))?.value);
        const data = fields(entity.data);
        if (entity.type === "MARKDOWN" || entity.type === "markdown") {
          parts.push(str(data.markdown));
        }
        if (entity.type === "DIVIDER" || entity.type === "divider") parts.push("---");
        const postId = str(data.tweetId ?? data.post_id);
        if (/^\d+$/.test(postId)) parts.push(`https://x.com/i/web/status/${postId}`);
      }
      if (parts.length > 0) line = parts.join("\n");
    }
    if (line) paragraphs.push((prefixes[str(block.type)] ?? "") + line);
  }
  return paragraphs.join("\n\n");
}

export function articleContent(value: unknown, titleField?: unknown): Post["article"] {
  const data = fields(value);
  const titleObject = fields(titleField);
  const title = str(data.title) || str(titleField) || str(titleObject.title);
  if (!value && !title) return undefined;
  const body = str(data.text) || str(data.plain_text);
  return {
    id: str(data.id ?? titleObject.id) || undefined,
    title,
    text:
      expandLinks(body, items(fields(data.entities).urls)) ||
      formattedBlocks(fields(data.content_state ?? data.content)),
  };
}

export function matchesArticle(post: Post, id: string): boolean {
  if (!post.article || post.repostId || !/^\d+$/.test(id)) return false;
  if (post.article.id) return post.article.id === id;
  if (post.quoteId) return false;
  const link = URL.parse(post.text.trim());
  if (!link || !["https:", "http:"].includes(link.protocol)) return false;
  const hosts = [
    "x.com",
    "twitter.com",
    "www.x.com",
    "www.twitter.com",
    "mobile.x.com",
    "mobile.twitter.com",
  ];
  return hosts.includes(link.hostname) && link.pathname.replace(/\/$/, "") === `/i/article/${id}`;
}

export function mediaVariant(value: unknown): string {
  const variants = items(value).filter((item) => webUrl(item.url));
  const files = variants.filter((item) => item.content_type === "video/mp4");
  files.sort(
    (a, b) => (count(b.bit_rate ?? b.bitrate) ?? 0) - (count(a.bit_rate ?? a.bitrate) ?? 0),
  );
  return str(files[0]?.url ?? variants[0]?.url);
}

function officialMedia(raw: Fields, index: Map<string, Fields>): Post["media"] {
  const keys = fields(raw.attachments).media_keys;
  const article = fields(raw.article);
  const references: unknown[] = Array.isArray(keys) ? [...keys] : [];
  if (article.cover_media) references.push(article.cover_media);
  if (Array.isArray(article.media_entities)) references.push(...article.media_entities);
  const media: Post["media"] = [];
  for (const reference of references) {
    const inline = fields(reference);
    const key = str(reference) || str(inline.media_key);
    const item = index.get(key) ?? inline;
    const playable = mediaVariant(item.variants) || webUrl(item.url);
    const url = playable || webUrl(item.preview_image_url);
    if (!url || media.some((entry) => entry.url === url)) continue;
    const type = str(item.type) || "media";
    media.push({
      type: playable ? type : `${type} preview`,
      url,
      alt: str(item.alt_text) || undefined,
    });
  }
  return media;
}

export function normalizePosts(payload: unknown): Post[] {
  const response = fields(payload);
  const data = Array.isArray(response.data) ? items(response.data) : [fields(response.data)];
  const includes = fields(response.includes);
  const users = indexById(items(includes.users));
  const media = indexById(items(includes.media), "media_key");
  const quotedPosts = indexById([...data, ...items(includes.posts ?? includes.tweets)]);
  function normalize(raw: Fields, expandQuote: boolean): Post {
    const id = str(raw.id);
    const authorId = str(raw.author_id);
    const user = users.get(authorId);
    const refs = items(raw.referenced_posts ?? raw.referenced_tweets);
    const note = fields(raw.note_post ?? raw.note_tweet);
    const entities = [...items(fields(raw.entities).urls), ...items(fields(note.entities).urls)];
    const metrics = fields(raw.public_metrics);
    const quoteId = str(refs.find((ref) => ref.type === "quoted")?.id);
    const quote = expandQuote ? quotedPosts.get(quoteId) : undefined;
    return {
      id,
      authorId,
      handle: str(user?.username),
      name: str(user?.name),
      createdAt: str(raw.created_at),
      text: expandLinks(str(note.text) || str(raw.text), entities),
      parentId: str(refs.find((ref) => ref.type === "replied_to")?.id) || undefined,
      conversationId: str(raw.conversation_id) || undefined,
      metrics: {
        likes: count(metrics.like_count),
        replies: count(metrics.reply_count),
        reposts: count(metrics.repost_count ?? metrics.retweet_count),
        quotes: count(metrics.quote_count),
        bookmarks: count(metrics.bookmark_count),
        views: count(metrics.impression_count),
      },
      article: articleContent(raw.article, raw.article_title),
      repostId: str(refs.find((ref) => ref.type === "retweeted")?.id) || undefined,
      quoteId: quoteId || undefined,
      quote: quote && !quote.withheld && quoteId !== id ? normalize(quote, false) : undefined,
      media: officialMedia(raw, media),
      source: "X API",
    };
  }
  return data
    .filter((post) => !post.withheld && /^\d+$/.test(str(post.id)))
    .map((post) => normalize(post, true));
}

function excerpt(text: string, max: number): string {
  if (text.length <= max) return text;
  const suffix = "\n[… truncated]";
  if (max <= suffix.length) return suffix.trim().slice(0, Math.max(0, max));
  const end = text.slice(0, max - suffix.length).replace(/[\uD800-\uDBFF]$/, "");
  return end.trimEnd() + suffix;
}

export type ArticleFormat = "full" | "link";

export function renderPost(
  post: Post,
  maxChars = 24_000,
  articleFormat: ArticleFormat = "full",
): string {
  const path = /^[A-Za-z0-9_]{1,15}$/.test(post.handle) ? post.handle : "i/web";
  const permalink = `https://x.com/${path}/status/${post.id}`;
  const article = articleFormat === "link" ? post.article : undefined;
  const link =
    article?.id && /^[1-9]\d{0,18}$/.test(article.id)
      ? `https://x.com/i/article/${article.id}`
      : permalink;
  const who = [post.name, post.handle && `(@${post.handle})`].filter(Boolean).join(" ");
  const fallbackAuthor = post.authorId ? `Author ID ${post.authorId}` : "Author unavailable";
  const header = [
    `**${who || fallbackAuthor}**`,
    [
      post.createdAt || "Time unavailable",
      `[${article ? "Article" : "Post"}](${link})`,
      `Source: ${post.source}`,
    ].join("  /  "),
  ];
  const start = header.join("\n");
  if (article) return excerpt(`${start}\n\n### ${article.title || "Article"}`, maxChars);
  const metrics = Object.entries(post.metrics).filter((entry) => entry[1] !== undefined);
  const details = metrics.map(([name, value]) => `${value} ${name}`).join(", ");
  const footer = [details && `Engagement: ${details}`];
  for (const item of post.media) {
    footer.push(`- ${item.type}: <${item.url}>${item.alt ? ` (alt: ${item.alt})` : ""}`);
  }
  if (post.quote) {
    const quote = renderPost(post.quote, Math.min(3000, Math.floor(maxChars / 3)), articleFormat);
    footer.push(`Quoted post:\n${quote.replace(/^/gm, "> ")}`);
  } else if (post.quoteId) {
    footer.push(`Quoted post unavailable: <https://x.com/i/web/status/${post.quoteId}>`);
  }
  const tail = footer.filter(Boolean).join("\n");
  const body = [post.text];
  if (post.article) {
    body.push(
      `### ${post.article.title || "Article"}`,
      post.article.text || "[Article body unavailable from this source.]",
    );
  }
  const available = Math.max(0, maxChars - start.length - 4);
  const bodyBudget = Math.max(available - tail.length, Math.floor(available / 2));
  const content = excerpt(body.filter(Boolean).join("\n\n"), bodyBudget);
  const detailsText = excerpt(tail, available - content.length);
  return excerpt([start, content, detailsText].filter(Boolean).join("\n\n"), maxChars);
}
