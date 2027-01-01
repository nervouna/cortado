import { fields, items, str } from "./content.js";

const problemTypes = new Set([
  "about:blank",
  "client-forbidden",
  "connected-app-keys-required",
  "credits-depleted",
  "disallowed-resource",
  "field-hydration-failure",
  "field-unauthorized",
  "internal-error",
  "invalid-request",
  "missing-scopes",
  "not-authorized-for-field",
  "not-authorized-for-resource",
  "rate-limit-exceeded",
  "resource-not-found",
  "resource-unavailable",
  "response-too-large",
  "spend-cap-reached",
  "too-many-requests",
  "unsupported-authentication",
  "usage-capped",
  "user-deactivated",
  "user-suspended",
]);

const reasons = [
  ["ip-allowlist", /client ip not allowed|ip allowlist/i],
  ["suspended", /suspend/i],
  ["locked", /\blocked\b/i],
  ["disabled", /disabled|deactivated|revoked/i],
  ["not-enrolled", /not[- ]enrolled|enrollment|attached to a project/i],
  ["access-level", /access level|subset of|subscription|access tier/i],
  ["permissions", /permission|not permitted|not authorized|not allowed/i],
  ["authentication", /authentication|credentials|invalid token|token expired/i],
  ["credits", /credits?|balance|payment required/i],
  ["spend-cap", /spend(?:ing)?[- _]?(?:cap|limit)|budget/i],
  ["billing", /billing|payment|invoice|payer/i],
  ["usage-cap", /usage[- ]cap|quota/i],
  ["rate-limit", /rate[- ]limit|too many requests/i],
  ["protected", /protected|withheld/i],
  ["policy", /policy|terms of service|developer agreement/i],
  ["blocked", /blocked|access denied/i],
  ["challenge", /just a moment|enable javascript and cookies|cf-chl-/i],
  ["verification", /verif(?:y|ied|ication)|confirm (?:your|the)/i],
  ["restricted", /restricted|disallowed|prohibited|unauthorized/i],
  ["inactive", /inactive|expired|paused|frozen/i],
  ["forbidden", /forbidden/i],
] as const;

export function rejectionDetails(response: Response, body: unknown, nonJson: string) {
  const problem = fields(body);
  const list = Array.isArray(body) ? body : problem.errors;
  const errors = [problem, fields(problem.error), ...items(list).slice(0, 4)];
  const types = new Set<string>();
  const codes = new Set<number>();
  const present = new Set<string>();
  const descriptions = [nonJson.slice(0, 4096), str(body).slice(0, 1024)];
  for (const entry of errors) {
    const type = str(entry.type).replace(/^https:\/\/api\.(?:x|twitter)\.com\/2\/problems\//, "");
    if (problemTypes.has(type)) types.add(type);
    const code = entry.code;
    if (typeof code === "number" || typeof code === "string") {
      if (/^[1-9]\d{0,3}$/.test(String(code))) codes.add(Number(code));
    }
    for (const key of [
      "type",
      "title",
      "detail",
      "message",
      "reason",
      "error",
      "error_description",
      "code",
    ]) {
      if (!(key in entry)) continue;
      present.add(key);
      if (key !== "type" || !problemTypes.has(type))
        descriptions.push(str(entry[key]).slice(0, 1024));
    }
  }
  const text = descriptions.join("\n");
  const signals = reasons.filter(([, pattern]) => pattern.test(text)).map(([label]) => label);
  const html =
    response.headers.get("content-type")?.startsWith("text/html") || /^\s*</.test(nonJson);
  return {
    format: body !== undefined ? "json" : !nonJson ? "empty" : html ? "html" : "other",
    errorFields: [...present].join(",") || "none",
    problemTypes: [...types].join(",") || "none",
    codes: [...codes].join(",") || "none",
    signals: signals.join(",") || "none",
    cloudflareChallenge: response.headers.get("cf-mitigated") === "challenge",
    xTransaction: response.headers.has("x-transaction-id"),
  };
}
