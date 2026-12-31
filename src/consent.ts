/** The end of a bank consent, shared by the local page and the hosted callback. */
import { createSession, deleteSession } from "./bank.ts";
import { loadSession, saveSession, sync } from "./ledger.ts";

export const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
export const page = (body: string, title = "Connect George") => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title><style>:root{color-scheme:light dark}body{font:17px/1.55 system-ui;max-width:36rem;margin:10vh auto;padding:0 1.25rem}
h1{font-size:1.5rem}li{margin:0 0 1.5rem}label{display:block;margin:0 0 1rem}input{width:100%;box-sizing:border-box;font:inherit;padding:.6rem;margin:.35rem 0}
button{font:inherit;padding:.55rem 1.1rem}code{overflow-wrap:anywhere}</style><h1>${title}</h1>${body}</html>`;
export const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
};

/** Exchanges the bank's answer for a session and reads the history. The caller has already checked `state`. */
export async function redeem(params: URLSearchParams): Promise<string> {
  const code = params.get("code");
  if (!code) throw new Error(`The bank did not grant access: ${params.get("error_description") ?? params.get("error") ?? "no reason given"}`);
  const previous = await loadSession();
  const result = await createSession(code);
  const session = await saveSession(result.session_id, result.access.valid_until, result.accounts);
  if (previous) await deleteSession(previous.sessionId).catch(() => {}); // Already expired is fine
  if (!session.accounts.length) throw new Error("Connected, but no accounts came back. Link them to your application in the Enable Banking control panel, then start again.");
  // Older history is only served in about the first hour after approval, so take it now
  const results = await Promise.allSettled(session.accounts.map(a => sync(a, "full")));
  const failed = results.filter(r => r.status === "rejected").length;
  return `<p>Connected ${session.accounts.length} account(s). You can close this tab and go back to Claude.</p>
${failed ? `<p>History for ${failed} account(s) could not be read yet. Claude will retry when you ask for it.</p>` : ""}`;
}
