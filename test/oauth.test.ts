import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { SERVER_NAME } from "../src/meta.js";

const origin = env.PUBLIC_ORIGIN;
const resource = `${origin}/mcp`;
const callback = "https://client.example/oauth/callback";
const verifier = "test-code-verifier-with-sufficient-entropy-000000";

function call(url: string, init?: RequestInit, workerEnv: Env = env) {
  return worker.fetch(new Request(url, init), workerEnv, createExecutionContext());
}

async function readForm(response: Response) {
  const html = await response.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
  const cookies = response.headers.getAll("Set-Cookie");
  const newCookie = cookies.find((cookie) => !cookie.includes("Max-Age=0"));
  if (!handle || !newCookie) throw new Error("Missing browser-bound consent form");
  return { html, handle, cookie: newCookie.split(";")[0] ?? "", response };
}

async function begin(redirectUri = callback) {
  const registration = await call(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Local MCP client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    }),
  });
  expect(registration.status).toBe(201);
  const { client_id: clientId } = await registration.json<{ client_id: string }>();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state: "test-state",
    scope: "offline_access",
    code_challenge_method: "S256",
    code_challenge: challenge,
    resource,
  });
  const url = `${origin}/authorize?${params}`;
  const response = await call(url);
  expect(response.status).toBe(200);
  return { url, clientId, ...(await readForm(response)) };
}

function submit(
  page: { url: string; cookie: string; handle: string },
  password: string,
  decision = "approve",
) {
  return call(page.url, {
    method: "POST",
    headers: { Cookie: page.cookie },
    body: new URLSearchParams({ handle: page.handle, decision, password }),
  });
}

function exchange(parameters: Record<string, string>) {
  return call(`${origin}/oauth/token`, { method: "POST", body: new URLSearchParams(parameters) });
}

beforeEach(async () => {
  await env.OAUTH_KV.delete("owner-gate:failures");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Owner authorization", () => {
  it("fails closed before an owner password exists", async () => {
    const res = await call(`${origin}/authorize`, undefined, { ...env, OAUTH_OWNER_PASSWORD: "" });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("Owner sign-in unavailable");
  });

  it("requires a fresh browser-bound consent after a failed password", async () => {
    const page = await begin("http://127.0.0.1:6274/callback");
    expect(page.html).toContain("local application");
    expect(page.response.headers.get("Content-Security-Policy")).toContain("http://127.0.0.1:6274");
    expect((await submit({ ...page, cookie: "" }, env.OAUTH_OWNER_PASSWORD)).status).toBe(400);
    const wrong = await submit(page, "wrong-password");
    expect(wrong.status).toBe(401);
    const retry = await readForm(wrong);
    expect(retry.html).toContain("Incorrect password");
    expect((await submit(page, env.OAUTH_OWNER_PASSWORD)).status).toBe(400);
    const allowed = await submit({ ...retry, url: page.url }, env.OAUTH_OWNER_PASSWORD);
    expect(allowed.status).toBe(302);
    expect(allowed.headers.get("Location")).toContain("http://127.0.0.1:6274/callback?");
  });

  it("enforces the owner password lockout and preserves the denial redirect", async () => {
    const page = await begin();
    await env.OAUTH_KV.put("owner-gate:failures", "10", { expirationTtl: 900 });
    expect((await submit(page, env.OAUTH_OWNER_PASSWORD)).status).toBe(429);
    const denied = await submit(await begin(), "", "deny");
    const location = new URL(denied.headers.get("Location") ?? "");
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("test-state");
  });

  it("exchanges and refreshes an owner grant and reads a fixture over Streamable HTTP", async () => {
    const page = await begin();
    expect(page.html).toContain("<strong>client.example</strong>");
    const allowed = await submit(page, env.OAUTH_OWNER_PASSWORD);
    expect(allowed.status).toBe(302);
    const location = new URL(allowed.headers.get("Location") ?? "");
    expect(location.origin + location.pathname).toBe(callback);
    expect(location.searchParams.get("iss")).toBe(origin);
    expect(location.searchParams.get("state")).toBe("test-state");
    const tokenParams = {
      grant_type: "authorization_code",
      client_id: page.clientId,
      redirect_uri: callback,
      code_verifier: verifier,
      code: location.searchParams.get("code") ?? "",
      resource,
    };
    const tokens = await exchange(tokenParams);
    expect(tokens.status).toBe(200);
    const { refresh_token } = await tokens.json<{ refresh_token: string }>();
    expect(refresh_token).toBeTruthy();
    const refresh = await exchange({
      grant_type: "refresh_token",
      refresh_token,
      client_id: page.clientId,
      resource,
    });
    expect(refresh.status).toBe(200);
    const { access_token } = await refresh.json<{ access_token: string }>();
    const fallbackOnly = { ...env, X_BEARER_TOKEN: "" };
    const fetchUpstream = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      expect(url.hostname).toBe("api.fxtwitter.com");
      expect(url.pathname).toBe("/2/status/20");
      return Response.json({
        code: 200,
        status: {
          type: "status",
          id: "20",
          provider: "twitter",
          text: "Fixture post from Cortado",
          author: { id: "12", screen_name: "jack", name: "Jack", protected: false },
          created_at: "Tue Mar 21 20:50:14 +0000 2006",
          likes: 1,
          reposts: 2,
          replies: 0,
          quotes: 0,
          media: {},
        },
        thread: [],
        author: null,
      });
    });
    const client = new Client({ name: "cortado-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { Authorization: `Bearer ${access_token}` } },
      fetch: (input, init) =>
        call(String(input instanceof Request ? input.url : input), init, fallbackOnly),
    });
    try {
      await client.connect(transport);
      expect(client.getServerVersion()?.name).toBe(SERVER_NAME);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "read_post",
        "read_replies",
        "read_thread",
      ]);
      const links = [
        "https://x.com/jack/status/20",
        "https://twitter.com/jack/status/20",
        "https://mobile.twitter.com/jack/status/20?s=20",
        "https://mobile.x.com/jack/status/20?ref=test",
        "https://x.com/i/web/status/20?s=20",
      ];
      for (const url of links) {
        const result = await client.callTool({ name: "read_post", arguments: { url } });
        expect(result.isError).toBeFalsy();
        expect(result.content).toEqual([
          {
            type: "text",
            text: expect.stringMatching(/Source: FxTwitter[\s\S]*Fixture post from Cortado/),
          },
        ]);
      }
      expect(fetchUpstream).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  });
});
