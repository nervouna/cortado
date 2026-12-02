import {
  createMcpHandler,
  OAuthError,
  OAuthErrorCode,
  requireBearerAuth,
} from "@modelcontextprotocol/server";
import { AUTHORIZE_PATH, MCP_PATH, RESOURCE_METADATA_PATH, SERVER_NAME } from "./meta.js";
import { authorizationServer, authorize } from "./oauth.js";
import { messagePage } from "./pages.js";
import { createServer } from "./server.js";

export { PaidBudget } from "./budget.js";

export default {
  async fetch(request: Request, env, ctx): Promise<Response> {
    const { pathname, origin } = new URL(request.url);
    if (pathname === "/") {
      return messagePage(
        "Cortado",
        "Connect a remote MCP client at /mcp to read X posts, threads, and replies.",
      );
    }
    if (origin !== env.PUBLIC_ORIGIN) {
      return messagePage("Unknown host", "Connect through the configured Cortado origin.", 404);
    }
    const resource = env.PUBLIC_ORIGIN + MCP_PATH;
    if (pathname === RESOURCE_METADATA_PATH || pathname === RESOURCE_METADATA_PATH + MCP_PATH) {
      return Response.json(
        {
          resource,
          resource_name: SERVER_NAME,
          authorization_servers: [env.PUBLIC_ORIGIN],
          bearer_methods_supported: ["header"],
        },
        { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "max-age=300" } },
      );
    }
    if (pathname === AUTHORIZE_PATH) return authorize(request, env);
    const oauth = authorizationServer(env);
    if (pathname !== MCP_PATH) return oauth.fetch(request, env, ctx);
    const authenticate = requireBearerAuth({
      resourceMetadataUrl: env.PUBLIC_ORIGIN + RESOURCE_METADATA_PATH + MCP_PATH,
      verifier: {
        async verifyAccessToken(token) {
          const grant = await oauth.validateToken(resource, token, env);
          if (!grant) throw new OAuthError(OAuthErrorCode.InvalidToken, "Invalid access token");
          return {
            token,
            clientId: grant.clientId,
            scopes: grant.scope,
            expiresAt: grant.expiresAt,
          };
        },
      },
    });
    const auth = await authenticate(request);
    if (auth instanceof Response) return auth;
    const handler = createMcpHandler(() => createServer(env));
    return handler.fetch(request, { authInfo: auth });
  },
} satisfies ExportedHandler<Env>;
