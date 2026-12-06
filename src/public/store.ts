import { existsSync, statSync } from "node:fs";
import Database from "better-sqlite3";

/**
 * The snapshot, opened read-only. Each rebuild replaces the file (src/public/snapshot.ts writes a new one
 * and renames it into place), so the handle is reopened whenever the file on disk is a different one.
 */
export function publicStore(file: string): () => Database.Database | null {
  let db: Database.Database | null = null;
  let stamp = "";
  return () => {
    if (!existsSync(file)) return null;
    const st = statSync(file);
    const now = `${st.ino}:${st.mtimeMs}`;
    if (!db || now !== stamp) {
      db?.close();
      db = new Database(file, { readonly: true, fileMustExist: true });
      stamp = now;
    }
    return db;
  };
}
