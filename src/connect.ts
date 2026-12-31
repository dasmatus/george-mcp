/**
 * Consent flow on a private loopback page. The user approves at the bank, lands on a redirect URL that
 * does not load, and pastes that address here, so the one-time code never passes through the chat.
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { REDIRECT_URL, startAuth } from "./bank.ts";
import { esc, page, PAGE_HEADERS, redeem } from "./consent.ts";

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

  async function submit(address: string): Promise<string> {
    let params: URLSearchParams;
    try {
      params = new URL(address.trim()).searchParams;
    } catch {
      throw new Error("That is not a full address. Copy everything from the address bar, starting with https://");
    }
    if (params.get("state") !== state) throw new Error("That address is from a different attempt. Use the bank link on this page and paste the new address.");
    return page(await redeem(params));
  }

  const server = createServer(async (req, res) => {
    const host = `127.0.0.1:${(server.address() as AddressInfo | null)?.port}`;
    const send = (status: number, html: string) => {
      res.writeHead(status, {
        ...PAGE_HEADERS, Connection: "close"
      }).end(html);
    };
    // The unguessable path keeps other local pages out; the Host check stops DNS rebinding
    if (req.headers.host !== host || req.url !== path) return send(404, "Not found");
    if (req.method !== "POST") return send(200, form());
    let body = "";
    for await (const chunk of req) if ((body += chunk).length > 16_384) return send(413, form("That address is too long."));
    try {
      send(200, await submit(new URLSearchParams(body).get("address") ?? ""));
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
