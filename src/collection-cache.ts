import {
  DISCUSSION_FRESH_SECONDS,
  hasUnavailablePost,
  STALE_RETENTION_SECONDS,
} from "./cache-policy.js";
import type { ReplyOptions } from "./reader.js";
import { parsePostUrl } from "./urls.js";
import { type XApi, XReadError } from "./x.js";

type Tool = "read_replies" | "read_thread";
interface Snapshot {
  cachedAt: number;
  postIds: string[];
  text: string;
}

const lifetime = DISCUSSION_FRESH_SECONDS + STALE_RETENTION_SECONDS;

function collectionKey(tool: Tool, url: string, options: ReplyOptions): string {
  const { kind, id } = parsePostUrl(url);
  const base = `collection:v1:${tool}:${kind}:${id}`;
  if (tool === "read_thread") return base;
  return `${base}:${options.sort ?? "popular"}:${options.limit ?? 8}:${options.include_nested ?? false}`;
}

async function availableSnapshot(cache: KVNamespace, key: string): Promise<Snapshot | null> {
  const snapshot = await cache.get<Snapshot>(key, "json");
  if (!snapshot) return null;
  const age = Date.now() - snapshot.cachedAt;
  if (age < 0 || age >= lifetime * 1000) return null;
  if (await hasUnavailablePost(cache, snapshot.postIds, snapshot.cachedAt)) return null;
  return snapshot;
}

export async function readCollection(
  cache: KVNamespace,
  api: XApi,
  tool: Tool,
  url: string,
  options: ReplyOptions,
  read: () => Promise<string>,
): Promise<string> {
  const key = collectionKey(tool, url, options);
  let text: string;
  try {
    text = await read();
  } catch (error) {
    if (!(error instanceof XReadError) || !error.localBudgetExhausted || api.sawUnavailable)
      throw error;
    const previous = await availableSnapshot(cache, key);
    if (!previous) throw error;
    api.staleSince = previous.cachedAt;
    return previous.text;
  }
  const cachedAt = api.oldestUsedAt;
  if (api.staleSince !== undefined || cachedAt == null || api.sawUnavailable) return text;
  const snapshot: Snapshot = { cachedAt, postIds: [...api.usedPostIds], text };
  const encoded = JSON.stringify(snapshot);
  try {
    if ((await cache.get(key)) !== encoded) {
      const expiration = Math.floor(cachedAt / 1000) + lifetime;
      await cache.put(key, encoded, { expiration });
    }
  } catch {
    console.warn("Could not save the collection snapshot.");
  }
  return text;
}
