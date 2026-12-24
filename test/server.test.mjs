import { strict as assert } from "node:assert";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const dir = mkdtempSync(join(tmpdir(), "george-"));
const data = join(dir, "data");
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
writeFileSync(join(dir, "key.pem"), privateKey.export({ type: "pkcs8", format: "pem" }));

const ago = n => { const d = new Date(); d.setDate(d.getDate() - n); return d.toLocaleDateString("sv-SE"); };
const tx = (days, amount, dir_, name, extra = {}) => ({
  transaction_amount: { amount, currency: "EUR" }, credit_debit_indicator: dir_, status: "BOOK", booking_date: ago(days),
  [dir_ === "DBIT" ? "creditor" : "debtor"]: name ? { name } : null, remittance_information: [], ...extra
});
const SAVINGS = "SK0009000000000987654321";
const recent = [
  tx(1, "0.10", "DBIT", "Kaviareň Čierna"), tx(1, "0.20", "DBIT", "Kaviareň Čierna"),
  tx(2, "100.00", "DBIT", "Sporenie", { creditor_account: { iban: SAVINGS } }),
  tx(3, "1200.50", "CRDT", "Firma s.r.o.", { remittance_information: ["Mzda z SK00 0900 0000 0001 2345 6789"] }),
  tx(0, "5.00", "DBIT", "Bolt", { status: "PDNG" }), tx(1, "999.00", "DBIT", "Zrušené", { status: "RJCT" })
];
const ancient = [tx(300, "42.00", "DBIT", "Alza"), tx(200, "7.00", "DBIT", null, { note: "LIDL Bratislava" }), tx(201, "8.00", "DBIT", null, { creditor: {}, transaction_id: "t", bank_transaction_code: { description: "PMNT" } }),
  tx(150, "31.40", "DBIT", null), tx(149, "0.60", "DBIT", "Matúš", { remittance_information: [`Drobne bokom z platby: 4***1;Example Shop;PRAHA;CZ ;${ago(151).split("-").reverse().join(".")};31.40;EUR`] })];

let api, calls = [], limited = false, state, deleted = [], client;
before(async () => {
  api = createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const url = new URL(req.url, "http://x");
    calls.push(`${req.method} ${url.pathname}`);
    const send = (status, value) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    const [h, p, s] = req.headers.authorization.slice(7).split(".");
    const claims = JSON.parse(Buffer.from(p, "base64url"));
    if (!createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, s, "base64url") || claims.aud !== "api.enablebanking.com"
      || JSON.parse(Buffer.from(h, "base64url")).kid !== "app-1") return send(401, {});
    if (url.pathname === "/aspsps") return send(200, { aspsps: [{ name: "Tatra banka", country: "SK", maximum_consent_validity: 1 }, { name: "Slovenská sporiteľňa", country: "SK", maximum_consent_validity: 7776000 }] });
    if (url.pathname === "/auth") {
      const b = JSON.parse(body); state = b.state;
      assert.equal(b.aspsp.name, "Slovenská sporiteľňa");
      assert.ok(Math.abs(Date.parse(b.access.valid_until) - Date.now() - 7776000e3) < 60e3);
      return send(200, { url: "https://bank.example/approve?a=1&b=2" });
    }
    if (url.pathname === "/sessions") return JSON.parse(body).code === "good"
      ? send(200, { session_id: "s1", access: { valid_until: new Date(Date.now() + 864e5).toISOString() }, accounts: [
        { uid: "u1", identification_hash: "h1", name: "SPACE", currency: "EUR", account_id: { iban: "SK0009000000000123456789" } },
        { uid: "u2", identification_hash: "h2", name: "Sporenie", currency: "EUR", account_id: { iban: SAVINGS } }] })
      : send(422, { error: "WRONG_AUTHORIZATION_CODE", message: "x" });
    if (req.method === "DELETE") { deleted.push(url.pathname); return send(200, { message: "OK" }); }
    if (limited) return send(429, { error: "ASPSP_RATE_LIMIT_EXCEEDED", message: "x" });
    if (url.pathname.endsWith("/balances")) return send(200, { balances: [{ balance_type: "ITAV", balance_amount: { amount: "1234.56", currency: "EUR" } }] });
    if (url.pathname === "/accounts/u2/transactions") return send(200, { transactions: [tx(2, "100.00", "CRDT", "Matúš", { debtor_account: { iban: "SK0009000000000123456789" } })], continuation_key: null });
    // An empty page that still carries a key, then the data
    if (!url.searchParams.get("continuation_key")) return send(200, { transactions: [], continuation_key: "k" });
    return send(200, { transactions: url.searchParams.get("strategy") === "longest" ? [...recent, ...ancient] : recent, continuation_key: null });
  });
  await new Promise(r => api.listen(0, "127.0.0.1", r));
  client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: "node", args: ["dist/server.mjs"], env: {
    ...getDefaultEnvironment(), GEORGE_APP_ID: "app-1", GEORGE_KEY_FILE: join(dir, "key.pem"), GEORGE_DATA_DIR: data,
    GEORGE_TEST_API: `http://127.0.0.1:${api.address().port}` } }));
});
after(async () => { await client.close(); api.close(); });

const run = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
};
const paste = (page, address) => fetch(page, { method: "POST", body: new URLSearchParams({ address }) });

test("offers no tool that can move money", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), ["george_connect", "george_disconnect", "george_list_accounts", "george_list_transactions", "george_status", "george_summarise"]);
});

test("asks for a connection first", async () => {
  assert.match((await run("george_list_accounts")).error, /george_connect/);
  assert.deepEqual(await run("george_status"), { connected: false });
});

test("connect rejects wrong path, state and code, then succeeds", async () => {
  const { open_in_browser: page } = await run("george_connect");
  assert.equal((await fetch(new URL("/", page))).status, 404);
  assert.match(await (await fetch(page)).text(), /bank\.example\/approve\?a=1&#38;b=2/);
  assert.equal((await paste(page, "https://localhost/george-mcp?code=good&state=evil")).status, 400);
  assert.equal((await paste(page, `https://localhost/george-mcp?code=bad&state=${state}`)).status, 400);
  assert.match(await (await paste(page, `https://localhost/george-mcp?error=<b>no&state=${state}`)).text(), /&#60;b&#62;no/);
  const ok = await paste(page, `https://localhost/george-mcp?code=good&state=${state}`);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /Connected 2 account/);
  await assert.rejects(fetch(page)); // Page is gone after use
});

test("stores data readable by the owner only", () => {
  assert.equal(statSync(data).mode & 0o777, 0o700);
  for (const f of readdirSync(data)) assert.equal(statSync(join(data, f)).mode & 0o777, 0o600);
});

let main;
test("lists accounts from cache with masked IBANs", async () => {
  calls = [];
  const r = await run("george_list_accounts");
  main = r.accounts[0].id;
  assert.equal(r.accounts[0].iban, "SK…6789");
  assert.equal(r.accounts[0].balances[0].amount, "1234.56");
  assert.deepEqual(calls, []);
  assert.equal(r.history_starts[main], ago(300));
});

test("filters, signs, pages and masks transactions", async () => {
  const all = await run("george_list_transactions", { account: main });
  assert.equal(all.total, 10); // Rejected one dropped
  assert.equal(all.transactions[0].pending, true);
  assert.ok(!JSON.stringify(all).includes("0001 2345"));
  assert.equal(all.transactions.find(t => t.amount === "-7.00").counterparty, "LIDL Bratislava");
  const blank = all.transactions.find(t => t.amount === "-8.00");
  assert.equal(blank.counterparty, "Unknown"); assert.equal(blank.type, "PMNT");
  assert.equal(all.transactions.find(t => t.amount === "-31.40").counterparty, "Example Shop");
  assert.ok(blank.bank_sent_only.includes("transaction_id") && !blank.bank_sent_only.includes("creditor"));
  const coffee = await run("george_list_transactions", { search: "kaviaren cierna", limit: 1 });
  assert.equal(coffee.total, 2); assert.equal(coffee.next_offset, 1); assert.match(coffee.transactions[0].amount, /^-0\./);
  assert.equal((await run("george_list_transactions", { direction: "in", min_amount: 1200.5 })).total, 1);
  assert.match((await run("george_list_transactions", { date_from: "yesterday" })).error, /date_from/);
});

test("totals are exact and leave out own transfers and pending", async () => {
  const r = await run("george_summarise", { group_by: "counterparty", date_from: ago(30) });
  assert.deepEqual(r.totals, [{ currency: "EUR", in: "1200.50", out: "0.30", net: "1200.20", count: 3 }]);
  assert.equal(r.own_transfers_left_out, 2);
  assert.equal((await run("george_summarise", { account: main, date_from: ago(30) })).totals[0].out, "100.30");
});

test("refresh keeps older history without duplicates", async () => {
  await run("george_list_accounts", { refresh: true });
  const r = await run("george_list_transactions", { account: main });
  assert.equal(r.total, 10); assert.equal(r.history_starts[main], ago(300));
});

test("explains the bank's rate limit", async () => {
  limited = true;
  assert.match((await run("george_list_accounts", { refresh: true })).error, /6 hours/);
  limited = false;
});

test("disconnect revokes and deletes only its own files", async () => {
  writeFileSync(join(data, "mine.txt"), "keep");
  assert.equal((await run("george_disconnect")).consent_revoked, true);
  assert.deepEqual(deleted, ["/sessions/s1"]);
  assert.deepEqual(readdirSync(data), ["mine.txt"]);
});
