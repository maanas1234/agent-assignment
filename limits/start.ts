// Starts everything for the demo. Type "kill ledger" or "start gateway-1" to break and fix things.
import { mkdirSync } from "node:fs";

const root = `${import.meta.dir}/..`;
const data = `${root}/.limits`;
mkdirSync(data, { recursive: true });
const secret = crypto.randomUUID();
const parts: Record<string, { file: string; env: Record<string, string> }> = {
  provider: { file: "dev/fake-provider.mjs", env: {} },
  ledger: { file: "limits/ledger.ts", env: { LEDGER_DB: `${data}/ledger.db` } },
  "gateway-1": { file: "limits/gateway.ts", env: { GATEWAY: "gateway-1", GATEWAY_PORT: "4151", PUBLIC_PORT: "4150", GATEWAY_DB: `${data}/gateway-1.db` } },
  "gateway-2": { file: "limits/gateway.ts", env: { GATEWAY: "gateway-2", GATEWAY_PORT: "4152", PUBLIC_PORT: "4150", GATEWAY_DB: `${data}/gateway-2.db` } },
};
const running = new Map<string, Bun.Subprocess>();

function start(name: string) {
  if (running.has(name)) return console.log(`${name} is already running`);
  const child = Bun.spawn([process.execPath, `${root}/${parts[name].file}`], {
    env: { ...process.env, LEDGER_KEY: secret, ...parts[name].env }, stdout: "inherit", stderr: "inherit",
    onExit: (_, code, signal) => { running.delete(name); console.log(`${name} stopped (${signal ?? code})`); },
  });
  running.set(name, child);
}

const stopAll = () => { for (const child of running.values()) child.kill("SIGKILL"); process.exit(0); };
process.on("SIGINT", stopAll);
process.on("SIGTERM", stopAll);

for (const name of Object.keys(parts)) { start(name); await Bun.sleep(400); }
console.log(`\nReady. In another terminal: ./agent laptop ask "hello"   then   ./agent laptop usage`);
console.log(`Here you can type: kill <name>  or  start <name>, with ${Object.keys(parts).join(", ")}\n`);
for await (const line of console) {
  const [verb, name] = line.trim().split(/\s+/);
  if (!parts[name] || !["kill", "start"].includes(verb)) { if (line.trim()) console.log(`Try: kill ledger, start ledger, kill gateway-1`); continue; }
  if (verb === "start") start(name);
  else running.get(name)?.kill("SIGKILL");
}
