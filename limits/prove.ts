// The crash test. It runs real processes, kills them on purpose, and then checks every request.
//   bun limits/prove.ts                 the provider can be asked again for a lost count
//   LOOKUP=0 bun limits/prove.ts        it cannot, like the starter's fake provider
import { Database } from "bun:sqlite";
import { mkdtempSync, openSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { connect, createServer as createWire, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { compare, TARGET, type Charged, type Truth } from "./check";
import { TENTHS, cost, type Usage } from "./config";

const REQUESTS = Number(process.env.REQUESTS ?? 6000);
const SESSIONS = Number(process.env.SESSIONS ?? 60);
const LOOKUP = process.env.LOOKUP !== "0";
const CHAOS = process.env.CHAOS !== "0";
let state = Number(process.env.SEED ?? 1);
const random = () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296; };
const between = (low: number, high: number) => Math.floor(low + random() * (high - low + 1));

const dir = mkdtempSync(`${tmpdir()}/limits-`);
const log = openSync(`${dir}/log.txt`, "a");
const secret = crypto.randomUUID();

// ---------- a provider that keeps its own private record ----------
const truth: Truth = new Map();
const ended = new Set<string>();
const seen = { finished: 0, refused: 0, broken: 0, countless: 0, cut: 0 };
const words = "the quick brown fox jumps over the lazy dog again ".split(" ");
const provider = createServer(async (request, response) => {
  const path = request.url ?? "";
  const json = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const count = (u: Usage) => ({ prompt_tokens: u.input, completion_tokens: u.output, prompt_tokens_details: { cached_tokens: u.cached } });
  if (path.startsWith("/usage/")) {
    const id = path.slice(7);
    return ended.has(id) ? json(200, { usage: count(truth.get(id) ?? { input: 0, cached: 0, output: 0 }) }) : json(404, {});
  }
  const id = String(request.headers["x-request-id"]);
  let text = "";
  for await (const chunk of request) text += chunk;
  const bytes = text.length, asked = JSON.parse(text);
  const fate = CHAOS ? random() : 1;
  if (fate < 0.03) { seen.refused++; ended.add(id); return json(503, { error: { message: "overloaded" } }); }
  const input = Math.round((bytes / 4) * (0.9 + random() * 0.2));
  const usage = { sub: String(asked.user), input, cached: random() < 0.5 ? Math.floor(input * random()) : 0, output: 0 };
  const length = Math.min(between(5, 60), asked.max_tokens), breakAt = fate < 0.035 ? between(1, length) : Infinity, countless = fate >= 0.035 && fate < 0.04;
  truth.set(id, usage);
  // Some replies come in one piece. The starter's provider streams even then, so half of those do too.
  const streams = asked.stream || random() < 0.5;
  if (streams) response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (body: unknown) => { if (streams) response.write(`data: ${JSON.stringify(body)}\n\n`); };
  for (let i = 0; i < length; i++) {
    await Bun.sleep(between(2, 25));
    if (response.destroyed) { seen.cut++; ended.add(id); return; }
    if (i === breakAt) { seen.broken++; ended.add(id); response.destroy(); return; }
    usage.output++;
    send({ id, choices: [{ index: 0, delta: { content: `${words[i % 10]} ` } }] });
  }
  ended.add(id);
  if (countless) seen.countless++; else seen.finished++;
  if (!streams) return json(200, { id, choices: [{ message: { content: "words" } }], ...(!countless && { usage: count(usage) }) });
  if (!countless) send({ id, choices: [], usage: count(usage) });
  response.end("data: [DONE]\n\n");
});
await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready));
const providerPort = (provider.address() as { port: number }).port;

// ---------- the real system ----------
const base = 20_000 + between(0, 10_000);
// Half the subscribers have plenty of room. The other half run out, so we can test the stop.
const subscribers = Array.from({ length: 20 }, (_, i) => ({
  id: `sub-${i}`, devices: { one: `key-${i}-one`, two: `key-${i}-two` }, five: i < 10 ? 1e12 : 60_000 * TENTHS, week: i < 10 ? 1e12 : 90_000 * TENTHS,
}));
await Bun.write(`${dir}/subscribers.json`, JSON.stringify(subscribers));
const shared = { ...process.env, LEDGER_KEY: secret, PROVIDER_URL: `http://127.0.0.1:${providerPort}/v1`, GATEWAY_DEAD_MS: "4000", WAIT_MS: "5000", FIVE_HOUR_MS: process.env.FIVE_HOUR_MS ?? "15000", PROVIDER_LOOKUP_URL: LOOKUP ? `http://127.0.0.1:${providerPort}/usage/{id}` : "" };
const gateways = [1, 2, 3].map((n) => ({ name: `gateway-${n}`, port: base + n }));

// Each gateway reaches the ledger through its own wire. "cut" drops everything. "mute" delivers the
// question and loses the answer, which is the hardest case for counting exactly once.
type Wire = { mode: "fine" | "cut" | "mute"; port: number; sockets: Set<Socket> };
async function wire(): Promise<Wire> {
  const self: Wire = { mode: "fine", port: 0, sockets: new Set() };
  const server = createWire((near) => {
    if (self.mode === "cut") return void near.destroy();
    const far = connect(base, "127.0.0.1");
    for (const socket of [near, far]) { self.sockets.add(socket); socket.on("error", () => {}); socket.on("close", () => { self.sockets.delete(socket); near.destroy(); far.destroy(); }); }
    near.on("data", (data) => { if (self.mode !== "cut") far.write(data); });
    far.on("data", (data) => { if (self.mode === "fine") near.write(data); });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  self.port = (server.address() as { port: number }).port;
  return self;
}
const wires: Record<string, Wire> = {};
for (const { name } of gateways) wires[name] = await wire();
const parts: Record<string, { file: string; env: Record<string, string> }> = {
  ledger: { file: "ledger.ts", env: { LEDGER_DB: `${dir}/ledger.db`, LEDGER_PORT: String(base), SUBSCRIBERS: `${dir}/subscribers.json` } },
  ...Object.fromEntries(gateways.map(({ name, port }) => [name, { file: "gateway.ts", env: { GATEWAY: name, GATEWAY_PORT: String(port), GATEWAY_DB: `${dir}/${name}.db`, LEDGER_URL: `http://127.0.0.1:${wires[name].port}` } }])),
};
const running = new Map<string, Bun.Subprocess>();
const start = (name: string) => running.set(name, Bun.spawn([process.execPath, `${import.meta.dir}/${parts[name].file}`], { env: { ...shared, ...parts[name].env }, stdout: log, stderr: log }));
const kills: Record<string, number> = {};
const kill = async (name: string) => { count(`${name} killed`); running.get(name)!.kill("SIGKILL"); await running.get(name)!.exited; };
const health = async (port: number) => { try { return await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })).json() as any; } catch { return null; } };
const waitFor = async (what: string, ready: () => Promise<boolean>, ms = 60_000) => {
  const until = Date.now() + ms;
  while (!(await ready())) { if (Date.now() > until) throw new Error(`Waited too long for: ${what}. The log is ${dir}/log.txt`); await Bun.sleep(100); }
};
process.on("exit", () => { for (const child of running.values()) child.kill("SIGKILL"); });
start("ledger"); await Bun.sleep(500);
for (const { name } of gateways) start(name);
await waitFor("the gateways", async () => (await Promise.all(gateways.map((g) => health(g.port)))).every((h) => h?.ledgerUp));

// ---------- many sessions ----------
const said: Record<string, number> = {};
let ledgerDown = false, sent = 0, servedInOutage = 0;
async function session() {
  while (sent < REQUESTS) {
    sent++;
    const sub = between(0, 19), port = gateways[between(0, 2)].port, leave = CHAOS && random() < 0.1;
    const body = JSON.stringify({ model: "fake-model", user: `sub-${sub}`, stream: random() < 0.8, max_tokens: 8192, messages: [{ role: "user", content: "x".repeat(between(400, 12_000)) }] });
    const away = new AbortController();
    if (leave) setTimeout(() => away.abort(), between(5, 600));
    let result = "no answer";
    const down = ledgerDown;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body, signal: away.signal, headers: { authorization: `Bearer key-${sub}-${random() < 0.5 ? "one" : "two"}` } });
      const text = await response.text();
      result = response.ok ? "served" : (JSON.parse(text).error.code ?? "provider error");
      if (response.ok && down && ledgerDown) servedInOutage++;
    } catch { result = leave ? "developer left" : "connection lost"; }
    said[result] = (said[result] ?? 0) + 1;
    if (result === "connection lost") await Bun.sleep(50);
  }
}
let over = false;
const count = (what: string) => { kills[what] = (kills[what] ?? 0) + 1; };
// Every run starts with one of each, so no run can pass without them.
const first = [0.1, 0.3, 0.5, 0.55, 0.9];
async function chaos() {
  while (!over || first.length) {
    await Bun.sleep(between(500, 2000));
    if (over && !first.length) break;
    const { name } = gateways[between(0, 2)], dice = first.shift() ?? random();
    if (dice < 0.25) {
      await kill("ledger"); ledgerDown = true;
      await Bun.sleep(between(500, 5000));
      start("ledger"); ledgerDown = false;
    } else if (dice < 0.35) {
      count("ledger frozen"); ledgerDown = true;
      running.get("ledger")!.kill("SIGSTOP");
      await Bun.sleep(between(500, 5000));
      running.get("ledger")!.kill("SIGCONT"); ledgerDown = false;
    } else if (dice < 0.6) {
      const mode = dice < 0.525 ? "cut" : "mute";
      count(`${name} ${mode}`); wires[name].mode = mode;
      if (mode === "cut") for (const socket of wires[name].sockets) socket.destroy();
      await Bun.sleep(between(500, 6000));
      wires[name].mode = "fine"; for (const socket of wires[name].sockets) socket.destroy();
    } else {
      await kill(name);
      await Bun.sleep(between(200, 6000));
      start(name);
    }
  }
}
const began = Date.now();
const trouble = CHAOS ? chaos() : Promise.resolve();
await Promise.all(Array.from({ length: SESSIONS }, session));
over = true; await trouble;

// Let everything settle, then stop it and read the files.
await waitFor("all news to reach the ledger", async () => (await Promise.all(gateways.map((g) => health(g.port)))).every((h) => h?.ledgerUp && !h.running && !h.unsent && !h.doubts));
await Bun.sleep(1500);
for (const child of running.values()) child.kill("SIGKILL");
await Promise.all([...running.values()].map((child) => child.exited));

const db = new Database(`${dir}/ledger.db`);
const rows = db.query("SELECT id, sub, five, week, coalesce(model, 'fake-model') AS model, units, lost FROM requests").all() as Charged[];
const open = (db.query("SELECT count(*) AS n FROM requests WHERE state = 'open'").get() as { n: number }).n;
const one = (sql: string) => (db.query(sql).get() as { n: number }).n;
// Totals must match their rows: what was used, and what is still set aside.
const drift = one(`SELECT count(*) AS n FROM windows w WHERE used != (SELECT coalesce(sum(units), 0) FROM requests r WHERE r.five = w.id OR r.week = w.id)
  OR held != (SELECT coalesce(sum(hold), 0) FROM requests r WHERE state = 'open' AND (r.five = w.id OR r.week = w.id)) + (SELECT coalesce(sum(units), 0) FROM allowances a WHERE a.five = w.id OR a.week = w.id)`);
const misplaced = one("SELECT count(*) AS n FROM requests r JOIN windows w ON w.id = r.five OR w.id = r.week WHERE w.sub != r.sub OR r.opened < w.starts - 5000 OR r.opened >= w.ends + 5000");
const report = compare(truth, rows);

// Someone may go over only by what their requests cost beyond their hold, or beyond the estimate that took its
// place, and in this test, where sizes are steady, never by more than one request. Anything more is a broken promise.
const biggest = Math.max(...[...truth.values()].map((usage) => cost("fake-model", usage)));
const wins = db.query("SELECT * FROM windows").all() as { id: number; sub: string; kind: "five" | "week"; used: number }[];
let most = 0, broken = 0;
for (const win of wins) {
  const past = win.used - subscribers.find((s) => s.id === win.sub)![win.kind];
  const unexpected = one(`SELECT coalesce(sum(max(0, units - coalesce(guess, hold))), 0) AS n FROM requests WHERE ${win.kind} = ${win.id}`);
  most = Math.max(most, past);
  if (past > unexpected || past > biggest) broken++;
}

const lost = rows.filter((row) => row.lost);
const percent = (n: number) => `${(Math.floor(n * 1e6) / 1e4).toFixed(4)}%`;
console.log(`
Ran ${sent} requests from 20 subscribers in ${Math.round((Date.now() - began) / 1000)} s. Seed ${process.env.SEED ?? 1}.
Broken on purpose: ${Object.entries(kills).map(([name, n]) => `${name} ${n}x`).join(", ") || "nothing"}
Provider: ${Object.entries(seen).map(([name, n]) => `${n} ${name}`).join(", ")}
Clients saw: ${Object.entries(said).map(([name, n]) => `${n} ${name}`).join(", ")}
Served while the ledger was dead: ${servedInOutage}
Provider can be asked again: ${LOOKUP ? "yes" : "no"}

Requests compared        ${rows.length}
Charged wrong            ${report.wrong.length}, of which marked as estimates ${rows.filter((r) => r.lost && report.wrong.includes(r.id)).length}
Average miss per estimate ${lost.length ? percent(report.error / lost.reduce((sum, r) => sum + cost("fake-model", truth.get(r.id) ?? { input: 0, cached: 0, output: 0 }), 0)) : "none"}
Overall accuracy         ${percent(report.accuracy)}
Worst window             ${percent(report.worst.accuracy)}  (${report.worst.name})
Windows below ${TARGET * 100}%   ${report.below} of ${report.windows}
Most anyone went over    ${most > 0 ? `${most / TENTHS} units` : "nobody went over"}
Went over without cause  ${broken}
In the wrong window      ${misplaced}
Still open               ${open}
Totals that do not add up ${drift}
`);
const pass = report.worst.accuracy >= TARGET && open === 0 && drift === 0 && broken === 0 && misplaced === 0 && (!CHAOS || servedInOutage > 0);
console.log(pass ? "PASS" : `FAIL. The files are in ${dir}`);
if (pass) rmSync(dir, { recursive: true });
process.exit(pass ? 0 : 1);
