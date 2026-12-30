# Usage limits for a coding agent

One subscription, many coding sessions on many machines. This build counts what they use together, stops them at a **5 hour limit** and a **weekly limit**, tells them when they can continue, and keeps counting correctly when parts of it crash.

It is an answer to [this assignment](https://github.com/Dhruv2mars/agent-assignment). What "correct" means is written in [truth.md](truth.md), and everything that can go wrong is in [cases.md](cases.md).

## Run it

Install [Zig 0.17.1](https://ziglang.org/download/) and [Bun](https://bun.sh). On Windows, use WSL 2. If you ran the starter before, delete the old `.demo` folder.

```sh
zig build
bun limits/start.ts
```

In a second terminal:

```sh
./agent laptop ask "hello" &
./agent desktop ask "hello" &
wait
./agent laptop usage
```

```
5 hour limit  ██████████████████░░  90% left   resets today at 17:26 (in 5 h 0 min)
Weekly limit  ████████████████████  98% left   resets Wed 6 Jan at 12:26 (in 7 d 0 h)
```

`./agent laptop usage --watch` keeps it on screen. To reach the limit quickly, start with room for five replies: `FIVE_HOUR_LIMIT=7000 bun limits/start.ts`.

**Break it.** In the first terminal type `kill ledger`, `start ledger`, `kill gateway-1` and so on. Usage is kept in `.limits/`. Delete that folder to start again.

## How it works

```
laptop  ─┐                 ┌─ gateway 1 ─┐
         ├─ one address ───┤             ├─── model provider
desktop ─┘                 └─ gateway 2 ─┘
                                 │
                              ledger
```

- **The gateway** ([limits/gateway.ts](limits/gateway.ts)) is the only way to the model. It asks the ledger before each request, reads the provider's own count at the end, and writes every step to its own disk before telling the ledger. It never stores message text.
- **The ledger** ([limits/ledger.ts](limits/ledger.ts)) knows what each subscriber has used and what is set aside. Every change is one database transaction.
- **Set aside first, charge later.** A request starts only if its expected cost fits. That is why sessions that start together cannot all spend the same last part.
- **No reply may be longer than what is left.** The gateway tells the provider how long the reply may be. A message that cannot fit by itself is refused at once, with the time it can go. So one huge request at the very end does not slip through.
- **An allowance for bad days.** The ledger gives each gateway a small share, 5% or one request, and already counts it as taken. It starts after the subscriber's first reply of the week, when we know how big a reply is. If the ledger dies, a gateway may spend only that. So work continues for a while without spending the same room twice.

- **Requests that arrive together share one save to disk.** Saving is by far the slowest step. Nobody is answered before the save is done, so a crash cannot undo a yes ([limits/together.ts](limits/together.ts)).

Every setting is in [limits/config.ts](limits/config.ts).

## How we know it is right

```sh
bun test limits          # the rules, and a checker that must catch wrong ledgers
bun limits/prove.ts      # the crash test
bun limits/speed.ts      # the speed test
```

The crash test starts three gateways, a ledger and a provider that keeps its own private record. It sends thousands of requests while it kills processes, freezes the ledger, cuts the network and loses answers. Then it compares every request with the provider's record.

| Run | Requests compared | Charged wrong | Worst subscriber window |
|---|---|---|---|
| The provider can be asked again for a lost count, twelve runs, `SEED=1` to `SEED=12` | 50,345 | 0 | 100% |
| It cannot, like the starter's fake provider, one run | 4,197 | 148, all marked as estimates | 94.79% |

**Read the second row carefully.** When a gateway dies in the middle of a reply and the provider has no way to look the count up later, the real number is gone and we must guess. The guess was about 32% off for each lost reply in this test, so 99.95% holds only if fewer than about 1 in 640 replies lose their count. The crash test loses far more than that on purpose. A real launch needs a provider that can report usage for one request later. Set `PROVIDER_LOOKUP_URL` to use one.

We also broke the code on purpose in five ways: double charging, forgetting requests after a crash, letting everyone in when the ledger is down, not setting room aside, and leaving old holds behind after a reset. The crash test failed each time, as it should.

In the twelve runs, the most anyone went over a limit was 341.5 units, less than a quarter of one demo reply. Before replies were cut to what is left, it was 3,206.9.

## How fast it is

`bun limits/speed.ts` uses a model that answers at once, so it measures only our part. Everything ran on one laptop with one disk (Ryzen 5 5600H): the ledger, the gateways, the model and 200 clients. The first column is the first measurement, where every request was saved to disk alone. The second is two runs of the current code.

| People active | Gateways | Requests a second, before | Now |
|---|---|---|---|
| 100 | 1 | 179 | 2,407 to 3,325 |
| 100 | 2 | 116 | 2,452 to 3,433 |
| 1,000 | 2 | 123 | 1,898 to 2,183 |
| 10,000 | 2 | 103 | 651 to 851 |

It slows down with more active people because every gateway settles every active person's allowance each second. Settling only the ones that changed is the next step.

What this means for 100 million subscribers, with our own guesses: 10 million active a day and 100 requests each is about 12,000 requests a second, and perhaps 60,000 at the peak. At 650 a second for each ledger, the peak needs about 92 ledgers, so about 200 with room to spare. Subscribers never share a count, so the ledgers never need to talk to each other. That split is not built here.

## Known gaps

- **A burst can go over the limit.** We set aside the largest reply seen this week. Each reply is cut to what is left when it starts, but replies that start together can each use that same room. Someone who sends only tiny replies and then many huge ones together can pass the limit by more than one request. It is all recorded, and the weekly limit then holds them.
- **What fits is judged from this week's average message.** An unusual one can miss by a little, and the first message of a week is let in because we have no average yet.
- **One ledger on one disk.** Losing that disk loses the counts. A real launch needs copies.
- **A gateway that never returns** keeps its last requests and its allowance locked until it is back, because it may have spent them. Its requests get an estimate after their 5 hour window ends. If the gateway then comes back with a higher real count, the weekly limit can be passed by that difference.
- **An outage across a reset.** A gateway cannot open a new window without the ledger, so it stops until the ledger is back.

## Changes to the client

It now talks to the gateway with a key for each device, and its "Usage limit reached" card understands our refusals. The demo keys in `dev/subscribers.json` are not secrets.

The client is adapted from fx by Vercel Labs. See LICENSE, NOTICE and THIRD_PARTY_NOTICES.md.
