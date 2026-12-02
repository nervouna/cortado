import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

const styles = `
:root { color-scheme: light dark; --paper: #eee7de; --card: #fffaf2; --ink: #302720; --muted: #635a52; --accent: #69371f; --line: #aa998b; }
@media (prefers-color-scheme: dark) { :root { --paper: #211c19; --card: #302720; --ink: #f3e7d9; --muted: #ccc0b5; --accent: #efb995; --line: #80756d; } }
* { box-sizing: border-box; }
body { margin: 0; padding: clamp(16px, 6vw, 80px) 16px; background: var(--paper); color: var(--ink); font: 1rem/1.55 "Source Sans 3", system-ui, sans-serif; }
main { margin: 2vh auto; max-width: 33rem; padding: clamp(16px, 4vw, 32px); border: 1px solid var(--line); border-top: 3px solid var(--accent); border-radius: .65rem; background: var(--card); overflow-wrap: anywhere; }
h1 { font: 500 clamp(2rem, 6vw, 2.8rem)/1.1 "Source Serif 4", Georgia, serif; margin: 0 0 1.4rem; }
p { margin: 0 0 1rem; }
label { display: block; font-weight: 600; margin: 1.5rem 0 .35rem; }
input, button { border: 1px solid var(--line); border-radius: .4rem; color: var(--ink); background: transparent; padding: .65rem .9rem; font: inherit; }
input[type=password] { width: 100%; }
.actions { display: flex; flex-wrap: wrap; gap: .75rem; margin-top: 1rem; }
button { cursor: pointer; } button[value=approve] { background: var(--accent); color: var(--paper); border-color: var(--accent); }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; } .note { color: var(--muted); }
[role=alert] { font-weight: 650; margin-top: .75rem; }`;

function page(
  title: string,
  body: string,
  status: number,
  headers: Headers,
  callback?: URL,
): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${callback?.origin ?? ""}; base-uri 'none'; frame-ancestors 'none'`,
  );
  const heading = escapeHtml(title);
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading} | Cortado</title><style>${styles}</style></head><body><main><h1>${heading}</h1>${body}</main></body></html>`,
    { status, headers },
  );
}

export function messagePage(title: string, message: string, status = 200): Response {
  return page(title, `<p>${escapeHtml(message)}</p>`, status, new Headers());
}

export function consentPage(
  details: ConsentDescription,
  handle: string,
  headers: Headers,
  retry: boolean,
): Response {
  const publisher = details.clientDomain
    ? `Verified domain <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "The app supplied its own display name during registration.";
  const localNotice = details.redirectIsLoopback
    ? "<p>Access will go to a local application. Continue only if you started the connection on that computer.</p>"
    : "";
  const scopes = details.scope.includes("offline_access")
    ? " The app also requests continued access between sessions."
    : "";
  const body = `<p><strong>${escapeHtml(details.clientName)}</strong> wants to read X posts, threads, and replies using your X API credits.${scopes}</p>
<p class="note">${publisher} Authorization returns to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>${localNotice}
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <input type="hidden" name="username" value="owner" autocomplete="username">
  <label for="password">Owner password</label>
  <input type="password" name="password" id="password" required autocomplete="current-password">
  ${retry ? '<p role="alert">Incorrect password. Try again.</p>' : ""}
  <div class="actions"><button name="decision" value="approve">Allow access</button><button name="decision" value="deny" formnovalidate>Deny</button></div>
</form>`;
  return page("Connect to Cortado", body, retry ? 401 : 200, headers, new URL(details.redirectUri));
}
