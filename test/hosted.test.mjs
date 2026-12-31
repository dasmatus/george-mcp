import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SETUP = "setup-code-for-tests";
const PASSWORD = "correct horse battery";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");

let db, socket, bank, app, base, state, port, dbUrl, log = "";
const listen = server => new Promise(r => server.listen(0, "127.0.0.1", () => r(server.address().port)));

async function start() {
  app = spawn("node", ["dist/hosted.mjs"], { env: { PATH: process.env.PATH, PORT: String(port), GEORGE_PUBLIC_URL: base, DATABASE_URL: dbUrl, GEORGE_SETUP_CODE: SETUP,
    GEORGE_ENCRYPTION_KEY: "k".repeat(44), GEORGE_APP_ID: "app-1", GEORGE_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).replaceAll("\n", "\\n"),
    GEORGE_TEST_API: `http://127.0.0.1:${bank.address().port}` } });
  for (const s of [app.stdout, app.stderr]) s.on("data", d => { log += d; });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/healthz`).then(r => r.ok, () => false)) return;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`did not start: ${log}`);
}
const stop = () => new Promise(r => { app.once("exit", r); app.kill("SIGKILL"); });

before(async () => {
  bank = createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const { pathname } = new URL(req.url, "http://x");
    const send = value => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (pathname === "/aspsps") return send({ aspsps: [{ name: "Slovenská sporiteľňa", country: "SK", maximum_consent_validity: 7776000 }] });
    if (pathname === "/auth") { const b = JSON.parse(body); state = b.state; assert.equal(b.redirect_url, `${base}/connect/callback`); return send({ url: "https://bank.example/approve" }); }
    if (pathname === "/sessions") return send({ session_id: "s1", access: { valid_until: new Date(Date.now() + 864e5).toISOString() }, accounts: [{ uid: "u1", identification_hash: "h1", name: "SPACE", currency: "EUR", account_id: { iban: "SK0009000000000123456789" } }] });
    if (pathname.endsWith("/balances")) return send({ balances: [{ balance_type: "ITAV", balance_amount: { amount: "1234.56", currency: "EUR" } }] });
    if (pathname.endsWith("/transactions")) return send({ transactions: [{ transaction_amount: { amount: "12.30", currency: "EUR" }, credit_debit_indicator: "DBIT", status: "BOOK", booking_date: "2026-12-01", creditor: { name: "Example Shop" } }], continuation_key: null });
    return send({});
  });
  await listen(bank);
  db = await PGlite.create();
  const probe = createServer(); port = await listen(probe); await new Promise(r => probe.close(r));
  const dbPort = await listen(createServer().on("listening", function () { setImmediate(() => this.close()); }));
  await new Promise(r => setTimeout(r, 50));
  socket = new PGLiteSocketServer({ db, port: dbPort, host: "127.0.0.1", maxConnections: 5 });
  await socket.start();
  dbUrl = `postgresql://postgres:postgres@127.0.0.1:${dbPort}/postgres?sslmode=require`;
  base = `http://127.0.0.1:${port}`;
  await start();
});
after(async () => { await stop(); await socket.stop(); bank.close(); });

const request = (extra = {}) => new URLSearchParams({ client_id: "claude", redirect_uri: CALLBACK, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", resource: `${base}/mcp`, state: "xyz", ...extra });
const login = fields => fetch(`${base}/authorize`, { method: "POST", redirect: "manual", body: request(fields) });
const codeFrom = r => new URL(r.headers.get("location")).searchParams.get("code");
const trade = fields => fetch(`${base}/token`, { method: "POST", body: new URLSearchParams({ client_id: "claude", ...fields }) });
const redeemCode = (code, extra = {}) => trade({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, code_verifier: verifier, ...extra });
const mcp = async token => {
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return { client, run: async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text); } };
};

test("refuses MCP calls without a valid token and points to the login", async () => {
  for (const headers of [{}, { Authorization: "Bearer nope" }]) {
    const r = await fetch(`${base}/mcp`, { method: "POST", headers, body: "{}" });
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate"), /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
  }
  const meta = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(meta.resource, `${base}/mcp`);
  const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.issuer, meta.authorization_servers[0]);
});

test("registers Claude only", async () => {
  const reg = uris => fetch(`${base}/register`, { method: "POST", body: JSON.stringify({ redirect_uris: uris }) });
  assert.equal((await reg([CALLBACK])).status, 201);
  for (const bad of [["https://evil.example/cb"], [CALLBACK, "https://evil.example/cb"], [`${CALLBACK}/../x`], []]) assert.equal((await reg(bad)).status, 400);
});

test("shows no password form for forged links", async () => {
  for (const bad of [{ redirect_uri: "https://evil.example/cb" }, { client_id: "x" }, { code_challenge_method: "plain" }, { code_challenge: "" }, { resource: "https://other.example/mcp" }]) {
    const r = await fetch(`${base}/authorize?${request(bad)}`);
    assert.equal(r.status, 400); assert.doesNotMatch(await r.text(), /<form/);
  }
  const page = await fetch(`${base}/authorize?${request({ state: '"><script>x' })}`);
  assert.doesNotMatch(await page.text(), /<script>/);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
});

let tokens;
test("first sign-in needs the setup code and a long password", async () => {
  assert.equal((await login({ setup_code: "wrong", password: PASSWORD })).status, 401);
  assert.equal((await login({ setup_code: SETUP, password: "short" })).status, 401);
  const ok = await login({ setup_code: SETUP, password: PASSWORD });
  assert.equal(ok.status, 302);
  const to = new URL(ok.headers.get("location"));
  assert.equal(to.origin + to.pathname, CALLBACK); assert.equal(to.searchParams.get("state"), "xyz");
  assert.equal((await redeemCode(codeFrom(ok), { code_verifier: "wrong" })).status, 400);
  assert.equal((await redeemCode(codeFrom(ok))).status, 400); // A failed try burns the code
  // The setup code cannot replace an existing password
  assert.equal((await login({ setup_code: SETUP, password: "another long password" })).status, 401);
  const code = codeFrom(await login({ password: PASSWORD }));
  const r = await redeemCode(code);
  assert.equal(r.status, 200); tokens = await r.json();
  assert.equal((await redeemCode(code)).status, 400); // Codes work once
});

test("refresh tokens rotate and are not access tokens", async () => {
  const refresh = t => trade({ grant_type: "refresh_token", refresh_token: t });
  assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${tokens.refresh_token}` }, body: "{}" })).status, 401);
  assert.equal((await refresh(tokens.access_token)).status, 400);
  const next = await (await refresh(tokens.refresh_token)).json();
  const again = await refresh(tokens.refresh_token);
  assert.equal(again.status, 400); assert.equal((await again.json()).error, "invalid_grant");
  tokens = next;
});

test("connects the bank and survives losing the process", async () => {
  let c = await mcp(tokens.access_token);
  assert.match((await c.run("george_list_accounts")).error, /george_connect/);
  assert.deepEqual(await c.run("george_connect"), { open_in_browser: "https://bank.example/approve", expires_in_minutes: 20 });
  await stop(); await start(); // Free servers sleep while the user is at the bank
  assert.equal((await fetch(`${base}/connect/callback?code=good&state=evil`)).status, 400);
  const done = await fetch(`${base}/connect/callback?code=good&state=${state}`);
  assert.match(await done.text(), /Connected 1 account/);
  assert.equal((await fetch(`${base}/connect/callback?code=good&state=${state}`)).status, 400);
  await stop(); await start();
  c = await mcp(tokens.access_token);
  const r = await c.run("george_list_transactions");
  assert.equal(r.transactions[0].counterparty, "Example Shop"); assert.equal(r.transactions[0].amount, "-12.30");
});

test("the database holds nothing readable", async () => {
  const dump = JSON.stringify([
    (await db.query("select name, encode(value, 'escape') v, encode(value, 'hex') h from george_data")).rows,
    (await db.query("select encode(salt, 'hex') s, encode(hash, 'hex') h, encode(hash, 'escape') e from george_login")).rows,
    (await db.query("select encode(hash, 'hex') h, kind, detail from george_tokens")).rows]);
  const secrets = ["Example Shop", "SPACE", "123456789", "s1\"", "session", PASSWORD, SETUP, tokens.access_token, tokens.refresh_token];
  for (const s of secrets) for (const form of [s, Buffer.from(s).toString("hex")]) assert.ok(!dump.includes(form), s);
  assert.equal((await db.query("select octet_length(salt) n from george_login")).rows[0].n, 16);
  // The same data never encrypts to the same bytes
  const read = async () => (await db.query("select name, encode(value, 'hex') v from george_data order by name")).rows;
  const before = await read();
  await (await mcp(tokens.access_token)).run("george_list_accounts", { refresh: true });
  const nonces = rows => rows.map(r => r.v.slice(0, 24));
  assert.notDeepEqual(nonces(await read()), nonces(before));
});

test("disconnect deletes the bank data but keeps the login", async () => {
  assert.equal((await (await mcp(tokens.access_token)).run("george_disconnect")).consent_revoked, true);
  assert.equal((await db.query("select * from george_data")).rows.length, 0);
  assert.equal((await login({ password: PASSWORD })).status, 302);
});

test("locks after repeated wrong passwords, and logs no secrets", async () => {
  await Promise.all(Array.from({ length: 12 }, () => login({ password: "guess guess guess" })));
  const r = await login({ password: PASSWORD });
  assert.equal(r.status, 401); assert.match(await r.text(), /Too many failed attempts/);
  for (const s of [PASSWORD, SETUP, tokens.access_token, state, "Example Shop"]) assert.ok(!log.includes(s));
});
