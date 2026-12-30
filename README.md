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
- **An allowance for bad days.** The ledger gives each gateway a small share, 5% or one request, and already counts it as taken. It starts after the subscriber's first reply of the week, when we know how big a reply is. If the ledger dies, a gateway may spend only that. So work continues for a while without spending the same room twice.

Every setting is in [limits/config.ts](limits/config.ts).

## How we know it is right

```sh
bun test limits          # the rules, and a checker that must catch wrong ledgers
bun limits/prove.ts      # the crash test
```

The crash test starts three gateways, a ledger and a provider that keeps its own private record. It sends thousands of requests while it kills processes, freezes the ledger, cuts the network and loses answers. Then it compares every request with the provider's record.

| Run | Requests compared | Charged wrong | Worst subscriber window |
|---|---|---|---|
| The provider can be asked again for a lost count, eight runs, `SEED=1` to `SEED=8` | 34,202 | 0 | 100% |
| It cannot, like the starter's fake provider, one run | 4,140 | 87, all marked as estimates | 97.94% |

**Read the second row carefully.** When a gateway dies in the middle of a reply and the provider has no way to look the count up later, the real number is gone and we must guess. The guess was about 27% off for each lost reply in this test, so 99.95% holds only if fewer than about 1 in 540 replies lose their count. The crash test loses far more than that on purpose. A real launch needs a provider that can report usage for one request later. Set `PROVIDER_LOOKUP_URL` to use one.

We also broke the code on purpose in five ways: double charging, forgetting requests after a crash, letting everyone in when the ledger is down, not setting room aside, and leaving old holds behind after a reset. The crash test failed each time, as it should.

## Known gaps

- **A burst can go over the limit.** We set aside the largest reply seen this week. Someone who sends only tiny replies and then many huge ones together can pass the limit by more than one request. It is all recorded, and the weekly limit then holds them.
- **One ledger on one disk.** Losing that disk loses the counts. A real launch needs copies.
- **A gateway that never returns** keeps its last requests and its allowance locked until it is back, because it may have spent them. Its requests get an estimate after their 5 hour window ends.
- **An outage across a reset.** A gateway cannot open a new window without the ledger, so it stops until the ledger is back.

## Changes to the client

It now talks to the gateway with a key for each device, and its "Usage limit reached" card understands our refusals. The demo keys in `dev/subscribers.json` are not secrets.

The client is adapted from fx by Vercel Labs. See LICENSE, NOTICE and THIRD_PARTY_NOTICES.md.
