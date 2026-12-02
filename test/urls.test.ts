import { describe, expect, it } from "vitest";
import { parsePostUrl } from "../src/urls.js";

describe("post links", () => {
  it.each([
    "https://x.com/XDevelopers/status/123",
    "https://twitter.com/XDevelopers/status/123?ref_src=twsrc%5Etfw",
    "http://mobile.twitter.com/XDevelopers/status/123?s=20",
    "https://mobile.x.com/XDevelopers/status/123/",
    "https://m.twitter.com/XDevelopers/status/123#replies",
    "https://www.twitter.com/i/web/status/123",
    "https://x.com/i/web/status/123?t=tracking&s=12",
    "https://x.com/i/status/123",
    "https://www.x.com/XDevelopers/statuses/123",
    "https://x.com/XDevelopers/status/123/article",
    "https://x.com/XDevelopers/status/123/photo/1",
  ])("extracts the status ID from %s", (url) => {
    expect(parsePostUrl(url)).toEqual({ kind: "post", id: "123" });
  });

  it("preserves all digits of a standalone Article ID", () => {
    expect(parsePostUrl("https://x.com/i/article/1849999999999999999?s=20")).toEqual({
      kind: "article",
      id: "1849999999999999999",
    });
  });

  it.each([
    "https://x.com.example.org/a/status/123",
    "https://x.com@other.example/a/status/123",
    "https://other.example@x.com/a/status/123",
    "https://x.com:1234/a/status/123",
    "ftp://x.com/a/status/123",
    "https://x.com/a/status/1e3",
    "https://x.com/a/status/0",
    "https://x.com/a/status/123/garbage",
    "https://t.co/123",
    "123",
  ])("rejects %s", (url) => {
    expect(() => parsePostUrl(url)).toThrow(/status URL/);
  });
});
