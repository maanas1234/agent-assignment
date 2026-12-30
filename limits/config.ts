// Every number you may want to change lives here.

function whole(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a whole number, 0 or more`);
  return value;
}

/// Inside, usage is counted in tenths of a unit so every sum is a whole number.
export const TENTHS = 10;

export type Kind = "five" | "week";
export const KINDS: Kind[] = ["five", "week"];
export const windows: Record<Kind, { name: string; ms: number; limit: number }> = {
  five: { name: "5 hour limit", ms: whole("FIVE_HOUR_MS", 5 * 3600_000), limit: whole("FIVE_HOUR_LIMIT", 28_000) * TENTHS },
  week: { name: "Weekly limit", ms: whole("WEEK_MS", 7 * 24 * 3600_000), limit: whole("WEEK_LIMIT", 140_000) * TENTHS },
};

/// What one token costs, in tenths of a unit. A model that is not listed is refused.
export const models: Record<string, { input: number; cached: number; output: number }> = {
  "fake-model": { input: 10, cached: 1, output: 50 },
};

export type Usage = { input: number; cached: number; output: number };

export function cost(model: string, usage: Usage): number {
  const price = models[model] ?? models["fake-model"];
  return (usage.input - usage.cached) * price.input + usage.cached * price.cached + usage.output * price.output;
}

/// The largest request this subscriber sent to a model this week. It decides how much to set aside.
export type Shape = { inputPerByte: number; output: number };

/// The expected cost of a request before it runs.
export function expectedCost(model: string, bytes: number, maxTokens: number, shape?: Shape): number {
  const input = Math.ceil(bytes * (shape?.inputPerByte ?? 1 / 3));
  const output = Math.min(maxTokens, shape?.output ?? maxTokens);
  return cost(model, { input, cached: 0, output });
}

/// The longest reply that fits in this much room, once the message itself is paid for.
export function longestReply(model: string, room: number, message: number): number {
  return Math.floor((room - message) / (models[model] ?? models["fake-model"]).output);
}

export const DEFAULT_MAX_TOKENS = 8192;
/// Near the limit we shorten a reply to what is left. Below this many tokens it is of no use, so we refuse instead.
export const SHORTEST_REPLY = 50;
/// Requests one subscriber may have running at once, over all machines.
export const MAX_OPEN = whole("MAX_OPEN", 100);
/// The share of the 5 hour limit each gateway keeps for a time without the ledger.
export const ALLOWANCE_SHARE = 0.05;
/// A gateway silent for this long is treated as dead.
export const GATEWAY_DEAD_MS = whole("GATEWAY_DEAD_MS", 30_000);
/// How long a request may wait for the subscriber's other sessions before it is told to retry.
export const WAIT_MS = whole("WAIT_MS", 20_000);

export const LEDGER_URL = process.env.LEDGER_URL ?? "http://127.0.0.1:4160";
export const PROVIDER_URL = process.env.PROVIDER_URL ?? "http://127.0.0.1:4142/v1";
