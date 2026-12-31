/** Enable Banking client. Only the account-information endpoints exist here; there is no payment code. */
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

// The override exists for the test suite, so it only accepts a loopback address.
const override = process.env.GEORGE_TEST_API;
const API = override && /^http:\/\/127\.0\.0\.1:\d+$/.test(override) ? override : "https://api.enablebanking.com";

/** Set only on a hosted server. Render provides RENDER_EXTERNAL_URL. */
export const PUBLIC_URL = (process.env.GEORGE_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");

/** Must match a redirect URL registered on the Enable Banking application. Locally, nothing has to listen on it. */
export const REDIRECT_URL = process.env.GEORGE_REDIRECT_URL || (PUBLIC_URL ? `${PUBLIC_URL}/connect/callback` : "https://localhost/george-mcp");

export class BankError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const HINTS: Record<string, string> = {
  ASPSP_RATE_LIMIT_EXCEEDED: "The bank's limit on background reads (about 4 a day) is used up. Try again in about 6 hours.",
  EXPIRED_SESSION: "The bank consent has expired. Run george_connect to approve access again.",
  REVOKED_SESSION: "The bank consent was revoked. Run george_connect to approve access again.",
  CLOSED_SESSION: "The bank consent was closed. Run george_connect to approve access again.",
  SESSION_DOES_NOT_EXIST: "The saved bank session no longer exists. Run george_connect to approve access again.",
  REDIRECT_URI_NOT_ALLOWED: `Add ${REDIRECT_URL} to the allowed redirect URLs of your Enable Banking application.`,
  NO_ACCOUNTS_ADDED: "None of these accounts are linked to your Enable Banking application. Use 'Link accounts' in its control panel, then connect again.",
  ASPSP_TIMEOUT: "The bank did not answer in time. Try again in a few minutes.",
  WRONG_AUTHORIZATION_CODE: "That approval was not accepted. Start again with george_connect.",
  EXPIRED_AUTHORIZATION_CODE: "That approval has timed out. Start again with george_connect."
};

function token(): string {
  const appId = process.env.GEORGE_APP_ID;
  const keyFile = process.env.GEORGE_KEY_FILE;
  let key = process.env.GEORGE_PRIVATE_KEY?.replaceAll("\\n", "\n");
  if (!appId || !(key || keyFile)) {
    throw new Error("Not configured: set GEORGE_APP_ID to your Enable Banking application ID, and GEORGE_KEY_FILE to the private key file (or GEORGE_PRIVATE_KEY to its contents).");
  }
  try {
    key ||= readFileSync(keyFile!, "utf8");
  } catch {
    throw new Error(`Cannot read the private key file at ${keyFile}.`);
  }
  const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ typ: "JWT", alg: "RS256", kid: appId })}.${b64({
    iss: "enablebanking.com", aud: "api.enablebanking.com", iat: now, exp: now + 300
  })}`;
  try {
    return `${body}.${createSign("RSA-SHA256").update(body).sign(key, "base64url")}`;
  } catch {
    throw new Error("The private key is not a valid PEM key. Copy the whole .pem file, including the BEGIN and END lines.");
  }
}

async function call<T>(method: string, path: string, body?: object): Promise<T> {
  let response: Response;
  try {
    response = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${token()}`, Accept: "application/json", ...(body && { "Content-Type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(60_000)
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") throw new Error("Enable Banking did not answer within 60 seconds. Try again.");
    if (error instanceof TypeError) throw new Error("Could not reach Enable Banking. Check the internet connection.");
    throw error;
  }
  const data = (await response.json().catch(() => ({}))) as { error?: string; message?: string };
  if (!response.ok) {
    const code = data.error ?? "";
    const hint = HINTS[code] ?? (response.status === 401
      ? "Enable Banking rejected the credentials. Check that the application ID and private key belong together and the application is active."
      : `Enable Banking returned ${response.status} ${code}: ${data.message ?? "no details"}`);
    throw new BankError(response.status, code, hint);
  }
  return data as T;
}

export interface ApiAccount {
  uid?: string | null;
  identification_hash?: string;
  account_id?: { iban?: string | null } | null;
  name?: string | null;
  product?: string | null;
  currency?: string;
}
interface ApiParty { name?: string | null }
export interface ApiTransaction {
  transaction_amount: { amount: string; currency: string };
  credit_debit_indicator: string;
  status: string;
  booking_date?: string | null;
  transaction_date?: string | null;
  value_date?: string | null;
  creditor?: ApiParty | null;
  debtor?: ApiParty | null;
  creditor_account?: { iban?: string | null } | null;
  debtor_account?: { iban?: string | null } | null;
  remittance_information?: string[] | null;
  merchant_category_code?: string | null;
  note?: string | null;
  reference_number?: string | null;
  bank_transaction_code?: { description?: string | null; code?: string | null; sub_code?: string | null } | null;
}
export interface ApiBalance { balance_type: string; balance_amount: { amount: string; currency: string }; reference_date?: string | null }

const plain = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export async function startAuth(state: string): Promise<string> {
  const { aspsps } = await call<{ aspsps: { name: string; country: string; maximum_consent_validity: number }[] }>(
    "GET", "/aspsps?country=SK&psu_type=personal");
  const bank = aspsps.find(a => plain(a.name).includes("slovenska sporitelna"));
  if (!bank) throw new Error("Enable Banking does not currently list Slovenská sporiteľňa.");
  const seconds = Math.min(bank.maximum_consent_validity || Infinity, 180 * 86_400);
  const { url } = await call<{ url: string }>("POST", "/auth", {
    access: { balances: true, transactions: true, valid_until: new Date(Date.now() + seconds * 1000).toISOString() },
    aspsp: { name: bank.name, country: bank.country },
    state, redirect_url: REDIRECT_URL, psu_type: "personal"
  });
  if (!/^https:\/\//.test(url)) throw new Error("Enable Banking returned an unexpected approval link.");
  return url;
}

export const createSession = (code: string) =>
  call<{ session_id: string; accounts: ApiAccount[]; access: { valid_until: string } }>("POST", "/sessions", { code });

export const deleteSession = (id: string) => call("DELETE", `/sessions/${encodeURIComponent(id)}`);

export const getBalances = async (uid: string) =>
  (await call<{ balances: ApiBalance[] }>("GET", `/accounts/${encodeURIComponent(uid)}/balances`)).balances;

/** Follows continuation keys to the end: an empty page with a key does not mean there is no more data. */
export async function getTransactions(uid: string, query: Record<string, string>): Promise<ApiTransaction[]> {
  const all: ApiTransaction[] = [];
  let key: string | null | undefined;
  for (let page = 0; page < 500; page++) {
    const params = new URLSearchParams({ ...query, ...(key && { continuation_key: key }) });
    const data = await call<{ transactions: ApiTransaction[]; continuation_key?: string | null }>(
      "GET", `/accounts/${encodeURIComponent(uid)}/transactions?${params}`);
    all.push(...data.transactions);
    key = data.continuation_key;
    if (!key) return all;
  }
  throw new Error("The bank kept returning more pages of transactions than expected, so the read was stopped.");
}
