import { describe, expect, it } from "vitest";
import { isBotReply } from "../src/reply-filter.js";

describe("bot replies", () => {
  it.each(["Grok", "ThreadReaderApp", "Bot"])("filters replies authored by @%s", (handle) => {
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
    "@writer @bot please review the examples in section two",
    "@writer @bot translate the final paragraph for me",
    "@writer @bot 逐句繁體中文版發給我！",
    "@writer @bot 幫我翻譯一下末段，附上原文。",
    "@writer @bot 中文版翻譯這段就好。",
    "@writer @bot 整理好翻譯好給我看。",
  ])("filters an explicit call: %s", (text) => {
    expect(isBotReply({ handle: "reader", text })).toBe(true);
  });

  it.each([
    ["writer", "@writer One more detail about my earlier post."],
    ["reader", "@writer Have you tried @grok for summaries?"],
    ["reader", "@writer I compared @bot with a human translator."],
    ["reader", "@writer @bot 中文版翻译得很自然。"],
    ["reader", "@writer @bot Review articles cite the original sources."],
    ["reader", "@writer @botany translate this sentence"],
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
