import {
  AuthorizationError,
  type AuthRequest,
  CimdFetchError,
  OAuthAuthorizationServer,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { AUTHORIZE_PATH, MCP_PATH } from "./meta.js";
import { consentPage, messagePage } from "./pages.js";

const failuresKey = "owner-gate:failures";
const maximumFailures = 10;
const lockoutSeconds = 15 * 60;

export function authorizationServer(env: Env): OAuthAuthorizationServer<Env> {
  const resource = env.PUBLIC_ORIGIN + MCP_PATH;
  return new OAuthAuthorizationServer<Env>({
    issuer: env.PUBLIC_ORIGIN,
    resources: [resource],
    defaultResource: resource,
    authorizeEndpoint: AUTHORIZE_PATH,
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: ["offline_access"],
    accessTokenTTL: 3600,
    refreshTokenTTL: 30 * 86400,
    refreshTokenIdleTTL: 30 * 86400,
  });
}

async function passwordMatches(password: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [suppliedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(password)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(suppliedHash, expectedHash);
}

async function showConsent(
  oauth: OAuthHelpers,
  auth: AuthRequest,
  retry = false,
): Promise<Response> {
  const details = await oauth.describeConsent(auth);
  const consent = await oauth.beginConsent(auth);
  return consentPage(details, consent.handle, consent.headers, retry);
}

async function submitConsent(request: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  if (!request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded")) {
    return messagePage("Invalid form", "Open the authorization page from your MCP client.", 415);
  }
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }

  const consent = await oauth.approveConsent(request, handle);
  const failures = Number(await env.OAUTH_KV.get(failuresKey));
  if (failures >= maximumFailures) {
    return messagePage("Sign-in paused", "Try again in 15 minutes.", 429);
  }
  if (!(await passwordMatches(String(form.get("password") ?? ""), env.OAUTH_OWNER_PASSWORD))) {
    await env.OAUTH_KV.put(failuresKey, String(failures + 1), { expirationTtl: lockoutSeconds });
    const retryPage = await showConsent(oauth, consent.request, true);
    for (const cookie of consent.headers.getAll("Set-Cookie")) {
      retryPage.headers.append("Set-Cookie", cookie);
    }
    return retryPage;
  }

  const { redirectTo } = await oauth.completeAuthorization({
    request: consent.request,
    userId: "owner",
    scope: consent.request.scope,
    metadata: {},
    props: {},
  });
  if (failures) await env.OAUTH_KV.delete(failuresKey);
  consent.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: consent.headers });
}

export async function authorize(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  }
  if ((env.OAUTH_OWNER_PASSWORD?.length ?? 0) < 16) {
    return messagePage(
      "Owner sign-in unavailable",
      "The owner must configure a password before connecting a client.",
      503,
    );
  }
  const oauth = authorizationServer(env).getOAuthApi(env);
  try {
    if (request.method === "POST") return await submitConsent(request, env, oauth);
    const auth = await oauth.parseAuthRequest(request);
    return await showConsent(oauth, auth);
  } catch (error) {
    if (error instanceof AuthorizationError) {
      if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
      return messagePage("Authorization failed", error.description, 400);
    }
    if (error instanceof CimdFetchError) {
      return messagePage(
        "Authorization failed",
        "The client's identity document could not be verified.",
        400,
      );
    }
    throw error;
  }
}
