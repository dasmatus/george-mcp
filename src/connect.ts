/**
 * Consent flow on a private loopback page. The user approves at the bank, lands on a redirect URL that
 * does not load, and pastes that address here, so the one-time code never passes through the chat.
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createSession, deleteSession, REDIRECT_URL, startAuth } from "./bank.ts";
import { loadSession, saveSession, sync } from "./ledger.ts";

const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const page = (body: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Connect George</title><style>:root{color-scheme:light dark}body{font:17px/1.55 system-ui;max-width:36rem;margin:10vh auto;padding:0 1.25rem}
h1{font-size:1.5rem}li{margin:0 0 1.5rem}input{width:100%;box-sizing:border-box;font:inherit;padding:.6rem;margin:.5rem 0}
button{font:inherit;padding:.55rem 1.1rem}code{overflow-wrap:anywhere}</style><h1>Connect George</h1>${body}</html>`;

let open: { server: Server; close: () => void } | undefined;

export async function connect(keepAlive = false): Promise<{ url: string; done: Promise<void> }> {
  open?.close();
  const state = randomBytes(24).toString("base64url");
  const path = `/${randomBytes(24).toString("base64url")}`;
  const bankUrl = await startAuth(state);
  const form = (error = "") => page(`${error && `<p role="alert"><strong>${esc(error)}</strong></p>`}<ol>
<li><a href="${esc(bankUrl)}" target="_blank" rel="noreferrer">Open Slovenská sporiteľňa</a> and approve read access in George.</li>
<li>You then land on a page that won't load, starting with <code>${esc(REDIRECT_URL)}</code>. That is expected. Copy its whole address and paste it here.
<form method="post"><label>Address<input name="address" required autocomplete="off" autofocus></label><button>Connect</button></form></li></ol>`);

  let finish!: () => void;
  const done = new Promise<void>(resolve => (finish = resolve));

  async function redeem(address: string): Promise<string> {
    let params: URLSearchParams;
    try {
      params = new URL(address.trim()).searchParams;
    } catch {
      throw new Error("That is not a full address. Copy everything from the address bar, starting with https://");
    }
    if (params.get("state") !== state) throw new Error("That address is from a different attempt. Use the bank link on this page and paste the new address.");
    const code = params.get("code");
    if (!code) throw new Error(`The bank did not grant access: ${params.get("error_description") ?? params.get("error") ?? "no reason given"}`);
    const previous = loadSession();
    const result = await createSession(code);
    const session = saveSession(result.session_id, result.access.valid_until, result.accounts);
    if (previous) await deleteSession(previous.sessionId).catch(() => {}); // Already expired is fine
    if (!session.accounts.length) throw new Error("Connected, but no accounts came back. Link them to your application in the Enable Banking control panel, then start again.");
    // Older history is only served in about the first hour after approval, so take it now
    const results = await Promise.allSettled(session.accounts.map(a => sync(a, "full")));
    const failed = results.filter(r => r.status === "rejected").length;
    return page(`<p>Connected ${session.accounts.length} account(s). You can close this tab and go back to Claude.</p>
${failed ? `<p>History for ${failed} account(s) could not be read yet. Claude will retry when you ask for it.</p>` : ""}`);
  }

  const server = createServer(async (req, res) => {
    const host = `127.0.0.1:${(server.address() as AddressInfo | null)?.port}`;
    const send = (status: number, html: string) => {
      res.writeHead(status, {
        "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", Connection: "close",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
      }).end(html);
    };
    // The unguessable path keeps other local pages out; the Host check stops DNS rebinding
    if (req.headers.host !== host || req.url !== path) return send(404, "Not found");
    if (req.method !== "POST") return send(200, form());
    let body = "";
    for await (const chunk of req) if ((body += chunk).length > 16_384) return send(413, form("That address is too long."));
    try {
      send(200, await redeem(new URLSearchParams(body).get("address") ?? ""));
      close();
    } catch (error) {
      send(400, form(error instanceof Error ? error.message : "Something went wrong."));
    }
  });
  const timer = setTimeout(() => close(), 20 * 60_000);
  function close() {
    clearTimeout(timer);
    server.close();
    finish();
  }
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  if (!keepAlive) {
    // Do not outlive the MCP client that started us
    server.unref();
    timer.unref();
  }
  open = { server, close };
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, done };
}
