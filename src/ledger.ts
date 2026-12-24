/** Local store (owner-only files) plus the pure functions that filter and total it. Money is integer cents. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getBalances, getTransactions, BankError, type ApiAccount, type ApiTransaction } from "./bank.ts";

const DIR = process.env.GEORGE_DATA_DIR || join(homedir(), ".george-mcp");
const FRESH_MS = 6 * 3_600_000; // The bank allows roughly 4 background reads a day
const WINDOW_DAYS = 89;

export interface Account { id: string; uid: string; name: string; iban: string; currency: string }
export interface Session { sessionId: string; validUntil: string; accounts: Account[] }
export interface Tx { date: string; cents: number; currency: string; pending: boolean; counterparty: string; iban: string; text: string; mcc: string; type?: string; fields?: string[] }
export interface Balance { type: string; cents: number; currency: string }
export interface Ledger { fetchedAt: number; coversFrom: string; balances: Balance[]; txs: Tx[] }

function read<T>(name: string): T | undefined {
  try {
    return JSON.parse(readFileSync(join(DIR, name), "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}
function write(name: string, value: object): void {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const temp = join(DIR, `${name}.${process.pid}.tmp`);
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  renameSync(temp, join(DIR, name));
}

export const loadSession = () => read<Session>("session.json");
export function saveSession(sessionId: string, validUntil: string, accounts: ApiAccount[]): Session {
  const session: Session = {
    sessionId, validUntil,
    accounts: accounts.flatMap(a => {
      if (!a.uid) return [];
      const iban = a.account_id?.iban ?? "";
      // uid changes on every new consent; the identification hash does not
      const id = createHash("sha256").update(a.identification_hash || iban || a.uid).digest("hex").slice(0, 8);
      return [{ id, uid: a.uid, iban, name: a.name || a.product || "Account", currency: a.currency ?? "EUR" }];
    })
  };
  write("session.json", session);
  return session;
}
/** Deletes only files this server wrote, in case GEORGE_DATA_DIR points at a shared folder. */
export function wipe(): void {
  if (!existsSync(DIR)) return;
  for (const name of readdirSync(DIR)) if (/^(session|[0-9a-f]{8})\.json(\.\d+\.tmp)?$/.test(name)) rmSync(join(DIR, name));
}

export const day = (offset = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return d.toLocaleDateString("sv-SE"); // YYYY-MM-DD in local time
};
const toCents = (amount: string) => Math.round(Number(amount) * 100);
export const euros = (cents: number) => (cents / 100).toFixed(2);

/** Dotted names of the non-empty fields. */
function filled(value: object, prefix = ""): string[] {
  return Object.entries(value).flatMap(([key, v]) =>
    v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length) ? []
      : typeof v === "object" && !Array.isArray(v) ? filled(v, `${prefix}${key}.`) : [prefix + key]);
}

export function normalise(t: ApiTransaction): Tx[] {
  if (["CNCL", "RJCT", "SCHD"].includes(t.status)) return [];
  const out = t.credit_debit_indicator === "DBIT";
  // Card payments at SLSP often have no creditor and no remittance text, so try the other descriptive fields
  const text = [(t.remittance_information ?? []).join(" "), t.note, t.reference_number]
    .map(s => s?.trim()).find(Boolean) ?? "";
  const code = t.bank_transaction_code;
  const type = [code?.description, code?.code, code?.sub_code].filter(Boolean).join("/");
  const name = (out ? t.creditor : t.debtor)?.name?.trim() || text.slice(0, 60);
  return [{
    date: t.booking_date ?? t.transaction_date ?? t.value_date ?? day(),
    cents: Math.abs(toCents(t.transaction_amount.amount)) * (out ? -1 : 1),
    currency: t.transaction_amount.currency,
    pending: t.status === "PDNG" || t.status === "HOLD",
    counterparty: name || "Unknown",
    iban: (out ? t.creditor_account : t.debtor_account)?.iban ?? "",
    text, mcc: t.merchant_category_code ?? "",
    // Names only, never values: shows what the bank did send when nothing identifies the payment
    ...(name ? {} : { type, fields: filled(t) })
  }];
}

/** Replaces the refreshed window and keeps the older history, which the bank stops serving after the first hour. */
export function merge(old: Ledger | undefined, from: string, fresh: Tx[]): Pick<Ledger, "coversFrom" | "txs"> {
  const gapless = old && old.coversFrom < from && new Date(old.fetchedAt).toLocaleDateString("sv-SE") >= from;
  const kept = gapless ? old.txs.filter(t => t.date < from && !t.pending) : [];
  const txs = [...kept, ...fresh.filter(t => !gapless || t.date >= from)].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return { coversFrom: gapless ? old.coversFrom : from, txs };
}

/**
 * SLSP sends card payments without a merchant, but a round-up transfer ("Drobne bokom z platby") quotes the
 * original payment: card;merchant;city;country;date;amount;currency. Fill in the name only on a single exact match.
 */
export function nameFromRoundUps(txs: Tx[]): Tx[] {
  const named = new Map<Tx, string>();
  for (const { text } of txs) {
    const m = /^Drobne bokom z platby: [^;]*;([^;]+);[^;]*;[^;]*;(\d\d)\.(\d\d)\.(\d{4});([\d.]+);([A-Z]{3})/.exec(text);
    if (!m) continue;
    const paid = `${m[4]}-${m[3]}-${m[2]}`;
    const latest = new Date(Date.parse(paid) + 7 * 86_400_000).toISOString().slice(0, 10);
    const hits = txs.filter(t => t.counterparty === "Unknown" && t.cents === -toCents(m[5]!) && t.currency === m[6] && t.date >= paid && t.date <= latest);
    if (hits.length === 1) named.set(hits[0]!, m[1]!.trim());
  }
  return txs.map(t => {
    const counterparty = named.get(t);
    if (!counterparty) return t;
    const { fields: _, ...rest } = t;
    return { ...rest, counterparty };
  });
}

const running = new Map<string, Promise<Ledger>>();

/** mode: "cached" reuses data under 6 hours old, "refresh" reads the last 89 days, "full" asks for the longest history. */
export function sync(account: Account, mode: "cached" | "refresh" | "full" = "cached"): Promise<Ledger> {
  const file = `${account.id}.json`;
  const old = read<Ledger>(file);
  if (mode === "cached" && old && Date.now() - old.fetchedAt < FRESH_MS) return Promise.resolve(old);
  const busy = running.get(account.id);
  if (busy) return busy;
  const job = (async () => {
    let from = day(-WINDOW_DAYS);
    let raw: ApiTransaction[] | undefined;
    if (mode === "full") {
      try {
        raw = await getTransactions(account.uid, { strategy: "longest" });
      } catch (error) {
        // Some banks refuse long periods; anything else is a real failure
        if (!(error instanceof BankError) || !["WRONG_TRANSACTIONS_PERIOD", "ASPSP_ERROR"].includes(error.code)) throw error;
      }
    }
    const full = raw !== undefined;
    raw ??= await getTransactions(account.uid, { date_from: from });
    const fresh = raw.flatMap(normalise);
    if (full) from = fresh.reduce((min, t) => (t.date < min ? t.date : min), from);
    const balances = (await getBalances(account.uid)).map(b => ({
      type: b.balance_type, cents: toCents(b.balance_amount.amount), currency: b.balance_amount.currency
    }));
    const merged = merge(old, from, fresh);
    const ledger: Ledger = { fetchedAt: Date.now(), balances, ...merged, txs: nameFromRoundUps(merged.txs) };
    write(file, ledger);
    return ledger;
  })().finally(() => running.delete(account.id));
  running.set(account.id, job);
  return job;
}

export const maskIban = (iban: string) => (iban ? `${iban.slice(0, 2)}…${iban.slice(-4)}` : "");
export const maskText = (text: string) =>
  text.replace(/\b[A-Z]{2}\d{2}(?: ?\d{4}){3,6}(?: ?\d{1,4})?\b/g, m => maskIban(m.replaceAll(" ", "")));

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
export interface Filter { date_from?: string; date_to?: string; search?: string; direction?: "in" | "out"; min_amount?: number; max_amount?: number }
export function matches(t: Tx, f: Filter): boolean {
  const size = Math.abs(t.cents);
  return (!f.date_from || t.date >= f.date_from) && (!f.date_to || t.date <= f.date_to)
    && (!f.direction || (f.direction === "in") === t.cents > 0)
    && (f.min_amount === undefined || size >= Math.round(f.min_amount * 100))
    && (f.max_amount === undefined || size <= Math.round(f.max_amount * 100))
    && (!f.search || fold(`${t.counterparty} ${t.text}`).includes(fold(f.search)));
}

export function summarise(txs: Tx[], by: "month" | "counterparty") {
  const groups = new Map<string, { group: string; currency: string; in: number; out: number; count: number }>();
  for (const t of txs) {
    const group = by === "month" ? t.date.slice(0, 7) : maskText(t.counterparty);
    const key = `${t.currency}|${fold(group)}`;
    const g = groups.get(key) ?? { group, currency: t.currency, in: 0, out: 0, count: 0 };
    if (t.cents > 0) g.in += t.cents; else g.out -= t.cents;
    g.count++;
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => (by === "month" ? a.group.localeCompare(b.group) : b.in + b.out - (a.in + a.out)));
}
