import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { authorizeOwner } from "./smoke.oauth.mjs";

const jack = "https://x.com/jack/status/20";
const articleId = "2128026328871952420";
const article = `https://x.com/addyosmani/status/${articleId}`;

class SmokeFailure extends Error {}

function check(condition, message) {
  if (!condition) throw new SmokeFailure(message);
}

function verifyArticle(text, posts) {
  check(posts[0]?.url === article, "Missing Article publishing post or its source.");
  const heading = /^### (.+)\n\n/m.exec(text);
  check(
    heading?.[1] === "Your Ambition is your Agent's Bottleneck.",
    "Missing expected Article title.",
  );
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

function verifyReplies(text, posts) {
  check(text.startsWith(`# Replies to post ${articleId}\n`), "Missing reply discussion heading.");
  const count =
    /^Showing (\d+) of \d+ sampled replies, sorted newest first within each level\.$/m.exec(text);
  check(
    count && Number(count[1]) === posts.length && posts.length <= 3,
    "Incorrect reply count or sort.",
  );
  if (!posts.length) {
    check(
      text.includes("X returned no visible direct replies."),
      "Missing empty discussion result.",
    );
  }
  return `Visible replies: ${count[1]}.`;
}

function verifyThread(text, posts) {
  check(text.startsWith("# Author thread\n"), "Missing author thread heading.");
  const count =
    /^Showing ([1-9]\d*) connected post\(s\), oldest first\. Requested post: (\d+)\.$/m.exec(text);
  check(
    count?.[2] === articleId &&
      Number(count[1]) === posts.length &&
      posts.some((post) => post.url === article),
    "Missing requested post in author thread.",
  );
  return `Connected author posts: ${count[1]}.`;
}

const cases = [
  {
    name: "read_post",
    args: { url: jack },
    verify(text, posts) {
      check(
        posts[0]?.url === jack &&
          text.includes("@jack") &&
          text.includes("just setting up my twttr"),
        "Missing expected @jack post text or permalink.",
      );
      return "@jack, just setting up my twttr.";
    },
  },
  { name: "read_post", args: { url: article }, verify: verifyArticle },
  { name: "read_replies", args: { url: article, sort: "recent", limit: 3 }, verify: verifyReplies },
  { name: "read_thread", args: { url: article }, verify: verifyThread },
];

function toolFailure(text) {
  const knownErrors = [
    "The X API request timed out.",
    "The connection to the X API failed.",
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

async function runCase(client, { name, args, verify }) {
  const label = `${name} ${args.url}`;
  let source = "not reported";
  try {
    const result = await client.callTool({ name, arguments: args }, { timeout: 120_000 });
    const markdown = result.content?.find((item) => item.type === "text")?.text;
    check(typeof markdown === "string" && markdown.length > 0, "Missing text result.");
    check(!result.isError, toolFailure(markdown));
    const header =
      /^(?!>)[^\n]*?\[Post\]\((?<url>https:\/\/x\.com\/[\w/]+\/status\/\d+)\) {2}\/ {2}Source: (?<source>X API|FxTwitter)$/gm;
    const posts = Array.from(markdown.matchAll(header), (match) => match.groups);
    source = posts[0]?.source ?? "not reported";
    if (name !== "read_post")
      check(
        posts.every((post) => post.source === "X API"),
        "Unexpected collection source.",
      );
    const detail = verify(markdown, posts);
    return `PASS ${label} — Source: ${source}. ${detail}`;
  } catch (error) {
    const reason = error instanceof SmokeFailure ? error.message : "MCP request failed.";
    return `FAIL ${label} — Source: ${source}. ${reason}`;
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
    for (const test of cases) lines.push(await runCase(client, test));
  } catch (error) {
    const reason =
      error instanceof SmokeFailure
        ? error.message
        : "MCP connection or OAuth authorization failed.";
    for (const { name, args } of cases) lines.push(`SKIP ${name} ${args.url} — ${reason}`);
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
