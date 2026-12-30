// A checker that cannot fail proves nothing, so here we give it wrong ledgers.
import { expect, test } from "bun:test";
import { TARGET, compare, type Charged, type Truth } from "./check";

const truth: Truth = new Map(Array.from({ length: 1000 }, (_, i) => [`r${i}`, { sub: `s${i % 10}`, input: 900, cached: 0, output: 100 }]));
const good = (): Charged[] => [...truth.keys()].map((id, i) => ({ id, sub: `s${i % 10}`, five: i % 10, week: i % 10, model: "fake-model", units: 14_000, lost: 0 }));

test("a perfect ledger scores 100%", () => {
  expect(compare(truth, good()).worst.accuracy).toBe(1);
});

test("one dropped charge fails", () => {
  const rows = good(); rows.pop();
  expect(compare(truth, rows).worst.accuracy).toBeLessThan(TARGET);
});

test("one double charge fails", () => {
  const rows = good(); rows[0].units *= 2;
  expect(compare(truth, rows).worst.accuracy).toBeLessThan(TARGET);
});

test("a drop and a double charge do not cancel out", () => {
  const rows = good(); rows[0].units = 0; rows[10].units *= 2;
  const report = compare(truth, rows);
  expect(report.error).toBe(28_000);
  expect(report.worst.accuracy).toBeLessThan(TARGET);
});

test("a charge for a request the provider never ran fails", () => {
  expect(compare(truth, [...good(), { ...good()[0], id: "ghost" }]).worst.accuracy).toBeLessThan(TARGET);
});

test("charging the wrong subscriber fails, even when the total is right", () => {
  const rows = good(); rows[0].sub = "s1"; rows[0].five = rows[0].week = 1;
  expect(compare(truth, rows).worst.accuracy).toBeLessThan(TARGET);
});
