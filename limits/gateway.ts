// The gateway: every model request passes through here. It asks the ledger, forwards the request,
// reads the provider's own count and reports it. It writes each step to its own disk first.
import { Database } from "bun:sqlite";
import {
  DEFAULT_MAX_TOKENS, LEDGER_URL, MAX_OPEN, PROVIDER_URL, TENTHS, WAIT_MS, expectedCost, longestReply, models, windows,
  type Kind, type Usage,
} from "./config";
import type { Answer, GatewayEvent, Grant, Outcome, SyncAsk, View } from "./ledger";
import { together } from "./together";

const name = process.env.GATEWAY ?? "gateway-1";
const secret = process.env.LEDGER_KEY ?? "";
const providerKey = process.env.PROVIDER_KEY;
/// Optional: an address that returns {"usage": …} for a request id, to recover a count we lost.
const lookupUrl = process.env.PROVIDER_LOOKUP_URL;
const STALL_MS = 5 * 60_000;

const db = new Database(process.env.GATEWAY_DB ?? `${name}.db`, { create: true });
db.exec(`
  PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
  CREATE TABLE IF NOT EXISTS running (id TEXT PRIMARY KEY, sent INTEGER DEFAULT 0, seen_chars INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT);
  CREATE TABLE IF NOT EXISTS doubts (id TEXT PRIMARY KEY, outcome TEXT, tries INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS syncs (one INTEGER PRIMARY KEY CHECK (one = 1), seq INTEGER);
  INSERT OR IGNORE INTO syncs VALUES (1, 0);
`);

const saved = together(db);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const hash = (key: string) => new Bun.CryptoHasher("sha256").update(key).digest("hex");

// ---------- what this gateway remembers ----------

type Allowance = { units: number; five: number; week: number; until: number; shapes: Grant["shapes"] };
const allowances = new Map<string, Allowance>();
const people = new Map<string, { sub: string; device: string }>();
const views = new Map<string, View>();
const active = new Map<string, number>();
/// Whose requests are running here.
const live = new Map<string, string>();
let ledgerUp = false;

// ---------- the journal ----------

const addEvent = (event: GatewayEvent) => db.query("INSERT INTO events (event) VALUES (?)").run(JSON.stringify(event));

const finish = async (id: string, outcome: Outcome) => {
  await saved(() => {
    // While we can still ask for the real count, the full hold stays. Settling on a low guess would give away room that was used.
    if ("lost" in outcome && lookupUrl) db.query("INSERT INTO doubts (id, outcome) VALUES (?, ?)").run(id, JSON.stringify(outcome));
    else addEvent({ type: "close", id, outcome });
    db.query("DELETE FROM running WHERE id = ?").run(id);
  });
  // What the request did not need is freed by the ledger, never here. If both did it, it would be spent twice.
  live.delete(id);
  void sync("news");
};

// ---------- talking to the ledger ----------

async function ledger<T>(path: string, body: unknown, ms: number): Promise<T> {
  const response = await fetch(LEDGER_URL + path, {
    method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(ms),
    headers: { "x-ledger-key": secret, "content-type": "application/json" },
  });
  if (!response.ok) throw new Error(`ledger said ${response.status}`);
  return response.json() as Promise<T>;
}

let syncing: Promise<void> | null = null;
let again: "news" | "all" | null = null;
/// "news" only says how requests ended. "all" also settles every allowance, which is more work for the ledger.
function sync(what: "news" | "all"): Promise<void> {
  if (syncing) { again = again === "all" ? "all" : what; return syncing; }
  syncing = syncOnce(what === "all").finally(() => {
    syncing = null;
    if (again && ledgerUp) { const next = again; again = null; void sync(next); }
  });
  return syncing;
}

async function syncOnce(all: boolean) {
  const now = Date.now();
  for (const [sub, at] of active) if (now - at > 10 * 60_000) { active.delete(sub); allowances.delete(sub); }
  const { seq } = db.query("UPDATE syncs SET seq = seq + 1 RETURNING seq").get() as { seq: number };
  const rows = db.query("SELECT seq, event FROM events ORDER BY seq").all() as { seq: number; event: string }[];
  const ask: SyncAsk = {
    gateway: name, seq, events: rows.map((row) => JSON.parse(row.event)),
    ...(all && { allowances: [...allowances].map(([sub, a]) => ({ sub, units: a.units, five: a.five })) }), active: all ? [...active.keys()] : [],
  };
  const sentAt = performance.now();
  try {
    const answer = await ledger<{ stale: boolean; grants: Grant[] }>("/sync", ask, 3000);
    if (answer.stale) return;
    if (rows.length) db.query("DELETE FROM events WHERE seq <= ?").run(rows.at(-1)!.seq);
    const granted = new Set(answer.grants.map((grant) => grant.sub));
    if (all) for (const sub of allowances.keys()) if (!granted.has(sub)) allowances.delete(sub);
    for (const grant of answer.grants) {
      const old = allowances.get(grant.sub);
      const mine = old?.five === grant.five ? old.units : 0;
      allowances.set(grant.sub, {
        units: Math.min(mine + grant.add, grant.keep), five: grant.five, week: grant.week,
        until: sentAt + grant.endsInMs, shapes: grant.shapes,
      });
      views.set(grant.sub, grant.view);
    }
    if (!ledgerUp) console.log(`${name}: ledger is reachable`);
    ledgerUp = true;
  } catch (error) {
    if (ledgerUp) console.log(`${name}: ledger is NOT reachable, using what was set aside (${(error as Error).message})`);
    ledgerUp = false;
  }
}

// ---------- letting a request in ----------

type Refusal = Exclude<Answer, { ok: true }> | { ok: false; why: "unconfirmed" };
type Ticket = { id: string; key: string; model: string; bytes: number; maxTokens: number };

async function admit(ticket: Ticket, left: AbortSignal): Promise<{ ok: true; maxTokens: number } | Refusal> {
  await saved(() => db.query("INSERT INTO running (id) VALUES (?)").run(ticket.id));
  const started = Date.now();
  let unsure = false;
  let refusal: Refusal = { ok: false, why: "unconfirmed" };
  while (!left.aborted) {
    if (ledgerUp) {
      try {
        const answer = await ledger<Answer>("/reserve", { ...ticket, gateway: name }, 1500);
        if (answer.ok) {
          people.set(ticket.key, { sub: answer.sub, device: answer.device });
          active.set(answer.sub, Date.now());
          live.set(ticket.id, answer.sub);
          return answer;
        }
        refusal = answer;
        if (answer.why !== "busy") break;
        void sync("all");
      } catch {
        ledgerUp = false;
        unsure = true;
        continue;
      }
    } else {
      refusal = { ok: false, why: "unconfirmed" };
      const maxTokens = admitFromAllowance(ticket);
      if (maxTokens) return { ok: true, maxTokens };
    }
    if (Date.now() - started > (ledgerUp ? WAIT_MS : Math.min(WAIT_MS, 3000))) break;
    await sleep(100 + Math.random() * 200);
  }
  // The ledger may have said yes in an answer we never got. Then the hold must be given back.
  if (unsure) await finish(ticket.id, { free: true });
  else await saved(() => db.query("DELETE FROM running WHERE id = ?").run(ticket.id));
  return refusal;
}

/// Without the ledger, a request may spend only what the ledger set aside for this gateway.
/// Returns how long the reply may be, or 0 for no.
function admitFromAllowance(ticket: Ticket): number {
  const who = people.get(ticket.key);
  const mine = who && allowances.get(who.sub);
  if (!who || !mine || performance.now() >= mine.until) return 0;
  const hold = expectedCost(ticket.model, ticket.bytes, ticket.maxTokens, mine.shapes[ticket.model]);
  if (hold > mine.units || [...live.values()].filter((sub) => sub === who.sub).length >= MAX_OPEN) return 0;
  const message = expectedCost(ticket.model, ticket.bytes, 0, mine.shapes[ticket.model]);
  const maxTokens = Math.min(ticket.maxTokens, longestReply(ticket.model, mine.units, message));
  if (maxTokens < 1) return 0;
  addEvent({ type: "open", id: ticket.id, sub: who.sub, device: who.device, model: ticket.model, bytes: ticket.bytes, hold, five: mine.five, week: mine.week, at: Date.now() });
  mine.units -= hold;
  live.set(ticket.id, who.sub);
  return maxTokens;
}

// ---------- what the subscriber reads ----------

/// Rounded up to the next minute, so coming back at the time we say always works.
function clock(at: number): string {
  const date = new Date(Math.ceil(at / 60_000) * 60_000);
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === new Date().toDateString()) return `today at ${time}`;
  return `${date.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" })} at ${time}`;
}

function refuse(refusal: Refusal): Response {
  const say = (status: number, code: string, message: string, retryAfter?: number, extra = {}) =>
    Response.json({ error: { message, type: code, code, ...extra } }, { status, headers: retryAfter ? { "retry-after": String(retryAfter) } : {} });
  switch (refusal.why) {
    case "key": return say(401, "invalid_api_key", "This device is not part of a subscription.");
    case "busy": return say(429, "sessions_busy", "Your other sessions are using what is left. Trying again.", 2);
    case "closed":
    case "unconfirmed": return say(503, "limit_unconfirmed", "We cannot confirm your limit right now. This is on our side. Trying again.", 2);
    case "limit": {
      const seconds = Math.max(1, Math.ceil((refusal.continueAt - refusal.view.at) / 1000));
      return say(429, "usage_limit_reached", `${names(refusal.kinds)} reached. You can continue ${clock(refusal.continueAt)}.`, seconds, { continue_at: new Date(refusal.continueAt).toISOString() });
    }
    case "big": {
      const which = names(refusal.kinds);
      if (refusal.continueAt === null) return say(429, "usage_limit_reached", `This message is bigger than your whole ${which}. Send a shorter one.`);
      const seconds = Math.max(1, Math.ceil((refusal.continueAt - refusal.view.at) / 1000));
      return say(429, "usage_limit_reached", `This message needs more than what is left of your ${which}. Send a shorter one, or continue ${clock(refusal.continueAt)}.`, seconds, { continue_at: new Date(refusal.continueAt).toISOString() });
    }
    // Some room is left, but a gateway we cannot reach may have used it. This is not "limit reached".
    case "locked": return say(503, "limit_unconfirmed", `We cannot confirm the last part of your ${names(refusal.kinds)}. This is on our side. If it lasts, you can continue ${clock(refusal.continueAt)}.`, 5);
  }
}

const names = (kinds: Kind[]) => kinds.map((kind) => windows[kind].name).join(" and ");

/// The same shape Claude uses for its own usage screen, plus exact numbers.
function usageBody(view: View, live: boolean) {
  const part = ({ limit, used, running, resetsAt }: View["five"]) => ({
    utilization: Math.min(100, (used / limit) * 100), resets_at: resetsAt && new Date(resetsAt).toISOString(),
    limit: limit / TENTHS, used: used / TENTHS, left: Math.max(0, limit - used) / TENTHS,
    running: Math.min(running, Math.max(0, limit - used)) / TENTHS,
  });
  return { five_hour: part(view.five), seven_day: part(view.week), continue_at: view.continueAt && new Date(view.continueAt).toISOString(), live, as_of: new Date(view.at).toISOString() };
}

async function usage(key: string): Promise<Response> {
  try {
    const view = await ledger<View | null>("/view", { key }, 1500);
    return view ? Response.json(usageBody(view, true)) : refuse({ ok: false, why: "key" });
  } catch {
    const who = people.get(key);
    const view = who && views.get(who.sub);
    return view ? Response.json(usageBody(view, false)) : refuse({ ok: false, why: "unconfirmed" });
  }
}

// ---------- forwarding ----------

/// The provider's count, or null when it is missing or makes no sense.
function readUsage(raw: any): Usage | null {
  const input = raw?.prompt_tokens, output = raw?.completion_tokens, cached = raw?.prompt_tokens_details?.cached_tokens ?? 0;
  const fine = [input, output, cached].every((n) => Number.isSafeInteger(n) && n >= 0) && cached <= input;
  return fine ? { input, output, cached } : null;
}

async function chat(request: Request, key: string): Promise<Response> {
  let body: any;
  const text = await request.text();
  try { body = JSON.parse(text); } catch { body = null; }
  const bad = (message: string) => Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 });
  if (!body || !Array.isArray(body.messages)) return bad("The request is not valid.");
  if (!Object.hasOwn(models, body.model)) return bad(`The model ${String(body.model).slice(0, 80)} is not part of this subscription.`);
  if ((body.n ?? 1) !== 1) return bad("Ask for one reply at a time.");
  const asked = body.max_completion_tokens ?? body.max_tokens ?? DEFAULT_MAX_TOKENS;
  if (!Number.isSafeInteger(asked) || asked < 1) return bad("The reply length is not valid.");

  const id = crypto.randomUUID();
  const ticket: Ticket = { id, key, model: body.model, bytes: Buffer.byteLength(text), maxTokens: asked };
  const verdict = await admit(ticket, request.signal);
  if (!verdict.ok) return refuse(verdict);

  // The provider may read either name, so every one the client sent gets our length.
  const lengths = ["max_tokens", "max_completion_tokens"].filter((field) => body[field] != null);
  for (const field of lengths.length ? lengths : ["max_tokens"]) body[field] = verdict.maxTokens;
  // Never let a client switch off the count.
  if (body.stream) body.stream_options = { ...body.stream_options, include_usage: true };
  await saved(() => db.query("UPDATE running SET sent = 1 WHERE id = ?").run(id));
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), STALL_MS);
  let upstream: Response;
  try {
    // No link to the client's signal: if the developer leaves, we still wait for the count.
    upstream = await fetch(`${PROVIDER_URL}/chat/completions`, {
      method: "POST", body: JSON.stringify(body), signal: stop.signal, timeout: false,
      headers: { "content-type": "application/json", "x-request-id": id, ...(providerKey && { authorization: `Bearer ${providerKey}` }) },
    } as RequestInit);
  } catch (error) {
    // If we never got through, nothing ran. If the line dropped later, the provider may have worked, so we ask it.
    const neverSent = (error as { code?: string }).code === "ConnectionRefused" || (error as { code?: string }).code === "ECONNREFUSED";
    await finish(id, neverSent ? { free: true } : { lost: { seenChars: 0, noAnswer: true } });
    return Response.json({ error: { message: "The model provider did not answer.", type: "provider_unavailable" } }, { status: 502 });
  } finally {
    clearTimeout(timer);
  }
  if (!upstream.ok || !upstream.body) {
    await finish(id, { free: true });
    return new Response(upstream.body, { status: upstream.status, headers: pick(upstream.headers) });
  }

  let client: ReadableStreamDefaultController<Uint8Array> | null = null;
  const reply = new ReadableStream<Uint8Array>({ start: (controller) => { client = controller; }, cancel: () => { client = null; } });
  // Trust the reply's own type, not the request: a provider may stream when it was not asked to.
  const streams = upstream.headers.get("content-type")?.includes("event-stream") ?? false;
  void relay(id, upstream.body, streams, stop, (chunk) => { try { client?.enqueue(chunk); } catch { client = null; } })
    .then((whole) => { try { whole ? client?.close() : client?.error(new Error("the provider stopped midway")); } catch { /* the client has left */ } });
  return new Response(reply, { status: 200, headers: pick(upstream.headers) });
}

const pick = (headers: Headers) => {
  const kept = new Headers();
  for (const header of ["content-type", "retry-after"]) if (headers.has(header)) kept.set(header, headers.get(header)!);
  return kept;
};

/// Reads the reply to its end, passes it on, and records how it ended. True when the reply is whole.
async function relay(id: string, stream: ReadableStream<Uint8Array>, isStream: boolean, stop: AbortController, pass: (chunk: Uint8Array) => void): Promise<boolean> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let rest = "", seenChars = 0, savedAt = 0, usage: Usage | null = null, whole = false;
  const line = (data: string) => {
    if (!data || data === "[DONE]") return;
    try {
      const chunk = JSON.parse(data);
      if (chunk.usage) usage = readUsage(chunk.usage) ?? usage;
      for (const choice of chunk.choices ?? []) {
        const part = choice.delta ?? choice.message ?? {};
        seenChars += (part.content?.length ?? 0) + (part.tool_calls ? JSON.stringify(part.tool_calls).length : 0);
      }
    } catch { /* not JSON, so it holds no count */ }
  };
  try {
    while (true) {
      const timer = setTimeout(() => stop.abort(), STALL_MS);
      const { done, value } = await reader.read().finally(() => clearTimeout(timer));
      if (done) break;
      rest += decoder.decode(value, { stream: true });
      if (isStream) {
        const lines = rest.split("\n");
        rest = lines.pop()!;
        for (const text of lines) if (text.startsWith("data:")) line(text.slice(5).trim());
        if (Date.now() - savedAt > 500) {
          savedAt = Date.now();
          db.query("UPDATE running SET seen_chars = ? WHERE id = ?").run(seenChars, id);
        }
      }
      pass(value);
    }
    line(isStream ? rest.replace(/^data:/, "").trim() : rest);
    whole = true;
  } catch { /* the provider stopped midway */ }
  await finish(id, usage ? { usage } : { lost: { seenChars } });
  return whole;
}

/// Asks the provider for counts we lost. After 30 tries, about half a minute, the estimate goes out instead.
async function settleDoubts() {
  for (const { id, outcome, tries } of db.query("SELECT * FROM doubts").all() as { id: string; outcome: string; tries: number }[]) {
    db.query("UPDATE doubts SET tries = tries + 1 WHERE id = ?").run(id);
    let found: Usage | null = null;
    try {
      const response = await fetch(lookupUrl!.replace("{id}", id), { signal: AbortSignal.timeout(2000) });
      if (response.ok) found = readUsage((await response.json()).usage);
    } catch { /* tried again on the next round */ }
    if (!found && tries < 30) continue;
    db.transaction(() => {
      addEvent({ type: "close", id, outcome: found ? { usage: found } : JSON.parse(outcome) });
      db.query("DELETE FROM doubts WHERE id = ?").run(id);
    })();
  }
}

// ---------- the server ----------

async function handle(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/health") return Response.json({ gateway: name, ledgerUp, running: (db.query("SELECT count(*) AS n FROM running").get() as { n: number }).n, unsent: (db.query("SELECT count(*) AS n FROM events").get() as { n: number }).n, doubts: (db.query("SELECT count(*) AS n FROM doubts").get() as { n: number }).n });
  const key = hash(request.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "");
  if (request.method === "POST" && path === "/v1/chat/completions") return chat(request, key);
  if (request.method === "GET" && path === "/v1/usage") return usage(key);
  return new Response("not found", { status: 404 });
}

// Requests that were running when this gateway last died.
for (const row of db.query("SELECT * FROM running").all() as { id: string; sent: number; seen_chars: number }[]) {
  await finish(row.id, row.sent ? { lost: { seenChars: row.seen_chars } } : { free: true });
}

await sync("all");
const every = async (ms: number, work: () => Promise<void>) => { while (true) { await sleep(ms); await work(); } };
void every(1000, () => sync("all"));
if (lookupUrl) void every(1000, settleDoubts);
const options = { hostname: "127.0.0.1", idleTimeout: 255, maxRequestBodySize: 32 * 1024 * 1024, fetch: handle };
const own = Number(process.env.GATEWAY_PORT ?? 4151);
Bun.serve({ ...options, port: own });
// Every gateway also shares one public port. When one dies, the others keep answering on it.
if (process.env.PUBLIC_PORT) Bun.serve({ ...options, port: Number(process.env.PUBLIC_PORT), reusePort: true });
console.log(`${name}: ready on ${own}`);
