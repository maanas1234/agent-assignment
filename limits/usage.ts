// What the subscriber has left. Run it with: ./agent laptop usage   (add --watch to keep it open)
const url = process.env.USAGE_URL ?? "http://127.0.0.1:4150/v1/usage";

type Part = { utilization: number; resets_at: string | null; left: number; limit: number; running: number };

/// Waiting times use the server's clock, so a laptop with a wrong clock still shows the right wait.
let now = Date.now();
function when(iso: string): string {
  const ms = Math.max(0, new Date(iso).getTime() - now);
  // Rounded up to the next minute, so coming back at the time we say always works.
  const at = new Date(Math.ceil(new Date(iso).getTime() / 60_000) * 60_000);
  const minutes = Math.ceil(ms / 60_000), days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60);
  const wait = days ? `${days} d ${hours} h` : hours ? `${hours} h ${minutes % 60} min` : ms < 60_000 ? `${Math.ceil(ms / 1000)} s` : `${minutes} min`;
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const day = at.toDateString() === new Date(now).toDateString() ? "today" : at.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  return `${day} at ${time} (in ${wait})`;
}

function row(name: string, part: Part): string {
  // Round down, so we never show more than is left, and never show 0% while something is.
  const share = 100 - part.utilization;
  const left = part.left > 0 && share < 1 ? "<1" : String(Math.floor(share));
  const full = Math.round(share / 5);
  const reset = part.resets_at ? `resets ${when(part.resets_at)}` : "starts with your next message";
  return `${name.padEnd(13)} ${"█".repeat(full)}${"░".repeat(20 - full)} ${left.padStart(3)}% left   ${reset}${part.running ? `   ${Math.ceil((part.running / part.limit) * 100)}% set aside for replies now running` : ""}`;
}

async function show(): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, { headers: { authorization: `Bearer ${process.env.SUBSCRIBER_KEY ?? ""}` }, signal: AbortSignal.timeout(4000) });
  } catch {
    return "We cannot check your limit right now. This is on our side.";
  }
  const body = await response.json() as any;
  now = Date.parse(body.live ? body.as_of : response.headers.get("date") ?? "") || Date.now();
  if (response.status === 503) return "We cannot check your limit right now. This is on our side.";
  if (!response.ok) return body.error.message;
  const lines = [row("5 hour limit", body.five_hour), row("Weekly limit", body.seven_day)];
  if (body.continue_at) lines.push(`Limit reached. You can continue ${when(body.continue_at)}.`);
  if (!body.live) lines.push(`We cannot check right now. This is from ${new Date(body.as_of).toLocaleTimeString("en-GB")}.`);
  return lines.join("\n");
}

if (process.argv.includes("--watch")) {
  while (true) { const text = await show(); console.clear(); console.log(text); await Bun.sleep(1000); }
} else console.log(await show());
