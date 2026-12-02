import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { auth } from "@modelcontextprotocol/client";

export async function authorizeOwner(endpoint) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const local = new URL(`http://127.0.0.1:${server.address().port}`);
  const redirectUrl = new URL("/callback", local).href;
  const state = randomUUID();
  let client;
  let verifier;
  let discovery;
  let tokens;
  let authorizeUrl;
  const provider = {
    redirectUrl,
    clientMetadata: {
      client_name: "Cortado smoke test",
      redirect_uris: [redirectUrl],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    state: () => state,
    clientInformation: () => client,
    saveClientInformation(value) {
      client = value;
    },
    codeVerifier: () => verifier,
    saveCodeVerifier(value) {
      verifier = value;
    },
    discoveryState: () => discovery,
    saveDiscoveryState(value) {
      discovery = value;
    },
    tokens: () => tokens,
    saveTokens(value) {
      tokens = value;
    },
    redirectToAuthorization(url) {
      if (url.origin !== endpoint.origin) throw new Error("Unexpected authorization origin");
      authorizeUrl = url;
    },
  };
  const options = {
    serverUrl: endpoint,
    fetchFn: (url, init) => {
      if (new URL(url).origin !== endpoint.origin) throw new Error("Unexpected OAuth origin");
      return fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(30_000) });
    },
  };
  let timeout;
  try {
    await auth(provider, options);
    if (!authorizeUrl) throw new Error("Missing authorization endpoint");
    const callback = new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Authorization timed out")), 300_000);
      server.on("request", (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        const url = URL.parse(req.url, local);
        if (
          req.method !== "GET" ||
          req.headers.host !== local.host ||
          url?.origin !== local.origin
        ) {
          res.writeHead(400).end();
          return;
        }
        if (url.pathname === "/") {
          res.writeHead(302, { Location: authorizeUrl.href }).end();
          return;
        }
        if (url.pathname !== "/callback" || url.searchParams.get("state") !== state) {
          res.writeHead(400).end("Invalid callback.");
          return;
        }
        const code = url.searchParams.get("code");
        if (!code || url.searchParams.has("error")) {
          res.writeHead(400).end("Authorization was not completed.");
          reject(new Error("Authorization was not completed"));
          return;
        }
        res.end("You can close this tab and return to the terminal.");
        resolve({ authorizationCode: code, iss: url.searchParams.get("iss") ?? undefined });
      });
    });
    console.error(`Open ${local.href} in a browser on this machine to authorize Cortado.`);
    await auth(provider, { ...options, ...(await callback) });
    return tokens.access_token;
  } finally {
    clearTimeout(timeout);
    server.close();
    server.closeAllConnections();
  }
}
