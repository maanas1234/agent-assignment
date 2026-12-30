import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { together } from "./together";

const rows = (db: Database) => (db.query("SELECT a FROM t ORDER BY a").all() as { a: number }[]).map((row) => row.a);

test("work that fails is undone alone, and its neighbours are kept", async () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE t (a)");
  const saved = together(db);
  const add = (a: number) => saved(() => { db.query("INSERT INTO t VALUES (?)").run(a); if (a === 2) throw new Error("no"); return a; });
  const results = await Promise.allSettled([add(1), add(2), add(3)]);
  expect(results.map((r) => (r.status === "fulfilled" ? r.value : "failed"))).toEqual([1, "failed", 3]);
  expect(rows(db)).toEqual([1, 3]);
});

test("nobody is told it is done before the disk has it", async () => {
  const dir = mkdtempSync(`${tmpdir()}/together-`);
  const db = new Database(`${dir}/a.db`), other = new Database(`${dir}/a.db`);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (a)");
  const saved = together(db);
  // Another reader of the same file sees only what is really saved.
  await Promise.all([1, 2, 3].map(async (a) => { await saved(() => db.query("INSERT INTO t VALUES (?)").run(a)); expect(rows(other)).toContain(a); }));
  db.close(); other.close(); rmSync(dir, { recursive: true });
});

test("when the save itself fails, everyone in it hears no", async () => {
  const db = new Database(":memory:");
  // Checked only at the very end, so the failure comes from the save and not from the work.
  db.exec("PRAGMA foreign_keys = ON; CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE t (a REFERENCES p (id) DEFERRABLE INITIALLY DEFERRED)");
  const saved = together(db);
  const add = (a: number | null) => saved(() => db.query("INSERT INTO t VALUES (?)").run(a));
  const results = await Promise.allSettled([add(null), add(7)]);
  expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  expect(rows(db)).toEqual([]);
  await add(null);
  expect(rows(db).length).toBe(1);
});
