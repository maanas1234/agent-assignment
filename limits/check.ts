// The checker. It compares the provider's private record with our ledger, one request at a time.
import { cost, type Usage } from "./config";

/// What really ran, and who really asked for it. The ledger's word is not trusted for either.
export type Truth = Map<string, Usage & { sub: string }>;
export type Charged = { id: string; sub: string; five: number; week: number; model: string; units: number; lost: number };
export type Report = { truth: number; error: number; accuracy: number; worst: { name: string; accuracy: number }; wrong: string[]; windows: number; below: number };

export const TARGET = 0.9995;

export function compare(truth: Truth, charged: Charged[]): Report {
  const windows = new Map<string, { truth: number; error: number }>();
  const add = (name: string, real: number, error: number) => {
    const win = windows.get(name) ?? { truth: 0, error: 0 };
    windows.set(name, { truth: win.truth + real, error: win.error + error });
  };
  let total = 0, wrongUnits = 0;
  const wrong: string[] = [];
  const left = new Map(truth);
  for (const row of charged) {
    const usage = left.get(row.id);
    left.delete(row.id);
    const real = usage ? cost(row.model, usage) : 0;
    // Charging the wrong subscriber is wrong twice: one pays for nothing, the other pays nothing.
    const error = usage && row.sub && usage.sub !== row.sub ? row.units + real : Math.abs(row.units - real);
    total += real; wrongUnits += error;
    if (error) wrong.push(row.id);
    if (row.sub) { add(`${row.sub} 5h #${row.five}`, real, error); add(`${row.sub} week #${row.week}`, real, error); }
  }
  // Usage the ledger never heard of is all error.
  for (const [id, usage] of left) {
    const real = cost("fake-model", usage);
    if (!real) continue;
    total += real; wrongUnits += real; wrong.push(id); add("missing from the ledger", real, real);
  }
  const score = (win: { truth: number; error: number }) => (win.error === 0 ? 1 : win.truth === 0 ? 0 : Math.max(0, 1 - win.error / win.truth));
  const scores = [...windows].map(([name, win]) => ({ name, accuracy: score(win) })).sort((a, b) => a.accuracy - b.accuracy);
  return {
    truth: total, error: wrongUnits, accuracy: score({ truth: total, error: wrongUnits }), wrong,
    worst: scores[0] ?? { name: "none", accuracy: 1 }, windows: scores.length, below: scores.filter((s) => s.accuracy < TARGET).length,
  };
}
