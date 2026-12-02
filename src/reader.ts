import { type ArticleFormat, matchesArticle, type Post, renderPost } from "./content.js";
import { FallbackCache, fetchFallback } from "./fallback.js";
import { isBotReply, replyBotHandles } from "./reply-filter.js";
import { type PostUrl, parsePostUrl } from "./urls.js";
import { markStale, type XApi, XReadError } from "./x.js";

type Api = Pick<XApi, "lookup" | "search" | "staleSince" | "oldestUsedAt">;
type Fallback = FallbackCache | typeof fetchFallback;
type FallbackResult = { post: Post; staleSince?: number };
type SearchOptions = Parameters<XApi["search"]>[1];
export interface ReplyOptions {
  sort?: "popular" | "recent";
  limit?: number;
  include_nested?: boolean;
}

const PAGE_SIZE = 10;
const MAX_THREAD_POSTS = 20;
const MAX_ANCESTOR_LOOKUPS = 4;
const MAX_NESTED_PARENTS = 8;
const POST_PAGE_CHARS = 16_000;

async function sample(api: Api, query: string, options: SearchOptions, maxPages = 2) {
  const posts = new Map<string, Post>();
  let nextToken: string | undefined;
  let pages = 0;
  let partial = false;
  let repeatedCursor = false;
  const seenTokens = new Set<string>();
  while (pages < maxPages) {
    const result = await api.search(query, { maxResults: PAGE_SIZE, ...options, nextToken });
    pages++;
    partial ||= result.partial === true;
    for (const post of result.posts) posts.set(post.id, post);
    nextToken = result.nextToken;
    if (!nextToken) break;
    repeatedCursor = seenTokens.has(nextToken);
    if (repeatedCursor) break;
    seenTokens.add(nextToken);
  }
  return {
    posts: [...posts.values()],
    pages,
    partial,
    repeatedCursor,
    hasMore: Boolean(nextToken),
  };
}

async function fallbackPost(
  api: Api,
  fallback: Fallback,
  id: string,
  cacheOnly: boolean,
): Promise<FallbackResult | null> {
  if (cacheOnly) return fallback instanceof FallbackCache ? fallback.cached(id) : null;
  const post =
    fallback instanceof FallbackCache
      ? await fallback.read(id, api.oldestUsedAt ?? 0)
      : await fallback(id);
  return { post };
}

function useFallback(api: Api, result: FallbackResult): Post {
  if (result.staleSince !== undefined) markStale(api, result.staleSince);
  return result.post;
}

async function resolvePost(api: Api, link: PostUrl, fallback?: Fallback | null): Promise<Post> {
  if (link.kind === "post") return api.lookup(link.id);
  const query = `url:"x.com/i/article/${link.id}" OR url:"twitter.com/i/article/${link.id}"`;
  let nextToken: string | undefined;
  const checked = new Set<string>();
  for (let page = 0; page < 2; page++) {
    const result = await api.search(query, {
      archive: true,
      articleLookup: true,
      maxResults: PAGE_SIZE,
      nextToken,
    });
    const publisher = result.posts.find((post) => matchesArticle(post, link.id));
    if (publisher) return publisher;
    if (fallback) {
      for (const candidate of result.posts) {
        if (checked.size >= 2) break;
        if (!candidate.article || candidate.article.id || checked.has(candidate.id)) continue;
        checked.add(candidate.id);
        const other = await fallbackPost(
          api,
          fallback,
          candidate.id,
          api.staleSince !== undefined,
        ).catch(() => null);
        if (other?.post.id === candidate.id && matchesArticle(other.post, link.id)) {
          const verified = useFallback(api, other);
          return candidate.article.text ? candidate : verified;
        }
      }
    }
    nextToken = result.nextToken;
    if (!nextToken) break;
  }
  throw new XReadError(
    "unavailable",
    "No publishing post for this Article was verified in the archive search results. It may be private, deleted, or unindexed. Try the author's status URL.",
  );
}

function postPage(post: Post, offset: number): string {
  const text = renderPost(post, Number.POSITIVE_INFINITY);
  if (offset === 0 && text.length <= POST_PAGE_CHARS) return text;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= text.length) {
    throw new Error("The offset is outside this post. Start with offset 0.");
  }
  let end = Math.min(offset + POST_PAGE_CHARS, text.length);
  const finalUnit = text.charCodeAt(end - 1);
  if (end < text.length && finalUnit >= 0xd800 && finalUnit <= 0xdbff) end--;
  const header = `Post ${post.id} from ${post.source} (characters ${offset + 1}–${end} of ${text.length})`;
  const next = end < text.length ? `\n\nContinue with read_post and offset ${end}.` : "";
  return `${header}\n\n${text.slice(offset, end)}${next}`;
}

async function hydrateQuotes(api: Api, posts: Post[], cacheOnly = false): Promise<Post[]> {
  const lookedUp = new Map<string, Post | null>();
  const result: Post[] = [];
  for (const post of posts) {
    const id = post.quoteId;
    if (!id || post.source !== "X API") {
      result.push(post);
      continue;
    }
    let quote = post.quote;
    if (
      !quote?.handle ||
      !quote.name ||
      !quote.createdAt ||
      !(quote.text || quote.article?.text || quote.media.length)
    ) {
      let found = lookedUp.get(id);
      if (found === undefined) {
        try {
          found = cacheOnly
            ? await api.lookup(id, "quotedPost", true)
            : await api.lookup(id, "quotedPost");
        } catch (error) {
          if (
            !(error instanceof XReadError) ||
            (error.kind !== "unavailable" && !(cacheOnly && error.kind === "cache-miss"))
          )
            throw error;
          found = null;
        }
        lookedUp.set(id, found);
      }
      quote = found ?? undefined;
    }
    if (quote) quote = { ...quote, quote: undefined, quoteId: undefined };
    result.push({ ...post, quote });
  }
  return result;
}

export async function readPost(
  api: Api,
  url: string,
  fallback: Fallback | null = fetchFallback,
  offset = 0,
) {
  const link = parsePostUrl(url);
  const saved =
    link.kind === "post" && fallback instanceof FallbackCache
      ? await fallback.cached(link.id)
      : null;
  const freshFallback = saved && saved.staleSince === undefined ? saved.post : undefined;
  let post: Post;
  try {
    post = freshFallback
      ? await api.lookup(link.id, "post", true)
      : await resolvePost(api, link, fallback);
  } catch (error) {
    if (!(error instanceof XReadError)) throw error;
    if (error.kind === "cache-miss" && freshFallback) {
      post = freshFallback;
    } else {
      if (
        !fallback ||
        link.kind !== "post" ||
        (!error.localBudgetExhausted &&
          error.kind !== "temporary" &&
          error.kind !== "configuration")
      )
        throw error;
      const other = await fallbackPost(api, fallback, link.id, error.localBudgetExhausted);
      if (!other) throw error;
      post = useFallback(api, other);
    }
  }

  if (fallback && post.source === "X API" && post.article && !post.article.text) {
    const other = freshFallback
      ? { post: freshFallback }
      : await fallbackPost(api, fallback, post.id, api.staleSince !== undefined).catch(() => null);
    const expectedArticle = link.kind === "article" ? link.id : post.article.id;
    if (
      other?.post.article?.text &&
      other.post.id === post.id &&
      (!expectedArticle || matchesArticle(other.post, expectedArticle))
    ) {
      post = useFallback(api, other);
    }
  }
  const [withQuote] = await hydrateQuotes(api, [post], Boolean(freshFallback));
  return postPage(withQuote ?? post, offset);
}

function needsArchive(post: Post): boolean {
  const age = Date.now() - Date.parse(post.createdAt);
  return !Number.isFinite(age) || age > 6 * 86_400_000;
}

function oldestFirst(a: Post, b: Post): number {
  const difference = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  return difference || a.id.length - b.id.length || a.id.localeCompare(b.id);
}

function renderCollection(posts: Post[], articleFormat: ArticleFormat = "full"): string[] {
  const chars = Math.min(2400, Math.floor(12_000 / Math.max(1, posts.length)));
  return posts.map((post) => renderPost(post, chars, articleFormat));
}

export async function readThread(api: Api, url: string) {
  const target = await resolvePost(api, parsePostUrl(url));
  if (!target.authorId || !target.conversationId) {
    throw new Error("X did not return the author or conversation ID needed to verify this thread.");
  }
  const rootId = target.conversationId;
  const authorFilter = /^[A-Za-z0-9_]{1,15}$/.test(target.handle) ? ` from:${target.handle}` : "";
  const result = await sample(api, `conversation_id:${rootId}${authorFilter}`, {
    archive: rootId !== target.id || needsArchive(target),
    sinceId: rootId,
    order: "recency",
  });
  const belongsToAuthor = (post: Post) =>
    post.authorId === target.authorId && post.conversationId === rootId;
  const candidates = result.posts.filter(belongsToAuthor);
  if (result.hasMore && !candidates.some((post) => post.parentId === target.id)) {
    const direct = await api.search(`in_reply_to_tweet_id:${target.id}${authorFilter}`, {
      archive: needsArchive(target),
      sinceId: target.id,
      maxResults: PAGE_SIZE,
    });
    candidates.push(...direct.posts.filter(belongsToAuthor));
  }
  const known = new Map(candidates.map((post) => [post.id, post]));
  known.set(target.id, target);
  let cursor = target;
  const seen = new Set([target.id]);
  const ancestors: Post[] = [];
  const notes: string[] = [];
  let lookups = 0;
  while (cursor.parentId && !seen.has(cursor.parentId)) {
    let parent = known.get(cursor.parentId);
    if (!parent) {
      if (lookups === MAX_ANCESTOR_LOOKUPS) {
        notes.push("The ancestor lookup limit was reached.");
        break;
      }
      lookups++;
      try {
        parent = await api.lookup(cursor.parentId);
      } catch (error) {
        if (!(error instanceof XReadError) || error.kind !== "unavailable") throw error;
        notes.push("An earlier parent post is unavailable.");
        break;
      }
    }
    if (parent.authorId !== target.authorId || parent.conversationId !== rootId) break;
    ancestors.push(parent);
    seen.add(parent.id);
    cursor = parent;
  }

  const descendants = [target];
  for (const post of descendants) {
    for (const reply of candidates) {
      if (reply.parentId !== post.id || seen.has(reply.id)) continue;
      seen.add(reply.id);
      descendants.push(reply);
    }
  }
  const later = descendants.slice(1).sort(oldestFirst);
  const earlierLimit = Math.max(5, MAX_THREAD_POSTS - 1 - later.length);
  const earlier = ancestors.slice(0, earlierLimit).reverse();
  const posts = [...earlier, target, ...later].slice(0, MAX_THREAD_POSTS);
  if (result.hasMore) {
    notes.push(
      "More search results exist beyond the two-page sample. To continue from any displayed post, pass its link to read_thread.",
    );
  }
  if (posts.length < seen.size) notes.push(`Output is limited to ${MAX_THREAD_POSTS} posts.`);
  return [
    "# Author thread",
    `Showing ${posts.length} connected post(s), oldest first. Requested post: ${target.id}.`,
    ...notes,
    ...renderCollection(await hydrateQuotes(api, posts), "link"),
  ].join("\n\n");
}

function engagement(post: Post): number {
  const { likes = 0, replies = 0, reposts = 0, quotes = 0 } = post.metrics;
  return likes + replies + reposts + quotes;
}

function describeSearch(
  label: string,
  order: string,
  result: Awaited<ReturnType<typeof sample>>,
  count: number,
) {
  let coverage = result.hasMore ? "more pages available" : "pagination exhausted";
  if (result.repeatedCursor) coverage = "pagination stopped on a repeated cursor";
  const partial = result.partial ? " X also reported partial results." : "";
  const unit = result.pages === 1 ? "page" : "pages";
  return `${label} search requested X sort_order=${order} and returned ${count} unique candidates across ${result.pages} ${unit} (${coverage}).${partial}`;
}

export async function readReplies(api: Api, url: string, options: ReplyOptions = {}) {
  const limit = options.limit ?? 8;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20)
    throw new Error("limit must be an integer from 1 to 20.");
  const sort = options.sort ?? "popular";
  const link = parsePostUrl(url);
  const target =
    link.kind === "post" ? await api.lookup(link.id, "replyRoot") : await resolvePost(api, link);
  const popular = sort === "popular";
  const order = popular ? "relevancy" : "recency";
  const searchOptions: SearchOptions = {
    archive: needsArchive(target),
    sinceId: target.id,
    order,
  };
  const compare = (a: Post, b: Post) => {
    if (sort === "popular") {
      const difference = engagement(b) - engagement(a);
      if (difference) return difference;
    }
    return oldestFirst(b, a);
  };

  const directQuery = `in_reply_to_tweet_id:${target.id}`;
  const excludedAuthors = replyBotHandles.map((handle) => `-from:${handle}`).join(" ");
  const direct = popular
    ? await sample(
        api,
        `${directQuery} ${excludedAuthors}`,
        {
          ...searchOptions,
          replyCandidates: true,
          maxResults: 25,
        },
        4,
      )
    : await sample(api, directQuery, searchOptions);
  const candidates = direct.posts.filter(
    (post) => post.parentId === target.id || (popular && !post.parentId),
  );
  const ranked = candidates.filter((post) => !isBotReply(post)).sort(compare);
  const children = new Map<string, Post[]>();
  let sampled = ranked.length;
  let filtered = candidates.length - ranked.length;
  const coverage = [describeSearch("Direct", order, direct, candidates.length)];
  if (target.metrics.replies !== undefined)
    coverage.push(`The publishing post reports ${target.metrics.replies} replies.`);
  const times = candidates.map((post) => Date.parse(post.createdAt)).filter(Number.isFinite);
  if (times.length)
    coverage.push(
      `Direct candidate times range from ${new Date(Math.min(...times)).toISOString()} to ${new Date(Math.max(...times)).toISOString()}.`,
    );
  const nestUnder = ranked.slice(0, Math.min(limit, MAX_NESTED_PARENTS));
  if (options.include_nested && limit > 1 && nestUnder.length) {
    const query = nestUnder.map((post) => `in_reply_to_tweet_id:${post.id}`).join(" OR ");
    const nested = await sample(api, query, searchOptions);
    const parentIds = new Set(nestUnder.map((post) => post.id));
    const nestedCandidates = nested.posts.filter(
      (post) => post.parentId && parentIds.has(post.parentId),
    );
    coverage.push(describeSearch("Second-level", order, nested, nestedCandidates.length));
    for (const child of nestedCandidates.sort(compare)) {
      if (isBotReply(child)) {
        filtered++;
        continue;
      }
      if (!child.parentId) continue;
      const group = children.get(child.parentId) ?? [];
      group.push(child);
      children.set(child.parentId, group);
      sampled++;
    }
  }
  const selected: Post[] = [];
  let unverified = 0;
  for (const candidate of ranked) {
    if (selected.length >= limit) break;
    let parent = candidate;
    if (popular && (!candidate.handle || !candidate.parentId)) {
      try {
        parent = await api.lookup(candidate.id);
      } catch (error) {
        if (!(error instanceof XReadError) || error.kind !== "unavailable") throw error;
        unverified++;
        continue;
      }
      if (parent.parentId !== target.id) {
        unverified++;
        continue;
      }
      if (isBotReply(parent)) {
        filtered++;
        sampled--;
        continue;
      }
    }
    selected.push({ ...parent, metrics: candidate.metrics });
    const group = children.get(parent.id) ?? [];
    selected.push(...group.slice(0, limit - selected.length));
  }
  const rendered = renderCollection(await hydrateQuotes(api, selected)).map((text, index) => {
    const post = selected[index];
    return post && post.parentId !== target.id ? `**Reply to ${post.parentId}**\n\n${text}` : text;
  });
  const sorting = sort === "popular" ? "by likes + replies + reposts + quotes" : "newest first";
  const notes = [
    `# Replies to post ${target.id}`,
    `Showing ${selected.length} of ${sampled} sampled replies, sorted ${sorting} within each level.`,
    ...coverage,
    `Cortado filtered ${filtered} bot replies or requests from the retrieved candidates.${popular ? ` Direct search also excluded posts by ${replyBotHandles.map((handle) => `@${handle}`).join(", ")}.` : ""}`,
  ];
  if (unverified)
    notes.push(`Could not verify ${unverified} direct candidates during post lookup.`);
  if (options.include_nested)
    notes.push(
      `Second-level replies follow their parent; up to ${MAX_NESTED_PARENTS} parents are searched.`,
    );
  if (!selected.length) {
    let reason = "X returned no visible direct replies.";
    if (candidates.length) reason = "No direct replies remained after filtering.";
    if (unverified) reason = "No direct replies could be verified for display.";
    notes.push(reason);
  }
  return [...notes, ...rendered].join("\n\n");
}
