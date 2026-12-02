import type { Post } from "./content.js";

export const replyBotHandles: readonly string[] = ["grok", "threadreaderapp", "bot"];
const chineseRequestPrefix =
  /^(?:(?:[请請][问問]?|麻[烦煩]|[帮幫]我|能不能|能否|可以|用中文|用英文|中文版|整理好)\s*)+/u;
const requests = [
  /^(?:(?:please|kindly)\s+)?(?:translate|summari[sz]e|explain|review (?:it|this|that|the|these|those)|fact[- ]?check|verify|unroll|tl;?dr|is this|is it|can you|could you|would you)\b/i,
  /^(?:what|why|who|how)\b.*[?？]\s*$/iu,
  /^(?:[¿¡]\s*)?(?:(?:por favor|s'il te plaît)\s*[,，]?\s*)?(?:traduce|traduz|traduza|traduis|résume|resume|resuma|explica|explique|puedes|peux-tu)\b/iu,
  /^(?:翻[译譯]|[总總][结結]|[归歸][纳納]|摘要|概括|解[释釋说說]|核[实實]|查[证證])(?:$|[\s!！?？。一好下成本为為这這此全原])/u,
  /^(?:逐字|逐句|全文)(?:用|以)?(?:[繁简簡][体體])?中文版?[发發]?[给給]我[\s。.!！?？]*$/u,
  /^[这這]?是真的[吗嗎]/u,
  /(?:翻訳|要約|説明)(?:して(?:ください|くれる|くれますか)?|お願い(?:します)?)[\s。.!！?？]*$/u,
  /(?:번역|요약|설명)해\s*(?:줘|주세요)?[\s.!?？]*$/u,
];

export function isBotReply(post: Pick<Post, "handle" | "text">): boolean {
  if (replyBotHandles.includes(post.handle.toLowerCase())) return true;
  const text = post.text.trim().replace(/^(?:hey|hi|hello)[,\s]+(?=@)/i, "");
  const prefix = /^(?:@\w+[\s,，:：、]*)+/.exec(text);
  if (!prefix) return false;
  const handles = prefix[0].toLowerCase().match(/\w+/g) ?? [];
  if (!handles.some((handle) => replyBotHandles.includes(handle))) return false;
  const body = text.slice(prefix[0].length);
  const prompt = body.replace(chineseRequestPrefix, "");
  return !body || requests.some((request) => request.test(prompt));
}
