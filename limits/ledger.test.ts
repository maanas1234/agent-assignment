import { beforeEach, expect, test } from "bun:test";
import { GATEWAY_DEAD_MS, windows } from "./config";
import { Ledger, type Answer, type GatewayEvent } from "./ledger";

// One reply of 900 in and 100 out costs 14,000 tenths. The plan has room for five.
const REPLY = 14_000;
const usage = { input: 900, cached: 0, output: 100 };
const key = (name: string) => new Bun.CryptoHasher("sha256").update(name).digest("hex");
let now: number, ledger: Ledger, seq: number, seq2: number;

beforeEach(() => {
  now = 1_000_000_000_000; seq = 0; seq2 = 0;
  ledger = new Ledger(":memory:", [
    { id: "a", devices: { laptop: "a1", desktop: "a2" }, five: 5 * REPLY, week: 12 * REPLY },
    { id: "b", devices: { laptop: "b1" }, five: 5 * REPLY, week: 12 * REPLY },
  ], () => now);
});

const ask = (id: string, device = "a1", gateway = "g1") => ledger.reserve({ id, key: key(device), gateway, model: "fake-model", bytes: 9000, maxTokens: 8192 });
const send = (events: GatewayEvent[], allowances: { sub: string; units: number; five: number }[] = [], active: string[] = [], gateway = "g1") => ledger.sync({ gateway, seq: ++seq, events, allowances, active });
const done = (id: string, count = usage) => send([{ type: "close", id, outcome: { usage: count } }]);
const why = (answer: Answer) => (answer.ok ? "ok" : answer.why);
const run = (id: string, device = "a1") => { const answer = why(ask(id, device)); if (answer === "ok") done(id); return answer; };
/// What the ledger adds up must match its rows, always.
function check(sub = "a") {
  for (const kind of ["five", "week"]) {
    for (const win of ledger.db.query("SELECT * FROM windows WHERE sub = ? AND kind = ?").all(sub, kind) as any[]) {
      const rows = ledger.db.query(`SELECT coalesce(sum(units), 0) AS used, coalesce(sum(CASE state WHEN 'open' THEN hold ELSE 0 END), 0) AS held FROM requests WHERE ${kind} = ?`).get(win.id) as any;
      const aside = ledger.db.query(`SELECT coalesce(sum(units), 0) AS units FROM allowances WHERE ${kind} = ?`).get(win.id) as any;
      expect(win.used).toBe(rows.used);
      expect(win.held).toBe(rows.held + aside.units);
    }
  }
}

test("two devices share one limit and stop together", () => {
  for (let i = 0; i < 5; i++) expect(run(`r${i}`, i % 2 ? "a1" : "a2")).toBe("ok");
  expect(why(ask("r5", "a1"))).toBe("limit");
  expect(why(ask("r6", "a2"))).toBe("limit");
  expect(run("other", "b1")).toBe("ok");
  check();
});

test("requests that start together cannot all spend the last part", () => {
  run("first");
  const answers = Array.from({ length: 10 }, (_, i) => why(ask(`p${i}`)));
  expect(answers.filter((a) => a === "ok").length).toBe(4);
  expect(answers.filter((a) => a === "busy").length).toBe(6);
  check();
});

test("the last bit is usable, by one request at a time", () => {
  for (let i = 0; i < 4; i++) run(`r${i}`);
  ask("small"); done("small", { input: 100, cached: 0, output: 0 });
  expect(why(ask("last"))).toBe("ok");
  expect(why(ask("too"))).toBe("busy");
  done("last");
  expect(ledger.view("a").five.used).toBe(5 * REPLY + 1000);
  expect(why(ask("over"))).toBe("limit");
});

test("the 5 hour window reopens exactly on time, and the week still counts", () => {
  for (let i = 0; i < 5; i++) run(`r${i}`);
  const no = ask("x") as Extract<Answer, { why: "limit" }>;
  now = no.continueAt - 1;
  expect(why(ask("y"))).toBe("limit");
  now = no.continueAt;
  expect(run("z")).toBe("ok");
  expect(ledger.view("a").five.used).toBe(REPLY);
  expect(ledger.view("a").week.used).toBe(6 * REPLY);
});

test("when both limits are used up, both are named and the later time is given", () => {
  ledger = new Ledger(":memory:", [{ id: "a", devices: { laptop: "a1" }, five: 5 * REPLY, week: 5 * REPLY }], () => now);
  for (let i = 0; i < 5; i++) run(`r${i}`);
  const no = ask("x") as Extract<Answer, { why: "limit" }>;
  expect(no.kinds).toEqual(["five", "week"]);
  expect(no.continueAt).toBe(now + windows.week.ms);
  expect(ledger.view("a").continueAt).toBe(now + windows.week.ms);
});

test("when only the week is used up, a new 5 hour window does not let anyone in", () => {
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 5; i++) run(`r${round}${i}`);
    if (round < 2) now += windows.five.ms;
  }
  const no = ask("x") as Extract<Answer, { why: "limit" }>;
  expect(no.kinds).toEqual(["week"]);
  expect(no.continueAt).toBe(1_000_000_000_000 + windows.week.ms);
});

test("a request belongs to the window it started in", () => {
  run("known");
  ask("late");
  now += windows.five.ms + 1;
  run("new");
  done("late");
  expect(ledger.view("a").five.used).toBe(REPLY);
  expect(ledger.view("a").week.used).toBe(3 * REPLY);
  check();
});

test("the same news twice is counted once", () => {
  ask("r"); done("r"); done("r"); done("r", { input: 5, cached: 0, output: 5 });
  expect(ledger.view("a").five.used).toBe(REPLY);
  expect(why(ask("r"))).toBe("closed");
  check();
});

test("a repeated ask sets aside once", () => {
  ask("r"); ask("r");
  check();
  done("r"); check();
});

test("a late copy of an ask the gateway gave up on is refused", () => {
  send([{ type: "close", id: "ghost", outcome: { free: true } }]);
  expect(why(ask("ghost"))).toBe("closed");
});

test("a provider failure costs nothing", () => {
  ask("r"); send([{ type: "close", id: "r", outcome: { free: true } }]);
  expect(ledger.view("a").five.used).toBe(0);
  check();
});

test("a real count replaces an estimate, and never the other way round", () => {
  run("known");
  ask("r"); send([{ type: "close", id: "r", outcome: { lost: { seenChars: 80 } } }]);
  expect(ledger.view("a").five.used).toBe(REPLY + 900 * 10 + 20 * 50);
  done("r"); send([{ type: "close", id: "r", outcome: { lost: { seenChars: 80 } } }]);
  expect(ledger.view("a").five.used).toBe(2 * REPLY);
  check();
});

test("no answer at all costs nothing, unless the provider later says it did the work", () => {
  run("known"); ask("r");
  send([{ type: "close", id: "r", outcome: { lost: { seenChars: 0, noAnswer: true } } }]);
  expect(ledger.view("a").five.used).toBe(REPLY);
  done("r");
  expect(ledger.view("a").five.used).toBe(2 * REPLY);
  check();
});

test("cached input costs a tenth", () => {
  ask("r"); done("r", { input: 1000, cached: 900, output: 0 });
  expect(ledger.view("a").five.used).toBe(100 * 10 + 900);
});

test("a gateway spends its allowance alone and nothing is counted twice", () => {
  ledger = new Ledger(":memory:", [{ id: "a", devices: { laptop: "a1" }, five: 100 * REPLY, week: 200 * REPLY }], () => now);
  run("first");
  const [grant] = send([], [], ["a"]).grants;
  expect(grant.add).toBe(5 * REPLY);
  check();
  const open = (id: string): GatewayEvent => ({ type: "open", id, sub: "a", device: "laptop", model: "fake-model", bytes: 9000, hold: REPLY, five: grant.five, week: grant.week, at: now });
  const close = (id: string): GatewayEvent => ({ type: "close", id, outcome: { usage } });
  const news = [open("o1"), close("o1"), open("o2")];
  send(news, [{ sub: "a", units: 3 * REPLY, five: grant.five }]);
  check();
  // The answer was lost, so the gateway sends the same news again.
  send([...news, close("o2")], [{ sub: "a", units: 3 * REPLY, five: grant.five }]);
  expect(ledger.view("a").five.used).toBe(3 * REPLY);
  check();
});

test("old news that arrives late cannot free an allowance", () => {
  run("first");
  const [grant] = send([], [], ["a"]).grants;
  expect(grant.add).toBe(REPLY);
  expect(ledger.sync({ gateway: "g1", seq: 1, events: [], allowances: [], active: [] }).stale).toBe(true);
  check();
  expect((ledger.db.query("SELECT units FROM allowances").get() as any).units).toBe(REPLY);
});

test("a live gateway gives its allowance back when someone needs it", () => {
  run("r0");
  const [grant] = send([], [], ["a"]).grants;
  for (let i = 1; i < 4; i++) expect(run(`r${i}`)).toBe("ok");
  // run() reports no allowance, so set one again for the last part.
  const again = send([], [{ sub: "a", units: 0, five: grant.five }], ["a"]).grants[0];
  expect(again.keep).toBe(0);
  expect(run("r4")).toBe("ok");
  expect(why(ask("r5"))).toBe("limit");
});

test("a dead gateway locks only its own allowance", () => {
  run("r0");
  send([], [], ["a"]);
  expect((ledger.db.query("SELECT units FROM allowances").get() as any).units).toBe(REPLY);
  now += GATEWAY_DEAD_MS + 1;
  for (let i = 1; i < 4; i++) {
    expect(why(ask(`r${i}`, "a1", "g2"))).toBe("ok");
    ledger.sync({ gateway: "g2", seq: i, events: [{ type: "close", id: `r${i}`, outcome: { usage } }], allowances: [], active: [] });
  }
  expect(why(ask("r4", "a1", "g2"))).toBe("locked");
  check();
  send([]);
  expect(why(ask("r5", "a1", "g2"))).toBe("ok");
});

/// The same as run(), on another gateway.
const run2 = (id: string) => {
  const answer = why(ask(id, "a2", "g2"));
  if (answer === "ok") ledger.sync({ gateway: "g2", seq: ++seq2, events: [{ type: "close", id, outcome: { usage } }], allowances: [], active: [] });
  return answer;
};

test("a gateway that is only cut off keeps its room, so nobody spends it twice", () => {
  run("known"); ask("long");
  now += GATEWAY_DEAD_MS + 1; ledger.tidy();
  for (const id of ["r1", "r2", "r3"]) expect(run2(id)).toBe("ok");
  expect(run2("r4")).toBe("locked");
  done("long");
  expect(ledger.view("a").five.used).toBe(5 * REPLY);
  check();
});

test("a gateway that never comes back is charged an estimate after the window, and a real count still wins", () => {
  run("known"); ask("r");
  now += windows.five.ms; ledger.tidy();
  expect(ledger.view("a").week.used).toBe(REPLY + 900 * 10);
  done("r");
  expect(ledger.view("a").week.used).toBe(2 * REPLY);
  // The estimate is still on record, so the difference can be explained.
  expect(ledger.db.query("SELECT units, guess, lost FROM requests WHERE id = 'r'").get()).toEqual({ units: REPLY, guess: 900 * 10, lost: 0 });
  check();
});

test("an allowance does not leave a hold behind when its window ends", () => {
  run("r0");
  const [old] = send([], [], ["a"]).grants;
  expect(old.add).toBe(REPLY);
  now += windows.five.ms;
  run2("r1");
  // The gateway still talks about the old window. It is told to let go, and only then gets a new allowance.
  const [told] = send([], [{ sub: "a", units: REPLY, five: old.five }], ["a"]).grants;
  expect([told.add, told.keep]).toEqual([0, 0]);
  check();
  const [fresh] = send([], [{ sub: "a", units: 0, five: told.five }], ["a"]).grants;
  expect(fresh.add).toBe(REPLY);
  check();
  send([]); check();
  expect(ledger.view("a").week.used).toBe(2 * REPLY);
});

test("an allowance is counted in the new week too", () => {
  ledger = new Ledger(":memory:", [{ id: "a", devices: { laptop: "a1", desktop: "a2" }, five: 20 * REPLY, week: 20 * REPLY }], () => now);
  run2("w1");
  now += windows.week.ms - 1000;
  run2("f2");
  const [old] = send([], [], ["a"]).grants;
  expect(old.add).toBe(REPLY);
  now += 1000;
  // A short reply, because a new week knows nothing yet about this subscriber's sizes.
  expect(ledger.reserve({ id: "w2", key: key("a2"), gateway: "g2", model: "fake-model", bytes: 900, maxTokens: 100 }).ok).toBe(true);
  ledger.sync({ gateway: "g2", seq: ++seq2, events: [{ type: "close", id: "w2", outcome: { usage } }], allowances: [], active: [] });
  const [told] = send([], [{ sub: "a", units: REPLY, five: old.five }], ["a"]).grants;
  expect(told.five).toBe(old.five);
  expect(told.keep).toBe(0);
  check();
  const [fresh] = send([], [{ sub: "a", units: 0, five: told.five }], ["a"]).grants;
  expect(fresh.add).toBe(REPLY);
  check();
});

test("a clock that jumps back changes nothing", () => {
  run("r0");
  const before = ledger.view("a").five.resetsAt;
  now -= 3600_000;
  run("r1");
  expect(ledger.view("a").five.resetsAt).toBe(before);
});

test("an unknown key gets nothing", () => {
  expect(why(ask("r", "stolen"))).toBe("key");
});

test("one huge message at the very end is refused, and a normal one still fits", () => {
  for (let i = 0; i < 4; i++) run(`r${i}`);
  const big = (id: string, bytes: number) => ledger.reserve({ id, key: key("a1"), gateway: "g1", model: "fake-model", bytes, maxTokens: 8192 });
  const no = big("huge", 9000 * 3) as Extract<Answer, { why: "big" }>;
  expect([no.why, no.kinds, no.continueAt]).toEqual(["big", ["five"], now + windows.five.ms]);
  // Bigger than the whole limit: no time would make it fit, so none is promised.
  const never = big("never", 9000 * 10) as Extract<Answer, { why: "big" }>;
  expect([never.why, never.continueAt]).toEqual(["big", null]);
  expect(ledger.view("a").five.running).toBe(0);
  expect(run("normal")).toBe("ok");
  expect(ledger.view("a").five.used).toBe(5 * REPLY);
  check();
});

test("the last reply may only be as long as what is left, and a repeated ask hears the same length", () => {
  for (let i = 0; i < 3; i++) run(`r${i}`);
  ask("longer"); done("longer", { input: 900, cached: 0, output: 120 });
  // 13,000 tenths are left. The message takes 9,000, so 80 tokens of reply fit.
  expect(ask("last")).toMatchObject({ ok: true, maxTokens: 80 });
  expect(ask("last")).toMatchObject({ ok: true, maxTokens: 80 });
  done("last", { input: 900, cached: 0, output: 80 });
  expect(ledger.view("a").five.used).toBe(5 * REPLY);
});

test("the first message of a week is not refused on a guess, but its reply is still cut", () => {
  expect(ledger.reserve({ id: "first", key: key("a1"), gateway: "g1", model: "fake-model", bytes: 1_000_000, maxTokens: 8192 })).toMatchObject({ ok: true, maxTokens: 50 });
});

test("someone who always asks for the longest reply never passes the limit", () => {
  run("known");
  let answer: Answer, i = 0;
  do {
    // Sizes jump around, and every reply runs to the last token it is allowed.
    const bytes = 1000 + ((i * 7919) % 30_000);
    answer = ledger.reserve({ id: `c${i}`, key: key("a1"), gateway: "g1", model: "fake-model", bytes, maxTokens: i % 3 ? 100 : 8192 });
    if (answer.ok) done(`c${i}`, { input: Math.round(bytes / 10), cached: 0, output: answer.maxTokens });
    expect(ledger.view("a").five.used).toBeLessThanOrEqual(5 * REPLY);
    check();
  } while (++i < 50);
  expect(ledger.view("a").five.used).toBeGreaterThan(4 * REPLY);
});
