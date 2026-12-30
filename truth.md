# What correct means

Status: built. See the README for results.

## The job in two lines

One subscription is shared by many coding sessions on many machines. Count what they use together, stop them at a 5 hour limit and a weekly limit, tell them when they can continue, and keep doing this when parts of the system fail.

## What the subscriber sees

**While there is room:** what is left in each window and when each one resets.

> 5 hour limit: 62% left, resets today at 16:40
> Weekly limit: 81% left, resets Monday at 11:40

**When a limit is reached:** which one, and the time they can continue. If both are used up, we give the later time, because the earlier one would be a false promise.

> 5 hour limit reached. You can continue today at 16:40.

**When we cannot check:** we say exactly that. We never say "limit reached" when the truth is "our system is down".

> We cannot confirm your limit right now. This is on our side. Trying again.

## Usage

- **The source of truth is the count the model provider reports** at the end of each reply. We never trust a count from the client.
- **The unit is weighted tokens.** One input token counts 1, one cached input token 0.1, one output token 5. Output costs more to produce, so plain token counts would undercharge long answers. The weights are settings and are easy to change. We also store the raw tokens, so any charge can be explained.
- **Everything is a whole number inside**, in tenths of a unit, so no rounding error can build up.
- **We charge what the provider did.** A provider failure before any answer costs nothing. If the developer stops a reply midway, we keep listening until the final count arrives and charge that. Otherwise, leaving one second early would be a free ride.

## Windows

- **5 hours:** starts with the first request after the previous window ended, and ends exactly 5 hours later.
- **Weekly:** the same, for 7 days.
- A request belongs to the window it started in, even if it finishes after the reset.
- Fixed windows give one clear time to come back. A sliding window would be smoother, but "when can I continue" would have no simple answer. The cost is that someone can use one full window just before a reset and another just after. The weekly limit bounds that.

## Accuracy

For each subscriber and window:

    error    = sum over requests of |charged - true usage|
    accuracy = 1 - error / total true usage

- The target is **at least 99.95% for every subscriber window we test**, not only on average.
- Overcharges and undercharges never cancel out. A missed request and a double charge are two errors.
- **Estimates count as errors.** If one of our servers dies during a reply, the provider's count may be lost. We charge an estimate, mark it as an estimate, and include the gap in the score.

## Limits

- **Room is set aside before a request starts.** We hold its expected cost, charge the real count at the end, and give back the rest. Many agents starting together therefore cannot all spend the same last 5%.
- **Near the limit, sessions take turns.** When a hold does not fit, only one request runs at a time, so the last bit of the limit is usable. A subscriber can go over by at most the unexpected part of the requests already running. Whatever goes over is still recorded.

## When things break

| What breaks | What the subscriber gets | What happens to the count |
|---|---|---|
| The provider fails before answering | The client tries again | Nothing is charged |
| The developer closes the laptop midway | Nothing, they left | We listen to the end and charge the real count |
| One of our gateway servers dies | Another one takes the next request | Its open requests are charged as marked estimates |
| The central ledger is down | Work continues inside a small allowance set aside earlier for each gateway, then stops with "cannot confirm" | Written to disk first, then sent when the ledger returns, counted once |
| A gateway is cut off while the ledger still runs | The same allowance rule | The ledger has already counted that allowance as used, so the split cannot overspend |
| Everything of ours is down | Nothing goes through | Nothing is used |

The rule behind the table: **used + set aside never exceeds the limit when we admit a request, and nobody spends what was not set aside for them.**

## How we prove it

1. A test provider keeps its own private record of true usage: random sizes, slow replies, broken replies, missing counts.
2. Thousands of requests from many subscribers go through several gateways while we kill gateways and the ledger, and cut connections.
3. A separate checker compares the provider's record with our ledger, one request at a time, and prints the worst subscriber window. It fails below 99.95%.
4. The checker is tested too. We drop one charge and double another on purpose, and it must fail.
5. The real `./agent laptop` and `./agent desktop` run against one subscription until both stop.

## A great result

The limit has room for five replies. Laptop and desktop start ten requests together through two gateways, and the ledger is killed halfway. Exactly what was set aside goes through. The ledger returns, both machines show the same amount left, the sixth reply is refused with a clock time, and the checker prints 100% because no reply lost its count.

## Where each fact comes from

- Token counts: the last message of the provider's reply, seen in `dev/fake-provider.mjs`.
- Who is asking: a key per device that belongs to one subscriber. The client already supports this.
- Time: the ledger's clock only. A laptop with a wrong clock changes nothing.
- The weights 1, 0.1 and 5: our choice, shaped like common provider price lists. Not measured.

## Not building

Payments, sign up, a real provider, or a real deployment for 100 million users. That last one is a conversation on the call, with this build as the small version of the same design.
