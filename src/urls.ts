const hosts = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "m.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
  "m.twitter.com",
]);

export type PostUrl = { kind: "article" | "post"; id: string };

function invalidUrl(): Error {
  return new Error("Use a public X or Twitter status URL or an X Article URL.");
}

export function parsePostUrl(input: string): PostUrl {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw invalidUrl();
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    !hosts.has(url.hostname) ||
    url.username ||
    url.password ||
    url.port
  ) {
    throw invalidUrl();
  }

  const article = /^\/i\/article\/([1-9]\d{0,18})\/?$/.exec(url.pathname);
  if (article?.[1]) return { kind: "article", id: article[1] };

  const post =
    /^\/(?:i\/web|[A-Za-z0-9_]{1,15})\/status(?:es)?\/([1-9]\d{0,18})(?:\/(?:article|(?:photo|video)\/[1-4]))?\/?$/.exec(
      url.pathname,
    );
  if (post?.[1]) return { kind: "post", id: post[1] };
  throw invalidUrl();
}
