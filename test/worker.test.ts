/// <reference types="vite/client" />
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import readme from "../README.md?raw";
import worker from "../src/index.js";
import { MCP_PATH, RESOURCE_METADATA_PATH, SERVER_NAME } from "../src/meta.js";
import config from "../wrangler.jsonc?raw";

function call(path: string, init?: RequestInit, origin: string = env.PUBLIC_ORIGIN) {
  return worker.fetch(new Request(origin + path, init), env, createExecutionContext());
}

describe("Worker entry point", () => {
  it("uses the same name in the README, Worker and MCP service", () => {
    expect(readme.split(/\r?\n/)[0]).toBe(`# ${SERVER_NAME}`);
    expect(config).toMatch(new RegExp(`"name"\\s*:\\s*"${SERVER_NAME}"`));
  });

  it("serves a styled landing page and a conventional 404", async () => {
    const res = await call("/");
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(await res.text()).toContain("<style>");
    expect((await call("/does-not-exist")).status).toBe(404);
  });

  it.each(["", "made-up-token", env.OAUTH_OWNER_PASSWORD])(
    "requires an issued OAuth token",
    async (token) => {
      const res = await call(MCP_PATH, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toContain(
        `resource_metadata="${env.PUBLIC_ORIGIN}${RESOURCE_METADATA_PATH}${MCP_PATH}"`,
      );
    },
  );

  it("uses a single configured issuer and audience", async () => {
    const otherOrigin = "https://alias.test";
    expect((await call(MCP_PATH, { method: "POST" }, otherOrigin)).status).toBe(404);
    for (const path of [RESOURCE_METADATA_PATH, RESOURCE_METADATA_PATH + MCP_PATH]) {
      const res = await call(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        resource: env.PUBLIC_ORIGIN + MCP_PATH,
        authorization_servers: [env.PUBLIC_ORIGIN],
      });
    }
    const metadata = await call("/.well-known/oauth-authorization-server");
    expect(await metadata.json()).toMatchObject({
      issuer: env.PUBLIC_ORIGIN,
      authorization_endpoint: `${env.PUBLIC_ORIGIN}/authorize`,
      token_endpoint: `${env.PUBLIC_ORIGIN}/oauth/token`,
      registration_endpoint: `${env.PUBLIC_ORIGIN}/oauth/register`,
      client_id_metadata_document_supported: true,
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["offline_access"],
    });
  });
});
