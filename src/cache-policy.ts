export const POST_FRESH_SECONDS = 24 * 60 * 60;
export const DISCUSSION_FRESH_SECONDS = 30 * 60;
export const STALE_RETENTION_SECONDS = 7 * 24 * 60 * 60;

export function unavailableCacheKey(id: string): string {
  return `x:v1:unavailable:${id}`;
}

export async function hasUnavailablePost(
  kv: KVNamespace,
  ids: Iterable<string>,
  cachedAt: number,
): Promise<boolean> {
  const keys = Array.from(new Set(ids), unavailableCacheKey);
  for (let offset = 0; offset < keys.length; offset += 100) {
    const markers = await kv.get<number>(keys.slice(offset, offset + 100), "json");
    for (const stamp of markers.values()) {
      if (stamp !== null && stamp >= cachedAt) return true;
    }
  }
  return false;
}
