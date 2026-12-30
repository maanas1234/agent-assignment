// The speed test. How many requests a second can one ledger count, on this machine and its real disk?
//   bun limits/speed.ts
// The model answers at once, so every millisecond measured here is ours.
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { cpus } from "node:os";

const ANSWER = { choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 900, completion_tokens: 100 } };
const COST = 14_000;
if (process.argv[2] === "provider") {
  Bun.serve({ hostname: "127.0.0.1", port: Number(process.argv[3]), fetch: async (request) => { await request.arrayBuffer(); return Response.json(ANSWER); } });
  await new Promise(() => {});
}

const SECONDS = Number(process.env.SECONDS ?? 10);
const CLIENTS = Number(process.env.CLIENTS ?? 200);
const free = () => { const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }); const { port } = server; server.stop(true); return port; };
const body = JSON.stringify({ model: "fake-model", messages: [{ role: "user", content: "x".repeat(4000) }] });
const running: Bun.Subprocess[] = [];
process.on("exit", () => { for (const child of running) child.kill("SIGKILL"); });

async function measure(people: number, gateways: number) {
  // Not the temp folder: on many machines that is memory, and would look far too fast.
  const dir = `${import.meta.dir}/../.limits/speed`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  await Bun.write(`${dir}/subscribers.json`, JSON.stringify(Array.from({ length: people }, (_, i) => ({ id: `p${i}`, devices: { one: `key-${i}` }, five: 1e12, week: 1e12 }))));
  const ports = { provider: free(), ledger: free(), gateways: Array.from({ length: gateways }, free) };
  const env = {
    ...process.env, LEDGER_KEY: "speed", LEDGER_PORT: String(ports.ledger), LEDGER_DB: `${dir}/ledger.db`, SUBSCRIBERS: `${dir}/subscribers.json`,
    LEDGER_URL: `http://127.0.0.1:${ports.ledger}`, PROVIDER_URL: `http://127.0.0.1:${ports.provider}/v1`, PROVIDER_LOOKUP_URL: "", PUBLIC_PORT: "",
  };
  const spawn = (args: string[], extra = {}) => { const child = Bun.spawn([process.execPath, ...args], { env: { ...env, ...extra }, stdout: "ignore", stderr: "inherit" }); running.push(child); };
  spawn([import.meta.path, "provider", String(ports.provider)]);
  spawn([`${import.meta.dir}/ledger.ts`]); await Bun.sleep(1000);
  ports.gateways.forEach((port, i) => spawn([`${import.meta.dir}/gateway.ts`], { GATEWAY: `g${i}`, GATEWAY_PORT: String(port), GATEWAY_DB: `${dir}/g${i}.db` }));
  await Bun.sleep(1000);

  const times: number[] = [];
  let served = 0, failed = 0, next = 0;
  const began = performance.now(), warm = began + 3000, end = warm + SECONDS * 1000;
  await Promise.all(Array.from({ length: CLIENTS }, async () => {
    while (performance.now() < end) {
      const who = next++ % people, at = performance.now();
      const response = await fetch(`http://127.0.0.1:${ports.gateways[who % gateways]}/v1/chat/completions`, { method: "POST", body, headers: { authorization: `Bearer key-${who}` } });
      await response.arrayBuffer();
      const now = performance.now();
      if (response.ok) served++; else failed++;
      if (response.ok && at > warm && now < end) times.push(now - at);
    }
  }));
  // Let the last news arrive, then check that being fast did not make us wrong.
  const unsent = async (port: number) => { const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json() as any; return health.unsent + health.running; };
  const until = Date.now() + 60_000;
  while ((await Promise.all(ports.gateways.map(unsent))).some(Boolean) && Date.now() < until) await Bun.sleep(200);
  for (const child of running.splice(0)) { child.kill("SIGKILL"); await child.exited; }
  const db = new Database(`${dir}/ledger.db`);
  const { units, open } = db.query("SELECT sum(units) AS units, sum(state = 'open') AS open FROM requests").get() as { units: number; open: number };
  db.close(); rmSync(dir, { recursive: true });
  times.sort((a, b) => a - b);
  const at = (share: number) => `${Math.round(times[Math.floor(times.length * share)])} ms`;
  const right = units === served * COST && !open;
  console.log(`${String(people).padStart(6)}  ${String(gateways).padStart(8)}  ${String(Math.round(times.length / SECONDS)).padStart(10)}  ${at(0.5).padStart(8)}  ${at(0.99).padStart(9)}  ${right ? "yes" : `NO, ${units / COST} counted of ${served}`}${failed ? `   ${failed} refused` : ""}`);
  return right && !failed;
}

console.log(`${cpus()[0].model.trim()}, ${cpus().length} threads. ${CLIENTS} clients at once, ${SECONDS} s each.\n`);
console.log("people  gateways  requests/s  typical   slow (1%)  all counted right");
let fine = true;
for (const [people, gateways] of [[100, 1], [100, 2], [1000, 2], [10_000, 2]]) fine = await measure(people, gateways) && fine;
process.exit(fine ? 0 : 1);
