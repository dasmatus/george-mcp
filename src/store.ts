/** Where bank data lives: owner-only files by default, or whatever useStore() installs. */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Store {
  read<T>(name: string): Promise<T | undefined>;
  write(name: string, value: object): Promise<void>;
  /** Deletes all bank data. */
  wipe(): Promise<void>;
}

const DIR = process.env.GEORGE_DATA_DIR || join(homedir(), ".george-mcp");

const files: Store = {
  async read<T>(name: string) {
    try {
      return JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
      throw error;
    }
  },
  async write(name, value) {
    mkdirSync(DIR, { recursive: true, mode: 0o700 });
    const temp = join(DIR, `${name}.json.${process.pid}.tmp`);
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, join(DIR, `${name}.json`));
  },
  // Only files this server wrote, in case GEORGE_DATA_DIR points at a shared folder
  async wipe() {
    if (!existsSync(DIR)) return;
    for (const name of readdirSync(DIR)) if (/^(session|[0-9a-f]{8})\.json(\.\d+\.tmp)?$/.test(name)) rmSync(join(DIR, name));
  }
};

export let store: Store = files;
export const useStore = (next: Store) => { store = next; };
