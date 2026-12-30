// Runs a real gateway and ledger, and plays a client that tries to cheat.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(`${tmpdir()}/limits-test-`);
const free = () => { const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }); const { port } = server; server.stop(true); return port; };
const ledgerPort = free(), gatewayPort = free();
const url = `http://127.0.0.1:${gatewayPort}/v1`;
const running: Bun.Subprocess[] = [];
let startLedger = () => {};
let asked: any[] = [];
// Like the starter's provider, but it leaves the count out unless it is asked for, as real ones do.
const provider = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  async fetch(request) {
    const body = await request.json();
    asked.push({ body, authorization: request.headers.get("authorization") });
    const usage = { prompt_tokens: 900, completion_tokens: 100, total_tokens: 1000 };
    // Told "streams anyway", it acts like the starter's provider, which always streams.
    if (!body.stream && body.user !== "streams anyway") return Response.json({ choices: [{ message: { content: "hi" } }], usage });
    return new Response(async function* () {
      // Told "slow", it outlasts any waiting, so nobody gets a place because another reply just ended.
      if (body.user === "slow") await Bun.sleep(1000);
      for (let i = 0; i < 5; i++) { await Bun.sleep(60); yield `data: ${JSON.stringify({ choices: [{ delta: { content: "hi " } }] })}\n\n`; }
      if (body.stream_options?.include_usage || !body.stream) yield `data: ${JSON.stringify({ choices: [], usage })}\n\n`;
      yield "data: [DONE]\n\n";
    } as any, { headers: { "content-type": "text/event-stream" } });
  },
});

beforeAll(async () => {
  await Bun.write(`${dir}/subs.json`, JSON.stringify(["a", "b", "c", "d", "e"].map((id) => ({ id, devices: { one: `key-${id}` }, ...(id === "d" && { five: 14_000 }), ...(id === "e" && { five: 28_000 }) }))));
  const env = { ...process.env, LEDGER_KEY: "test", LEDGER_URL: `http://127.0.0.1:${ledgerPort}`, LEDGER_PORT: String(ledgerPort), GATEWAY_PORT: String(gatewayPort), SUBSCRIBERS: `${dir}/subs.json`, LEDGER_DB: `${dir}/ledger.db`, GATEWAY_DB: `${dir}/gateway.db`, PROVIDER_URL: `http://127.0.0.1:${provider.port}/v1`, FIVE_HOUR_LIMIT: "1000000", WEEK_LIMIT: "1000000", MAX_OPEN: "3", WAIT_MS: "100" };
  const spawn = (file: string) => Bun.spawn([process.execPath, `${import.meta.dir}/${file}`], { env, stdout: "ignore", stderr: "inherit" });
  startLedger = () => { running[0] = spawn("ledger.ts"); };
  startLedger(); await Bun.sleep(400);
  running.push(spawn("gateway.ts")); await Bun.sleep(400);
});
afterAll(() => { for (const child of running) child.kill("SIGKILL"); provider.stop(true); rmSync(dir, { recursive: true }); });

const hello = { model: "fake-model", stream: true, messages: [{ role: "user", content: "hello" }] };
const post = (key: string, body: unknown, signal?: AbortSignal) => fetch(`${url}/chat/completions`, { method: "POST", signal, headers: { authorization: `Bearer ${key}` }, body: typeof body === "string" ? body : JSON.stringify(body) });
const used = async (key: string) => ((await (await fetch(`${url}/usage`, { headers: { authorization: `Bearer ${key}` } })).json()) as any).five_hour.used;
const settle = () => Bun.sleep(300);

test("a client cannot switch off the count", async () => {
  await (await post("key-a", { ...hello, stream_options: { include_usage: false } })).text();
  await settle();
  expect(await used("key-a")).toBe(1400);
});

test("leaving just after the start still costs the whole reply", async () => {
  const away = new AbortController();
  const response = await post("key-b", hello, away.signal);
  await response.body!.getReader().read();
  away.abort();
  await Bun.sleep(700);
  expect(await used("key-b")).toBe(1400);
});

test("a reply that is not streamed is counted too", async () => {
  const before = await used("key-b");
  expect(((await (await post("key-b", { ...hello, stream: false })).json()) as any).choices[0].message.content).toBe("hi");
  await settle();
  expect((await used("key-b")) - before).toBe(1400);
});

test("a provider that streams without being asked is counted too", async () => {
  const before = await used("key-b");
  await (await post("key-b", { ...hello, stream: false, user: "streams anyway" })).text();
  await settle();
  expect((await used("key-b")) - before).toBe(1400);
});

test("one subscriber cannot run more than the allowed number at once", async () => {
  const all = await Promise.all(Array.from({ length: 6 }, async () => { const r = await post("key-c", { ...hello, user: "slow" }); await r.text(); return r.status; }));
  expect(all.filter((status) => status === 200).length).toBe(3);
  expect(all.filter((status) => status === 429).length).toBe(3);
});

test("bad requests never reach the provider and cost nothing", async () => {
  asked = [];
  const before = await used("key-a");
  const bad = ["", "{", "null", "[]", "5", {}, { ...hello, model: "expensive-model" }, { ...hello, model: "__proto__" }, { ...hello, n: 50 }, { ...hello, max_tokens: -1 }, { ...hello, max_tokens: "x" }, { ...hello, messages: "hi" }];
  for (const body of bad) expect((await post("key-a", body)).status).toBe(400);
  expect((await post("stolen", hello)).status).toBe(401);
  expect(asked.length).toBe(0);
  expect(await used("key-a")).toBe(before);
});

test("the provider never sees the subscriber's key", async () => {
  asked = [];
  await (await post("key-a", hello)).text();
  expect(asked[0].authorization).toBeNull();
});

test("the same cap on running requests holds while the ledger is dead", async () => {
  await (await post("key-a", { ...hello, max_tokens: 1 })).text();
  await Bun.sleep(1500);
  running[0].kill("SIGKILL");
  await Bun.sleep(1200);
  const all = await Promise.all(Array.from({ length: 6 }, async () => { const r = await post("key-a", { ...hello, max_tokens: 1, user: "slow" }); await r.text(); return r.status; }));
  expect(all.filter((status) => status === 200).length).toBe(3);
  // A reply may not be longer than the allowance either: 5% of the limit, so under 10,000 tokens.
  await (await post("key-a", { ...hello, max_tokens: 100_000 })).text();
  expect(asked.at(-1).body.max_tokens).toBeGreaterThan(100);
  expect(asked.at(-1).body.max_tokens).toBeLessThan(10_000);
  startLedger();
  await Bun.sleep(1800);
}, 20_000);

test("a refusal names the limit, the time, and how long to wait", async () => {
  await (await post("key-d", hello)).text();
  await settle();
  const no = await post("key-d", hello);
  const { error } = (await no.json()) as any;
  expect(no.status).toBe(429);
  expect(error.code).toBe("usage_limit_reached");
  expect(error.message).toMatch(/^5 hour limit reached\. You can continue .+ at \d\d:\d\d\.$/);
  expect(Number(no.headers.get("retry-after"))).toBeGreaterThan(17_900);
});

test("near the limit, a huge message is refused and a reply is cut to what is left", async () => {
  // Room for two replies. The first one uses half.
  const sized = (length: number) => ({ ...hello, messages: [{ role: "user", content: "x".repeat(length) }] });
  await (await post("key-e", sized(2000))).text();
  await settle();
  asked = [];
  const no = await post("key-e", sized(8000));
  const { error } = (await no.json()) as any;
  expect(no.status).toBe(429);
  expect(error.message).toMatch(/^This message is bigger than your whole 5 hour limit\. Send a shorter one\.$/);
  const alsoNo = await post("key-e", sized(4000));
  expect(((await alsoNo.json()) as any).error.message).toMatch(/^This message needs more than what is left of your 5 hour limit\. Send a shorter one, or continue .+ at \d\d:\d\d\.$/);
  expect(asked.length).toBe(0);
  // Asking for a longer reply under another name does not help.
  await (await post("key-e", { ...sized(2000), max_tokens: 5, max_completion_tokens: 8192 })).text();
  for (const field of ["max_tokens", "max_completion_tokens"]) {
    expect(asked[0].body[field]).toBeGreaterThanOrEqual(50);
    expect(asked[0].body[field]).toBeLessThanOrEqual(100);
  }
});
