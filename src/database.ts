/**
 * Postgres storage for the hosted server.
 * Bank data has to be readable again, so it is encrypted: AES-256-GCM, a fresh nonce per write, key held outside the
 * database. Things that only need checking are hashed: the password with scrypt and a random salt, tokens with SHA-256.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import pg from "pg";
import type { Store } from "./store.ts";

const SCRYPT = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const derive = (password: string, salt: Buffer) => new Promise<Buffer>((resolve, reject) =>
  scrypt(password.normalize("NFKC"), salt, 32, SCRYPT, (error, key) => (error ? reject(error) : resolve(key))));
/** Tokens are 256 random bits, so there is nothing for a salt or slow hash to protect. */
const fingerprint = (token: string) => createHash("sha256").update(token).digest();

export type TokenKind = "code" | "access" | "refresh";

export async function openDatabase(url: string, secret: string) {
  if (secret.length < 32) throw new Error("GEORGE_ENCRYPTION_KEY must be at least 32 characters.");
  const key = (use: string) => Buffer.from(hkdfSync("sha256", secret, "george-mcp", use, 32));
  const dataKey = key("data");
  const nameKey = key("names");

  const target = new URL(url);
  const local = target.hostname === "127.0.0.1";
  target.searchParams.delete("sslmode"); // Certificates are always checked, whatever the URL says
  target.searchParams.delete("channel_binding");
  const pool = new pg.Pool({ connectionString: target.href, ssl: local ? false : { rejectUnauthorized: true }, max: local ? 1 : 3, connectionTimeoutMillis: 15_000 });
  pool.on("error", () => console.error("An idle database connection was closed."));

  await pool.query(`create table if not exists george_data (name text primary key, value bytea not null, updated_at timestamptz not null default now())`);
  await pool.query(`create table if not exists george_login (id int primary key check (id = 1), salt bytea not null, hash bytea not null)`);
  await pool.query(`create table if not exists george_tokens (hash bytea primary key, kind text not null, detail jsonb not null, expires_at timestamptz not null)`);

  // Even the names are keyed hashes, so the table does not show which row is which account
  const hide = (name: string) => createHmac("sha256", nameKey).update(name).digest("hex");
  const data: Store = {
    async read<T>(name: string) {
      const { rows } = await pool.query("select value from george_data where name = $1", [hide(name)]);
      const value = rows[0]?.value as Buffer | undefined;
      if (!value) return undefined;
      const decipher = createDecipheriv("aes-256-gcm", dataKey, value.subarray(0, 12), { authTagLength: 16 });
      decipher.setAAD(Buffer.from(name)); // A row moved to another name fails to decrypt
      decipher.setAuthTag(value.subarray(12, 28));
      try {
        return JSON.parse(Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString("utf8")) as T;
      } catch {
        throw new Error("Stored bank data cannot be decrypted. Was GEORGE_ENCRYPTION_KEY changed? Run george_disconnect, then george_connect.");
      }
    },
    async write(name, value) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", dataKey, nonce, { authTagLength: 16 });
      cipher.setAAD(Buffer.from(name));
      const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
      await pool.query(`insert into george_data (name, value) values ($1, $2)
        on conflict (name) do update set value = excluded.value, updated_at = now()`, [hide(name), Buffer.concat([nonce, cipher.getAuthTag(), body])]);
    },
    async wipe() {
      await pool.query("delete from george_data");
    }
  };

  return {
    data,
    async hasPassword() {
      return (await pool.query("select 1 from george_login")).rowCount === 1;
    },
    /** Returns false if a password already exists, so a second visitor cannot replace it. */
    async setPassword(password: string) {
      const salt = randomBytes(16);
      const hash = await derive(password, salt);
      return (await pool.query("insert into george_login values (1, $1, $2) on conflict do nothing", [salt, hash])).rowCount === 1;
    },
    async checkPassword(password: string) {
      const row = (await pool.query("select salt, hash from george_login")).rows[0] as { salt: Buffer; hash: Buffer } | undefined;
      return !!row && timingSafeEqual(await derive(password, row.salt), row.hash);
    },
    async issue(kind: TokenKind, seconds: number, detail: object = {}) {
      const token = randomBytes(32).toString("base64url");
      await pool.query("delete from george_tokens where expires_at < now()");
      await pool.query("insert into george_tokens values ($1, $2, $3, now() + make_interval(secs => $4))", [fingerprint(token), kind, detail, seconds]);
      return token;
    },
    async find(kind: TokenKind, token: string): Promise<Date | undefined> {
      const { rows } = await pool.query("select expires_at from george_tokens where hash = $1 and kind = $2 and expires_at > now()", [fingerprint(token), kind]);
      return rows[0]?.expires_at;
    },
    /** Deletes and returns in one statement, so a code or refresh token works exactly once. */
    async spend<T>(kind: TokenKind, token: string): Promise<T | undefined> {
      const { rows } = await pool.query("delete from george_tokens where hash = $1 and kind = $2 and expires_at > now() returning detail", [fingerprint(token), kind]);
      return rows[0]?.detail;
    },
    close: () => pool.end()
  };
}
export type Database = Awaited<ReturnType<typeof openDatabase>>;
