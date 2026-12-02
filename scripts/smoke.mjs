import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { authorizeOwner } from "./smoke.oauth.mjs";

const jack = "https://x.com/jack/status/20";
const articleId = "2128026328871952420";
const article = `https://x.com/addyosmani/status/${articleId}`;
const articleTitle = "Your Ambition is your Agent's Bottleneck.";
const readModeKey = "io.github.nervouna.cortado/read-mode";
const readStatsKey = "io.github.nervouna.cortado/read-stats";

class SmokeFailure extends Error {}

function check(condition, message) {
  if (!condition) throw new SmokeFailure(message);
}

function verifyArticle(text, posts) {
  check(posts[0]?.url === article, "Missing Article publishing post or its source.");
  const heading = /^### (.+)\n\n/m.exec(text);
  check(heading?.[1] === articleTitle, "Missing expected Article title.");
  const afterHeading = text.slice(heading.index + heading[0].length);
  const [body] = afterHeading.split(
    /^(?:Engagement:|Quoted post(?: unavailable)?:|- [^\n]+: <https?:\/\/|Continue with read_post and offset )/m,
  );
  const prose = body.replace(/https?:\/\/\S+/g, "").trim();
  check(
    /\p{L}/u.test(prose) &&
      prose !== heading[1].trim() &&
      !prose.includes("[Article body unavailable from this source.]"),
    "Missing Article body after its heading.",
  );
  return `Article body present (${body.trim().length} characters on this page).`;
}

function parsePosts(text) {
  const header =
    /^\*\*(?<author>[^\n]+)\*\*\n(?<time>\d{4}-\d\d-\d\dT[\d:.]+Z|Time unavailable) {2}\/ {2}\[(?<kind>Post|Article)\]\((?<url>https:\/\/x\.com\/(?:(?:\w{1,15}|i\/web)\/status|i\/article)\/[1-9]\d{0,18})\) {2}\/ {2}Source: (?<source>X API|FxTwitter)$/gm;
  const matches = Array.from(text.matchAll(header));
  return matches.map((match, index) => ({
    ...match.groups,
    body: text.slice(match.index + match[0].length, matches[index + 1]?.index).trim(),
  }));
}

function replyScore(body) {
  const row =
    /^Engagement: (\d+ (?:likes|replies|reposts|quotes|bookmarks|views)(?:, \d+ (?:likes|replies|reposts|quotes|bookmarks|views))*)$/gm;
  const metrics = Array.from(body.matchAll(row)).at(-1)?.[1];
  check(metrics, "Missing reply engagement metrics.");
  const values = Object.fromEntries(
    metrics.split(", ").map((metric) => {
      const [count, name] = metric.split(" ");
      return [name, Number(count)];
    }),
  );
  const { likes, replies, reposts, quotes } = values;
  check(
    [likes, replies, reposts, quotes].every(Number.isSafeInteger),
    "Incomplete reply engagement metrics.",
  );
  return { likes, total: likes + replies + reposts + quotes };
}

function isBotRequest(body) {
  const text = body
    .split(/\n\n(?:Engagement:|Quoted post(?: unavailable)?:|- [^\n]+: <https?:\/\/)/, 1)[0]
    .trim();
  const mentions = /^(?:@\w+[\s,，:：]*)+/.exec(text);
  if (!mentions || !/@(?:grok|threadreaderapp|bot)\b/i.test(mentions[0])) return false;
  const prompt = text.slice(mentions[0].length);
  if (!prompt) return true;
  if (
    /^(?:(?:please|kindly)\s+)?(?:review this|translate|summari[sz]e|unroll|traduce|résume)\b/iu.test(
      prompt,
    )
  )
    return true;
  return /^(?:翻[译譯]|[总總][结結])(?:$|[\s一下成。！？])|^(?:逐字[繁简簡][体體]中文[给給]我|中文版翻[译譯]一下|整理好翻[译譯]好全文[给給]我)(?:$|[\s，,。.!！?？])/u.test(
    prompt,
  );
}

function verifyReplies(text, posts, { sort, limit }) {
  const intro = text.split(/^\*\*[^\n]+\*\*\n/m, 1)[0];
  check(intro.startsWith(`# Replies to post ${articleId}\n`), "Missing reply discussion heading.");
  const popular = sort === "popular";
  const count =
    /^Showing (\d+) of (\d+) sampled replies, sorted (newest first|by likes \+ replies \+ reposts \+ quotes) within each level\.$/m.exec(
      intro,
    );
  const search =
    /^Direct search requested X sort_order=(recency|relevancy) and returned (\d+) unique candidates across [1-9]\d* pages? \((?:pagination exhausted|more pages available|pagination stopped on a repeated cursor)\)\.(?: X also reported partial results\.)?$/m.exec(
      intro,
    );
  const filter =
    /^Cortado filtered (\d+) bot replies or requests from the retrieved candidates\.( Direct search also excluded posts by @grok, @threadreaderapp, @bot\.)?$/m.exec(
      intro,
    );
  check(
    count && search && filter,
    "Missing reply count, direct search coverage or bot filter evidence.",
  );
  check(
    count[3] === (popular ? "by likes + replies + reposts + quotes" : "newest first") &&
      search[1] === (popular ? "relevancy" : "recency") &&
      Boolean(filter[2]) === popular,
    "Incorrect reply sort or upstream bot exclusions.",
  );
  const stats = [search[0], filter[0]];
  const times =
    /^Direct candidate times range from (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) to (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)\.$/m.exec(
      intro,
    );
  if (times) stats.push(times[0]);
  const publishing = /^The publishing post reports (\d+) replies\.$/m.exec(intro);
  if (publishing) stats.push(publishing[0]);
  const unverified = /^Could not verify (\d+) direct candidates during post lookup\.$/m.exec(intro);
  if (unverified) stats.push(unverified[0]);
  const coverage = stats.join(" ");
  const eligible = Number(count[2]) - Number(unverified?.[1] ?? 0);
  check(
    Number(count[1]) === posts.length &&
      posts.length === Math.min(limit, eligible) &&
      Number(count[2]) + Number(filter[1]) === Number(search[2]),
    `Inconsistent displayed, sampled or filtered reply counts. ${coverage}`,
  );
  check(posts.length > 0, `No eligible replies to the fixed post. ${coverage}`);
  const ranks = [];
  let previous = Infinity;
  let previousDate = Infinity;
  for (const post of posts) {
    const { pathname } = new URL(post.url);
    check(
      !/^\/(?:grok|threadreaderapp|bot)\//i.test(pathname),
      `A known bot account was returned. ${coverage}`,
    );
    check(!isBotRequest(post.body), `An explicit bot request was returned. ${coverage}`);
    const id = pathname.split("/").at(-1);
    const date = Date.parse(post.time);
    check(Number.isFinite(date), "Missing reply creation time.");
    if (times)
      check(
        date >= Date.parse(times[1]) && date <= Date.parse(times[2]),
        "Displayed reply is outside the candidate time range.",
      );
    const score = popular ? replyScore(post.body) : undefined;
    const rank = score ? score.total : date;
    check(
      rank < previous || (rank === previous && date <= previousDate),
      `Displayed replies are out of order. ${coverage}`,
    );
    previous = rank;
    previousDate = date;
    ranks.push(
      score ? `${id} (${score.likes} likes, ${score.total} interactions)` : `${id} (${post.time})`,
    );
  }
  return `${coverage} Displayed ${ranks.length} of ${count[2]} sampled after bot filtering: ${ranks.join(", ")}.`;
}

function verifyThread(text, posts) {
  check(text.startsWith("# Author thread\n"), "Missing author thread heading.");
  const count =
    /^Showing ([1-9]\d*) connected post\(s\), oldest first\. Requested post: (\d+)\.$/m.exec(text);
  check(
    count?.[2] === articleId && Number(count[1]) === posts.length,
    "Incorrect author thread count or requested post.",
  );
  const linked = posts.find(
    (post) =>
      post.kind === "Article" &&
      /\(@addyosmani\)$/i.test(post.author) &&
      post.body === `### ${articleTitle}`,
  );
  check(
    linked && (linked.url === article || linked.url.startsWith("https://x.com/i/article/")),
    "Missing the expected title-only Article with a public link, or the thread included its body or media.",
  );
  return `Connected author posts: ${count[1]}. Title-only Article: ${linked.url}.`;
}

const jackCase = {
  name: "read_post",
  args: { url: jack },
  verify(_text, posts) {
    const post = posts[0];
    check(
      post?.url === jack &&
        /\(@jack\)$/i.test(post.author) &&
        post.body.split("\n\n", 1)[0] === "just setting up my twttr",
      "Missing expected @jack post text or permalink.",
    );
    return "@jack, just setting up my twttr.";
  },
};

const fullCases = [
  jackCase,
  { name: "read_post", args: { url: article }, verify: verifyArticle },
  {
    name: "read_replies",
    args: { url: article, sort: "popular", limit: 3 },
    verify: verifyReplies,
  },
  { name: "read_replies", args: { url: article, sort: "recent", limit: 3 }, verify: verifyReplies },
  { name: "read_thread", args: { url: article }, verify: verifyThread },
];

const deploymentCases = [
  { ...jackCase, mode: "refresh", upstreamRequests: 1, cacheHits: 0 },
  { ...jackCase, mode: "cache-only", upstreamRequests: 0, cacheHits: 1 },
];

function toolFailure(text) {
  const knownErrors = [
    "The X API request timed out.",
    "The connection to the X API failed.",
    "No fresh cached X API result is available for this read.",
    "The X request failed or timed out.",
    "X rejected the Worker's bearer token.",
    "X rate-limited this request. Try again later.",
    "X is temporarily unavailable.",
    "The FxTwitter fallback could not reach its data source. Try again later.",
    "FxTwitter reports that this post is protected or access is restricted.",
    "FxTwitter reports that this post is protected.",
    "The FxTwitter fallback is rate limited. Try again later.",
    "FxTwitter could not return a readable public post.",
  ];
  if (knownErrors.includes(text)) return text;
  const refused = /^FxTwitter rejected the request \(status (401|403)\)\.$/.exec(text);
  if (refused) return `FxTwitter rejected the request (HTTP ${refused[1]}).`;
  if (/daily budget|paused new paid reads/.test(text)) return "Worker daily budget exhausted.";
  if (/credits or usage allowance/.test(text)) return "X credits or usage allowance exhausted.";
  if (/X denied|lacks permission/.test(text)) return "X API denied access.";
  if (/X_BEARER_TOKEN is missing/.test(text)) return "Worker X credentials missing.";
  return "Cortado returned a tool error.";
}

function caseLabel({ name, args, mode }) {
  const label = `${name} ${args.url}`;
  if (mode) return `${label} (${mode})`;
  return args.sort ? `${label} (sort=${args.sort})` : label;
}

async function runCase(client, test, refreshed) {
  const { name, args, verify, mode } = test;
  const label = caseLabel(test);
  let source = "not reported";
  let counters = mode ? " Read counters not reported." : "";
  try {
    const request = { name, arguments: args };
    if (mode) request._meta = { [readModeKey]: mode };
    const result = await client.callTool(request, { timeout: 120_000 });
    const stats = result._meta?.[readStatsKey];
    if (
      mode &&
      Number.isSafeInteger(stats?.upstreamRequests) &&
      Number.isSafeInteger(stats?.cacheHits)
    ) {
      counters = ` upstreamRequests=${stats.upstreamRequests}, cacheHits=${stats.cacheHits}.`;
    }
    const markdown = result.content?.find((item) => item.type === "text")?.text;
    check(typeof markdown === "string" && markdown.length > 0, "Missing text result.");
    check(!result.isError, toolFailure(markdown));
    const posts = parsePosts(markdown);
    source = posts[0]?.source ?? "not reported";
    if (mode) {
      check(source === "X API", "Expected an official X API result.");
      check(
        stats?.upstreamRequests === test.upstreamRequests && stats?.cacheHits === test.cacheHits,
        `Expected upstreamRequests=${test.upstreamRequests}, cacheHits=${test.cacheHits}.`,
      );
      if (mode === "cache-only")
        check(markdown === refreshed, "Cached Markdown differs from the refreshed post.");
    } else if (name !== "read_post")
      check(
        posts.every((post) => post.source === "X API"),
        "Unexpected collection source.",
      );
    const detail = verify(markdown, posts, args);
    return { line: `PASS ${label} — Source: ${source}.${counters} ${detail}`, markdown };
  } catch (error) {
    const reason = error instanceof SmokeFailure ? error.message : "MCP request failed.";
    return { line: `FAIL ${label} — Source: ${source}.${counters} ${reason}` };
  }
}

function getEndpoint() {
  const url = URL.parse(
    process.env.CORTADO_MCP_URL ?? "https://cortado.damao-labs.workers.dev/mcp",
  );
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url?.hostname);
  check(
    url &&
      (url.protocol === "https:" || (url.protocol === "http:" && loopback)) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
    "Use a clean HTTPS MCP URL (HTTP is allowed on loopback).",
  );
  return url;
}

async function run() {
  const client = new Client({ name: "cortado-smoke", version: "1.0.0" });
  const cases = process.argv.includes("--full") ? fullCases : deploymentCases;
  const lines = [];
  try {
    const endpoint = getEndpoint();
    let token = process.env.CORTADO_MCP_ACCESS_TOKEN;
    if (!token) {
      check(
        process.stdin.isTTY && !process.env.CI,
        "Supply CORTADO_MCP_ACCESS_TOKEN in noninteractive runs.",
      );
      token = await authorizeOwner(endpoint);
    }
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { redirect: "error", headers: { Authorization: `Bearer ${token}` } },
    });
    await client.connect(transport, { timeout: 30_000 });
    let refreshed;
    for (const test of cases) {
      if (test.mode === "cache-only" && !refreshed) {
        lines.push(`SKIP ${caseLabel(test)} — The refresh did not pass.`);
        continue;
      }
      const { line, markdown } = await runCase(client, test, refreshed);
      lines.push(line);
      if (test.mode === "refresh") refreshed = markdown;
    }
  } catch (error) {
    const reason =
      error instanceof SmokeFailure
        ? error.message
        : "MCP connection or OAuth authorization failed.";
    for (const test of cases) lines.push(`SKIP ${caseLabel(test)} — ${reason}`);
  } finally {
    await client.close();
  }
  const passed = lines.filter((line) => line.startsWith("PASS ")).length;
  lines.push(`${passed}/${cases.length} cases passed.`);
  if (passed !== cases.length) process.exitCode = 1;
  const report = lines.join("\n");
  console.log(report);
  if (process.argv.includes("--report-pr")) {
    const { reportSmoke } = await import("./report-smoke.mjs");
    await reportSmoke(report);
  }
}

await run().catch(() => {
  console.error("Smoke run or report delivery failed.");
  process.exitCode = 1;
});
