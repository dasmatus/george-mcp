/**
 * Hosted server: MCP over HTTP behind an OAuth login for exactly one person.
 * Claude registers, sends the owner to /authorize to type the password, and gets tokens that only work here.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createMcpHandler, OAuthError, OAuthErrorCode, requireBearerAuth } from "@modelcontextprotocol/server";
import { PUBLIC_URL, startAuth } from "./bank.ts";
import { esc, page, PAGE_HEADERS, redeem } from "./consent.ts";
import { openDatabase } from "./database.ts";
import { store, useStore } from "./store.ts";
import { createServer } from "./tools.ts";

const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}.`);
  return value;
};
if (!PUBLIC_URL) throw new Error("Set GEORGE_PUBLIC_URL to the https address of this server.");
const SETUP_CODE = need("GEORGE_SETUP_CODE");
const db = await openDatabase(need("DATABASE_URL"), need("GEORGE_ENCRYPTION_KEY"));
useStore(db.data);

const RESOURCE = `${PUBLIC_URL}/mcp`;
const CLIENT_ID = "claude";
// Codes are only ever sent to Claude, so a forged authorize link has nowhere to deliver one
const REDIRECTS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];
const ACCESS_SECONDS = 86_400;
const REFRESH_SECONDS = 90 * 86_400;
const MIN_PASSWORD = 12;

const json = (body: object, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const html = (body: string, status = 200, headers = {}) => new Response(body, { status, headers: { ...PAGE_HEADERS, ...headers } });
const oauthError = (error: string, description: string) => json({ error, error_description: description }, 400);
const sha256 = (s: string) => createHash("sha256").update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));

// One owner, so one shared limit. It also bounds the memory that password hashing can use.
let failures: number[] = [];
let turn: Promise<unknown> = Promise.resolve();
const locked = () => (failures = failures.filter(t => t > Date.now() - 15 * 60_000)).length >= 10;
function attempt(check: () => Promise<string | undefined>): Promise<string | undefined> {
  const result = turn.then(async () => {
    if (locked()) return "Too many failed attempts. Wait 15 minutes.";
    const problem = await check();
    if (problem) failures.push(Date.now());
    return problem;
  });
  turn = result.catch(() => {});
  return result;
}

interface Grant { redirect: string; challenge: string }

/** Checks everything about an authorize request before a password is asked for. */
function readRequest(q: URLSearchParams): Grant | string {
  const redirect = q.get("redirect_uri") ?? "";
  if (q.get("client_id") !== CLIENT_ID || !REDIRECTS.includes(redirect)) return "This link did not come from Claude.";
  if (q.get("response_type") !== "code") return "Unsupported response type.";
  const challenge = q.get("code_challenge") ?? "";
  if (q.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(challenge)) return "The request has no valid PKCE challenge.";
  const resource = q.get("resource");
  if (resource && resource.replace(/\/$/, "") !== RESOURCE) return "The request is for a different server.";
  return { redirect, challenge };
}

async function authorize(request: Request, url: URL): Promise<Response> {
  const form = request.method === "POST" ? new URLSearchParams(await request.text()) : undefined;
  const q = form ?? url.searchParams;
  const grant = readRequest(q);
  if (typeof grant === "string") return html(page(`<p>${esc(grant)}</p>`, "Cannot sign in"), 400);

  const first = !(await db.hasPassword());
  let problem: string | undefined;
  if (form) {
    const password = form.get("password") ?? "";
    problem = await attempt(async () => {
      if (!first) return (await db.checkPassword(password)) ? undefined : "Wrong password.";
      if (!same(form.get("setup_code") ?? "", SETUP_CODE)) return "Wrong setup code.";
      if (password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
      return (await db.setPassword(password)) ? undefined : "A password was set in the meantime. Reload this page.";
    });
    if (!problem) {
      const target = new URL(grant.redirect);
      target.searchParams.set("code", await db.issue("code", 300, grant));
      if (q.has("state")) target.searchParams.set("state", q.get("state")!);
      target.searchParams.set("iss", PUBLIC_URL);
      return new Response(null, { status: 302, headers: { Location: target.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    }
  }
  const hidden = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "resource", "state"]
    .filter(name => q.has(name)).map(name => `<input type="hidden" name="${name}" value="${esc(q.get(name)!)}">`).join("");
  return html(page(`<p>This lets <strong>${esc(new URL(grant.redirect).hostname)}</strong> read your bank balances and transactions. It cannot move money.</p>
${problem ? `<p role="alert"><strong>${esc(problem)}</strong></p>` : ""}<form method="post" action="/authorize">${hidden}
${first ? `<label>Setup code, from GEORGE_SETUP_CODE in Render<input type="password" name="setup_code" required autocomplete="off"></label>` : ""}
<label>${first ? `Choose a password, at least ${MIN_PASSWORD} characters` : "Password"}<input type="password" name="password" required autocomplete="${first ? "new-password" : "current-password"}"></label>
<button>${first ? "Set password and allow" : "Allow"}</button></form>`, "Sign in to george-mcp"), problem ? 401 : 200, {
    // Browsers apply form-action to the redirect that follows the form too
    "Content-Security-Policy": PAGE_HEADERS["Content-Security-Policy"].replace("form-action 'self'", "form-action 'self' https://claude.ai https://claude.com")
  });
}

async function exchange(request: Request): Promise<Response> {
  const form = new URLSearchParams(await request.text());
  if (form.get("client_id") !== CLIENT_ID) return json({ error: "invalid_client" }, 401);
  const type = form.get("grant_type");
  if (type === "authorization_code") {
    const grant = await db.spend<Grant>("code", form.get("code") ?? "");
    const proven = grant && grant.redirect === form.get("redirect_uri")
      && same(sha256(form.get("code_verifier") ?? "").toString("base64url"), grant.challenge);
    if (!proven) return oauthError("invalid_grant", "The code is wrong, used or expired.");
  } else if (type === "refresh_token") {
    if (!(await db.spend("refresh", form.get("refresh_token") ?? ""))) return oauthError("invalid_grant", "The refresh token is wrong, used or expired.");
  } else {
    return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
  }
  return json({
    access_token: await db.issue("access", ACCESS_SECONDS), token_type: "Bearer", expires_in: ACCESS_SECONDS,
    refresh_token: await db.issue("refresh", REFRESH_SECONDS), scope: "read"
  });
}

async function register(request: Request): Promise<Response> {
  const body = await request.json().catch(() => null) as { redirect_uris?: unknown } | null;
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || !uris.every(u => REDIRECTS.includes(u))) {
    return oauthError("invalid_redirect_uri", "Only Claude can connect to this server.");
  }
  // Every registration gets the same public client, so there is nothing to store and nothing to flood
  return json({ client_id: CLIENT_ID, redirect_uris: uris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }, 201);
}

/** The state is stored encrypted rather than in memory, because the server may sleep while the user is at the bank. */
async function connect(): Promise<{ url: string }> {
  const state = randomBytes(32).toString("base64url");
  const url = await startAuth(state);
  await store.write("consent", { state, expires: Date.now() + 20 * 60_000 });
  return { url };
}
async function callback(url: URL): Promise<Response> {
  const pending = await store.read<{ state?: string; expires: number }>("consent");
  if (!pending?.state || pending.expires < Date.now() || !same(url.searchParams.get("state") ?? "", pending.state)) {
    return html(page("<p>This link is old or was already used. Ask Claude to connect George again.</p>"), 400);
  }
  await store.write("consent", {});
  try {
    return html(page(await redeem(url.searchParams)));
  } catch (error) {
    return html(page(`<p role="alert"><strong>${esc(error instanceof Error ? error.message : "Something went wrong.")}</strong></p><p>Ask Claude to connect George again.</p>`), 400);
  }
}

const gate = requireBearerAuth({
  verifier: {
    async verifyAccessToken(token) {
      const expires = await db.find("access", token);
      if (!expires) throw new OAuthError(OAuthErrorCode.InvalidToken, "Unknown or expired token");
      return { token, clientId: CLIENT_ID, scopes: ["read"], expiresAt: Math.floor(expires.getTime() / 1000), resource: new URL(RESOURCE) };
    }
  },
  requiredScopes: ["read"], expectedResource: new URL(RESOURCE),
  resourceMetadataUrl: `${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp`
});
const mcp = createMcpHandler(() => createServer(connect));

async function route(request: Request): Promise<Response> {
  const url = new URL(request.url);
  switch (`${request.method} ${url.pathname}`) {
    case "GET /healthz": return new Response("ok");
    case "GET /": return html(page("<p>A private, read-only MCP server. Add this address with <code>/mcp</code> at the end as a connector in Claude.</p>", "george-mcp"));
    case "GET /.well-known/oauth-protected-resource":
    case "GET /.well-known/oauth-protected-resource/mcp":
      return json({ resource: RESOURCE, authorization_servers: [PUBLIC_URL], scopes_supported: ["read"], bearer_methods_supported: ["header"] });
    case "GET /.well-known/oauth-authorization-server":
      return json({
        issuer: PUBLIC_URL, authorization_endpoint: `${PUBLIC_URL}/authorize`, token_endpoint: `${PUBLIC_URL}/token`,
        registration_endpoint: `${PUBLIC_URL}/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["read"],
        authorization_response_iss_parameter_supported: true
      });
    case "POST /register": return register(request);
    case "GET /authorize":
    case "POST /authorize": return authorize(request, url);
    case "POST /token": return exchange(request);
    case "GET /connect/callback": return callback(url);
  }
  if (url.pathname === "/mcp") {
    const auth = await gate(request);
    return auth instanceof Response ? auth : mcp.fetch(request, { authInfo: auth });
  }
  return new Response("Not found", { status: 404 });
}

const server = createHttpServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      if ((size += chunk.length) > 262_144) return void res.writeHead(413, { Connection: "close" }).end();
      chunks.push(chunk);
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (value) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    // Built on the configured address, never on the Host header
    const response = await route(new Request(new URL(req.url?.startsWith("/") ? PUBLIC_URL + req.url : PUBLIC_URL), {
      method: req.method, headers, signal: gone.signal, ...(size && { body: Buffer.concat(chunks) })
    }));
    res.writeHead(response.status, { ...Object.fromEntries(response.headers), "Strict-Transport-Security": "max-age=31536000" });
    if (response.body) for await (const part of response.body) res.write(part);
    res.end();
  } catch (error) {
    // The message only: request URLs and bodies can hold codes and passwords
    console.error("Request failed:", error instanceof Error ? error.message : "unknown error");
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
    res.end('{"error":"server_error"}');
  }
});
server.listen(Number(process.env.PORT) || 10_000, () => console.log("Listening."));
process.on("SIGTERM", () => server.close(() => void db.close().then(() => process.exit(0))));
