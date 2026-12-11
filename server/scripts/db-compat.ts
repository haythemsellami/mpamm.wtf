// SQLite file compatibility between the node:sqlite build and the bun:sqlite
// build: a prod volume holds files written by the old one.
//   SERVER_SRC=<dir with db.ts> <tsx|bun> server/scripts/db-compat.ts write|append|dump|schema <db>
// `write` seeds a rich file (FILLS=n rows), `append` adds rows through the
// store's write paths, `dump` prints every read path as JSON, `schema` prints
// sqlite_master plus the file-level PRAGMAs read with this runtime's own
// driver. Diff the output across runtimes.
import { seed, append, dumpStore } from './db-compat-lib.ts';

const [mode, path] = process.argv.slice(2);
if (mode === 'schema') {
  const mod = await import(typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined' ? 'bun:sqlite' : 'node:sqlite') as Record<string, new (p: string) => any>;
  const db = new (mod.Database ?? mod.DatabaseSync)(path);
  const rows = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all();
  const pragmas = Object.fromEntries(['user_version', 'application_id', 'journal_mode', 'page_size', 'encoding', 'auto_vacuum'].map((p) => [p, Object.values(db.prepare(`PRAGMA ${p}`).get() as object)[0]]));
  console.log(JSON.stringify({ rows, pragmas }, null, 1));
  db.close();
} else {
  const { VolumeStore } = await import(`${process.env.SERVER_SRC}/db.ts`);
  const store = new VolumeStore(path);
  if (mode === 'write') seed(store, Number(process.env.FILLS ?? 400));
  else if (mode === 'append') append(store);
  else if (mode === 'dump') console.log(JSON.stringify(dumpStore(store), (_k, v) => (typeof v === 'bigint' ? String(v) : v), 1));
  store.close();
}
