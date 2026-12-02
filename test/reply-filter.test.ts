import { describe, expect, it } from "vitest";
import { isBotReply } from "../src/reply-filter.js";

describe("bot replies", () => {
  it.each(["Grok", "ThreadReaderApp"])("filters replies authored by @%s", (handle) => {
    expect(isBotReply({ handle, text: "Here is the result." })).toBe(true);
  });

  it.each([
    "@grok",
    "Hey, @Grok could you explain the reasoning?",
    "@author, @editor @GROK: please summarize this article.",
    "@author\n@threadreaderapp unroll",
    "@author，@grok：請用中文總結",
    "@grok 请帮我翻译成英文",
    "@grok ¿puedes resumir este hilo?",
    "@grok この記事を要約してください",
    "@grok 한국어로 번역해 줘",
  ])("filters an explicit call: %s", (text) => {
    expect(isBotReply({ handle: "reader", text })).toBe(true);
  });

  it.each([
    ["writer", "@writer One more detail about my earlier post."],
    ["reader", "@writer Have you tried @grok for summaries?"],
    ["reader", "I asked @grok to translate this. Here is what it missed."],
    ["reader", "@writer 我比较过 @grok 的翻译，觉得这一处还是原文更好。"],
    ["reader", "@writer @grok 翻译得很准确，辛苦了。"],
    ["reader", "@writer @grok What the article actually says has been misquoted."],
    ["reader", "@writer @grok 昨日この言葉を翻訳してくれたのは友人です。"],
    ["reader", "@writer @grok Yesterday we discussed why the summary was incomplete."],
    ["reader", "@grok is one of the products we compared."],
    ["reader", "@作者说得很好"],
    ["reader", "@threadreaderapp_support please summarize"],
    ["reader", "@grokker translate this"],
    ["reader", "@anotherbot Could you translate this?"],
    ["grok_news", "An article about automated translation"],
  ])("preserves a human reply by @%s: %s", (handle, text) => {
    expect(isBotReply({ handle, text })).toBe(false);
  });
});
