// The ledger: the one place that knows what each subscriber has used and what is set aside.
// Every public method is a single database transaction.
import { Database } from "bun:sqlite";
import {
  ALLOWANCE_SHARE, DEFAULT_MAX_TOKENS, GATEWAY_DEAD_MS, KINDS, MAX_OPEN, SHORTEST_REPLY, cost, expectedCost, longestReply, windows,
  type Kind, type Shape, type Usage,
} from "./config";
import { together } from "./together";

export type Subscriber = { id: string; devices: Record<string, string>; five?: number; week?: number };
export type Ask = { id: string; key: string; gateway: string; model: string; bytes: number; maxTokens: number };
/// How a request ended: a count from the provider, nothing to charge, or a count that was lost.
export type Outcome = { usage: Usage } | { free: true } | { lost: { seenChars: number; noAnswer?: true } };
export type GatewayEvent =
  | { type: "open"; id: string; sub: string; device: string; model: string; bytes: number; hold: number; five: number; week: number; at: number }
  | { type: "close"; id: string; outcome: Outcome };
export type Answer =
  | { ok: true; sub: string; device: string; maxTokens: number }
  | { ok: false; why: "key" | "closed" | "busy" }
  | { ok: false; why: "limit" | "locked"; kinds: Kind[]; continueAt: number; view: View }
  /// The message alone needs more than what is left. No time is given when it is bigger than the whole limit.
  | { ok: false; why: "big"; kinds: Kind[]; continueAt: number | null; view: View };
/// `running` is what the requests now running have set aside.
export type View = Record<Kind, { limit: number; used: number; running: number; resetsAt: number | null }> & { continueAt: number | null; at: number };
export type SyncAsk = { gateway: string; seq: number; events: GatewayEvent[]; allowances?: { sub: string; units: number; five: number }[]; active: string[] };
export type Grant = { sub: string; five: number; week: number; add: number; keep: number; endsInMs: number; shapes: Record<string, Shape>; view: View };

type Win = { id: number; sub: string; kind: Kind; starts: number; ends: number; used: number; held: number };
type Row = { id: string; sub: string; model: string; bytes: number; state: "open" | "closed"; hold: number; units: number; lost: number; five: number; week: number };

const hash = (key: string) => new Bun.CryptoHasher("sha256").update(key).digest("hex");

export class Ledger {
  db: Database;
  private subs = new Map<string, Subscriber>();
  private keys = new Map<string, { sub: string; device: string }>();
  private seen = new Map<string, number>();
  private wanted = new Map<string, number>();
  private last = 0;

  constructor(path: string, subscribers: Subscriber[], private clock: () => number = Date.now) {
    for (const sub of subscribers) {
      this.subs.set(sub.id, sub);
      for (const [device, key] of Object.entries(sub.devices)) this.keys.set(hash(key), { sub: sub.id, device });
    }
    this.db = new Database(path, { create: true });
    this.db.exec(`
      PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS windows (id INTEGER PRIMARY KEY, sub TEXT, kind TEXT, starts INTEGER, ends INTEGER, used INTEGER DEFAULT 0, held INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS windows_now ON windows (sub, kind, ends);
      CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, sub TEXT, device TEXT, gateway TEXT, model TEXT, bytes INTEGER, max_tokens INTEGER, state TEXT, hold INTEGER,
        units INTEGER DEFAULT 0, input INTEGER, cached INTEGER, output INTEGER, lost INTEGER DEFAULT 0, guess INTEGER, five INTEGER, week INTEGER, opened INTEGER, closed INTEGER);
      CREATE INDEX IF NOT EXISTS requests_open ON requests (sub, gateway) WHERE state = 'open';
      CREATE TABLE IF NOT EXISTS allowances (sub TEXT, gateway TEXT, units INTEGER, five INTEGER, week INTEGER, PRIMARY KEY (sub, gateway));
      CREATE TABLE IF NOT EXISTS gateways (id TEXT PRIMARY KEY, seq INTEGER);
      CREATE TABLE IF NOT EXISTS shapes (week INTEGER, model TEXT, per_byte REAL, output INTEGER, cost INTEGER, sum_input INTEGER, sum_cached INTEGER, sum_bytes INTEGER, PRIMARY KEY (week, model));
    `);
    // After a restart every gateway gets a fresh chance to report before it is called dead.
    for (const { id } of this.db.query("SELECT id FROM gateways").all() as { id: string }[]) this.seen.set(id, this.now());
  }

  /// The ledger's clock is the only clock, and it never runs backwards.
  private now(): number {
    this.last = Math.max(this.last, this.clock());
    return this.last;
  }

  private limit(sub: string, kind: Kind): number {
    return this.subs.get(sub)?.[kind] ?? windows[kind].limit;
  }

  private current(sub: string, kind: Kind): Win | null {
    return this.db.query("SELECT * FROM windows WHERE sub = ? AND kind = ? AND ends > ? ORDER BY ends DESC LIMIT 1").get(sub, kind, this.now()) as Win | null;
  }

  private start(sub: string, kind: Kind): Win {
    const now = this.now();
    return this.db.query("INSERT INTO windows (sub, kind, starts, ends) VALUES (?, ?, ?, ?) RETURNING *").get(sub, kind, now, now + windows[kind].ms) as Win;
  }

  private move(ids: number[], used: number, held: number) {
    for (const id of ids) this.db.query("UPDATE windows SET used = used + ?, held = held + ? WHERE id = ?").run(used, held, id);
  }

  private shapes(week: number | undefined): Record<string, Shape> {
    const rows = this.db.query("SELECT model, per_byte, output FROM shapes WHERE week = ?").all(week ?? -1) as { model: string; per_byte: number; output: number }[];
    return Object.fromEntries(rows.map((row) => [row.model, { inputPerByte: row.per_byte, output: row.output }]));
  }

  private dead(gateway: string): boolean {
    return this.now() - (this.seen.get(gateway) ?? 0) > GATEWAY_DEAD_MS;
  }

  /// What a subscriber sees.
  view(sub: string): View {
    const view = { continueAt: null, at: this.now() } as View;
    for (const kind of KINDS) {
      const win = this.current(sub, kind);
      const limit = this.limit(sub, kind);
      const { running } = this.db.query(`SELECT coalesce(sum(hold), 0) AS running FROM requests WHERE state = 'open' AND sub = ? AND ${kind} = ?`).get(sub, win?.id ?? -1) as { running: number };
      view[kind] = { limit, used: win?.used ?? 0, running, resetsAt: win?.ends ?? null };
      if (win && win.used >= limit) view.continueAt = Math.max(view.continueAt ?? 0, win.ends);
    }
    return view;
  }

  viewByKey(key: string): View | null {
    const who = this.keys.get(key);
    return who ? this.view(who.sub) : null;
  }

  /// Asks to run one request. A yes has set its expected cost aside in both windows, and says how long the reply may be.
  reserve = (ask: Ask): Answer => this.db.transaction((): Answer => {
    const who = this.keys.get(ask.key);
    if (!who) return { ok: false, why: "key" };
    const { sub, device } = who;
    // A repeated ask, after a lost answer, gets the same answer and no second hold.
    const known = this.db.query("SELECT state, max_tokens FROM requests WHERE id = ?").get(ask.id) as { state: string; max_tokens: number } | null;
    if (known) return known.state === "open" ? { ok: true, sub, device, maxTokens: known.max_tokens } : { ok: false, why: "closed" };

    const now = this.now();
    this.seen.set(ask.gateway, now);
    const wins = KINDS.map((kind) => ({ kind, win: this.current(sub, kind), limit: this.limit(sub, kind) }));
    const spent = wins.filter(({ win, limit }) => win && win.used >= limit);
    if (spent.length) return { ok: false, why: "limit", kinds: spent.map((w) => w.kind), continueAt: Math.max(...spent.map((w) => w.win!.ends)), view: this.view(sub) };

    // One last huge message must not slip through. If it cannot fit even when nothing else runs, waiting is no use.
    // Before the week's first reply we do not know this subscriber's sizes, so we do not refuse on a guess.
    const week = wins[1].win;
    const { known: sized, usage: message } = this.typical(week?.id, ask.model, ask.bytes);
    const shortest = Math.min(ask.maxTokens, SHORTEST_REPLY);
    const needs = cost(ask.model, { ...message, output: shortest });
    const tight = wins.filter(({ win, limit }) => needs > limit - (win?.used ?? 0));
    if (sized && tight.length) {
      const never = tight.some(({ limit }) => needs > limit);
      return { ok: false, why: "big", kinds: tight.map((w) => w.kind), continueAt: never ? null : Math.max(...tight.map((w) => w.win!.ends)), view: this.view(sub) };
    }

    type Aside = { gateway: string; units: number; five: number; week: number };
    const open = this.db.query("SELECT gateway, hold AS units, five, week FROM requests WHERE sub = ? AND state = 'open'").all(sub) as Aside[];
    if (open.filter((row) => !this.dead(row.gateway)).length >= MAX_OPEN) return { ok: false, why: "busy" };
    const allowances = this.db.query("SELECT gateway, units, five, week FROM allowances WHERE sub = ? AND units > 0").all(sub) as Aside[];
    const aside = [...open, ...allowances];

    const expected = expectedCost(ask.model, ask.bytes, ask.maxTokens, this.shapes(week?.id)[ask.model]);
    const free = Math.min(...wins.map(({ win, limit }) => limit - (win?.used ?? 0) - (win?.held ?? 0)));
    // What a silent gateway holds cannot be freed, because it may be spending it right now. It must not block the rest.
    const blocked = wins.filter(({ kind, win, limit }) => {
      if (!win || win.used + win.held + expected <= limit) return false;
      const stuck = aside.filter((a) => a[kind] === win.id && this.dead(a.gateway)).reduce((sum, a) => sum + a.units, 0);
      return win.held > stuck || win.used + win.held + (sized ? needs : 1) > limit;
    });
    if (blocked.length) {
      // Ask live gateways to give back what they keep for an outage.
      if (allowances.length) this.wanted.set(sub, now);
      if (aside.some((a) => !this.dead(a.gateway))) return { ok: false, why: "busy" };
      return { ok: false, why: "locked", kinds: blocked.map((w) => w.kind), continueAt: Math.max(...blocked.map((w) => w.win!.ends)), view: this.view(sub) };
    }

    const five = (wins[0].win ?? this.start(sub, "five")).id;
    const weekId = (week ?? this.start(sub, "week")).id;
    const hold = Math.min(expected, free);
    // No reply may be longer than what is left when it starts.
    const maxTokens = Math.max(shortest, Math.min(ask.maxTokens, longestReply(ask.model, free, cost(ask.model, message))));
    this.db.query("INSERT INTO requests (id, sub, device, gateway, model, bytes, max_tokens, state, hold, five, week, opened) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)")
      .run(ask.id, sub, device, ask.gateway, ask.model, ask.bytes, maxTokens, hold, five, weekId, now);
    this.move([five, weekId], 0, hold);
    return { ok: true, sub, device, maxTokens };
  }).immediate();

  /// Takes a gateway's news, in order, and tells it what it may keep for an outage.
  /// News without `allowances` is only about requests, and leaves every allowance as it is.
  sync = (ask: SyncAsk): { stale: boolean; grants: Grant[] } => this.db.transaction(() => {
    const gateway = this.db.query("SELECT seq FROM gateways WHERE id = ?").get(ask.gateway) as { seq: number } | null;
    if (gateway && ask.seq <= gateway.seq) return { stale: true, grants: [] };
    this.db.query("INSERT INTO gateways (id, seq) VALUES (?1, ?2) ON CONFLICT (id) DO UPDATE SET seq = ?2").run(ask.gateway, ask.seq);
    this.seen.set(ask.gateway, this.now());

    for (const event of ask.events) {
      if (event.type === "open") this.openFromAllowance(event, ask.gateway);
      else this.close(event.id, event.outcome, ask.gateway);
    }

    if (!ask.allowances) return { stale: false, grants: [] };

    // Free only what the gateway itself says it no longer holds.
    const said = new Map(ask.allowances.map((a) => [`${a.sub} ${a.five}`, a.units]));
    const rows = this.db.query("SELECT sub, units, five, week FROM allowances WHERE gateway = ?").all(ask.gateway) as { sub: string; units: number; five: number; week: number }[];
    for (const row of rows) {
      this.setAllowance(ask.gateway, row, Math.min(row.units, Math.max(0, said.get(`${row.sub} ${row.five}`) ?? 0)));
    }
    return { stale: false, grants: ask.active.flatMap((sub) => this.grant(ask.gateway, sub)) };
  }).immediate();

  private setAllowance(gateway: string, row: { sub: string; units: number; five: number; week: number }, units: number) {
    if (units !== row.units) this.move([row.five, row.week], 0, units - row.units);
    if (units === 0) this.db.query("DELETE FROM allowances WHERE sub = ? AND gateway = ?").run(row.sub, gateway);
    else this.db.query("INSERT INTO allowances (sub, gateway, units, five, week) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (sub, gateway) DO UPDATE SET units = ?3, five = ?4, week = ?5")
      .run(row.sub, gateway, units, row.five, row.week);
  }

  private grant(gateway: string, sub: string): Grant[] {
    const five = this.current(sub, "five");
    const week = this.current(sub, "week");
    if (!five || !week) return [];
    const row = this.db.query("SELECT units, five, week FROM allowances WHERE sub = ? AND gateway = ?").get(sub, gateway) as { units: number; five: number; week: number } | null;
    const rest = { sub, five: five.id, week: week.id, endsInMs: Math.min(five.ends, week.ends) - this.now(), shapes: this.shapes(week.id), view: this.view(sub) };
    // An allowance from an older window must first come back. The gateway's next message says it has.
    if (row && (row.five !== five.id || row.week !== week.id)) return [{ ...rest, add: 0, keep: 0 }];
    const mine = row?.units ?? 0;
    const free = mine + Math.min(this.limit(sub, "five") - five.used - five.held, this.limit(sub, "week") - week.used - week.held);
    const { biggest } = this.db.query("SELECT max(cost) AS biggest FROM shapes WHERE week = ?").get(week.id) as { biggest: number | null };
    // Enough for at least one request, but never more than a quarter of what is free.
    let keep = Math.min(Math.max(Math.floor(this.limit(sub, "five") * ALLOWANCE_SHARE), biggest ?? Infinity), Math.floor(free / 4));
    if (biggest === null || keep < biggest || this.now() - (this.wanted.get(sub) ?? -Infinity) < 30_000) keep = 0;
    const add = Math.max(0, keep - mine);
    if (add) this.setAllowance(gateway, { sub, units: mine, five: five.id, week: week.id }, mine + add);
    return [{ ...rest, add, keep }];
  }

  /// A request the gateway started from its allowance while it could not reach us.
  private openFromAllowance(event: Extract<GatewayEvent, { type: "open" }>, gateway: string) {
    if (this.db.query("SELECT 1 FROM requests WHERE id = ?").get(event.id)) return;
    const row = this.db.query("SELECT sub, units, five, week FROM allowances WHERE sub = ? AND gateway = ? AND five = ?").get(event.sub, gateway, event.five) as { sub: string; units: number; five: number; week: number } | null;
    if (row) this.setAllowance(gateway, row, row.units - Math.min(row.units, event.hold));
    this.db.query("INSERT INTO requests (id, sub, device, gateway, model, bytes, state, hold, five, week, opened) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)")
      .run(event.id, event.sub, event.device, gateway, event.model, event.bytes, event.hold, event.five, event.week, event.at);
    this.move([event.five, event.week], 0, event.hold);
  }

  /// Ends a request once. Only a real count may replace an estimate; nothing replaces a real count.
  private close(id: string, outcome: Outcome, gateway: string) {
    const row = this.db.query("SELECT * FROM requests WHERE id = ?").get(id) as Row | null;
    if (!row) {
      // The gateway gave up on an ask we never saw. Remember it, so a late copy of the ask is refused.
      if (!("free" in outcome)) throw new Error(`no request ${id}`);
      this.db.query("INSERT INTO requests (id, gateway, state, closed) VALUES (?, ?, 'closed', ?)").run(id, gateway, this.now());
      return;
    }
    if (row.state === "closed" && (!row.lost || ("lost" in outcome && !outcome.lost.seenChars))) return;

    const usage = "usage" in outcome ? outcome.usage : "free" in outcome ? { input: 0, cached: 0, output: 0 } : this.guess(row, outcome.lost);
    const units = cost(row.model, usage);
    this.move([row.five, row.week], units - row.units, row.state === "open" ? -row.hold : 0);
    // An estimate is remembered even after the real count replaces it, so any gap between them can be explained.
    this.db.query("UPDATE requests SET state = 'closed', units = ?, input = ?, cached = ?, output = ?, lost = ?, guess = coalesce(?, guess), closed = ? WHERE id = ?")
      .run(units, usage.input, usage.cached, usage.output, "lost" in outcome ? 1 : 0, "lost" in outcome ? units : null, this.now(), id);
    if ("usage" in outcome) {
      this.db.query(`INSERT INTO shapes (week, model, per_byte, output, cost, sum_input, sum_cached, sum_bytes) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        ON CONFLICT (week, model) DO UPDATE SET per_byte = max(per_byte, ?3), output = max(output, ?4), cost = max(cost, ?5), sum_input = sum_input + ?6, sum_cached = sum_cached + ?7, sum_bytes = sum_bytes + ?8`)
        .run(row.week, row.model, usage.input / Math.max(1, row.bytes), usage.output, units, usage.input, usage.cached, row.bytes);
    }
  }

  /// Our best guess when the provider's count was lost: this week's average input for its size, and the text we saw.
  /// When no answer came at all, the subscriber pays nothing unless the provider later says otherwise.
  private guess(row: Row, { seenChars, noAnswer }: { seenChars: number; noAnswer?: true }): Usage {
    if (noAnswer) return { input: 0, cached: 0, output: 0 };
    return { ...this.typical(row.week, row.model, row.bytes).usage, output: Math.min(DEFAULT_MAX_TOKENS, Math.ceil(seenChars / 4)) };
  }

  /// What a message of this size usually costs this subscriber, going by this week's average.
  private typical(week: number | undefined, model: string, bytes: number): { known: boolean; usage: Usage } {
    const past = this.db.query("SELECT sum_input, sum_cached, sum_bytes FROM shapes WHERE week = ? AND model = ?").get(week ?? -1, model) as { sum_input: number; sum_cached: number; sum_bytes: number } | null;
    const input = Math.round(bytes * (past?.sum_bytes ? past.sum_input / past.sum_bytes : 1 / 4));
    const cached = past?.sum_input ? Math.floor((input * past.sum_cached) / past.sum_input) : 0;
    return { known: past !== null, usage: { input, cached, output: 0 } };
  }

  /// Requests on a gateway that never came back get an estimate, but only once their 5 hour window is over.
  /// Until then the gateway may just be cut off and still working, so their hold must stay.
  tidy = () => this.db.transaction(() => {
    const rows = this.db.query("SELECT r.id, r.gateway FROM requests r JOIN windows w ON w.id = r.five WHERE r.state = 'open' AND w.ends <= ?").all(this.now()) as { id: string; gateway: string }[];
    for (const { id, gateway } of rows) if (this.dead(gateway)) this.close(id, { lost: { seenChars: 0 } }, gateway);
  }).immediate();
}

if (import.meta.main) {
  const subscribers = await Bun.file(process.env.SUBSCRIBERS ?? `${import.meta.dir}/../dev/subscribers.json`).json();
  const ledger = new Ledger(process.env.LEDGER_DB ?? "ledger.db", subscribers);
  const secret = process.env.LEDGER_KEY;
  if (!secret) throw new Error("LEDGER_KEY is missing. Start everything with: bun limits/start.ts");
  setInterval(ledger.tidy, 1000);
  const saved = together(ledger.db);
  const port = Number(process.env.LEDGER_PORT ?? 4160);
  Bun.serve({
    hostname: "127.0.0.1", port,
    async fetch(request) {
      if (request.headers.get("x-ledger-key") !== secret) return new Response("no", { status: 401 });
      const body = await request.json();
      switch (new URL(request.url).pathname) {
        case "/reserve": return Response.json(await saved(() => ledger.reserve(body)));
        case "/sync": return Response.json(await saved(() => ledger.sync(body)));
        case "/view": return Response.json(ledger.viewByKey(body.key));
        default: return new Response("not found", { status: 404 });
      }
    },
  });
  console.log(`ledger ready on ${port}`);
}
