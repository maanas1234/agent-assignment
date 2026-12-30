# What can go wrong

Each row names the test that covers it. "Crash test" means `bun limits/prove.ts`.

## Counting

| ID | What goes wrong | What must happen | Covered by |
|---|---|---|---|
| C1 | The same news reaches the ledger twice | Counted once | `the same news twice is counted once`, crash test with lost answers |
| C2 | The ledger says yes but the answer is lost | One hold, not two | `a repeated ask sets aside once` |
| C3 | An old message arrives after a newer one | Ignored | `old news that arrives late`, `a late copy of an ask` |
| C4 | The developer leaves midway | The real count is still charged | `leaving just after the start`, crash test |
| C5 | The provider fails before answering | Charged nothing | `a provider failure costs nothing` |
| C6 | The provider breaks midway or sends no count | Estimate, marked, replaced by the real count if we can get it | `a real count replaces an estimate` |
| C7 | A client asks the provider not to send the count | We switch it back on | `a client cannot switch off the count` |
| C8 | An error in one direction hides an error in the other | Both count as errors | `a drop and a double charge do not cancel out` |
| C9 | A provider streams a reply that was not asked to stream | Counted | `a provider that streams without being asked` |
| C10 | The line drops before any answer | Free, unless the provider says it did the work | `no answer at all costs nothing` |
| C11 | A count is lost, but the provider can still be asked | The full hold stays until it answers, or for about 30 tries | Crash test |

## Limits

| ID | What goes wrong | What must happen | Covered by |
|---|---|---|---|
| L1 | Ten requests start in the same instant with room for four | Four go, six wait | `requests that start together` |
| L2 | A little is left, less than one request | One request at a time may use it | `the last bit is usable` |
| L3 | Someone returns at the exact second we named | They get in. One millisecond earlier they do not | `the 5 hour window reopens exactly on time` |
| L4 | Both limits are used up | The later time is given | `when both limits are used up`, `when only the week is used up` |
| L5 | A reply starts before the reset and ends after | It belongs to the old window | `a request belongs to the window it started in` |
| L6 | A clock jumps backwards | Nothing changes | `a clock that jumps back` |
| L7 | An allowance is still out when its window ends | It comes back before a new one is given | `an allowance does not leave a hold behind`, `an allowance is counted in the new week` |
| L8 | One huge message is sent when little is left | Refused at once, with the time it can go | `one huge message at the very end` |
| L9 | A long reply starts when little is left | Cut to what is left | `the last reply may only be as long`, `never passes the limit` |
| L10 | A message is bigger than the whole limit | Refused, and no time is promised | `near the limit, a huge message is refused` |

## Failures

| ID | What goes wrong | What must happen | Covered by |
|---|---|---|---|
| F1 | The ledger dies | Work continues only on what was set aside | `a gateway spends its allowance alone`, crash test |
| F2 | The ledger freezes but keeps its connections | The same as F1 | Crash test |
| F3 | A gateway is cut off while the ledger still runs | Its allowance and running requests stay counted, so no double spending | `a gateway that is only cut off keeps its room`, crash test |
| F4 | A gateway dies with replies running | Another gateway takes over. The lost ones are estimated | `a gateway that never comes back`, crash test |
| F5 | A gateway dies and never returns | Only its small allowance stays locked | `a dead gateway locks only its own allowance` |
| F6 | The ledger file is deleted while gateway files remain | Not handled. Gateways report an error and stop letting requests in once their allowance is gone | Known gap |
| F7 | Many requests share one save to disk, and one of them fails | Only that one is undone | `work that fails is undone alone` |
| F8 | The save itself fails, or we crash before it ends | Nobody in it was told yes, so nothing is lost | `when the save itself fails`, crash test |

## Abuse

| ID | What goes wrong | What must happen | Covered by |
|---|---|---|---|
| A1 | A wrong key | Refused | `an unknown key gets nothing` |
| A2 | Hundreds of requests at once | At most 100 running per subscriber, or per gateway while the ledger is down | `one subscriber cannot run more`, `the same cap on running requests` |
| A3 | Small replies first, then many huge ones together | Can go over by more than one request. Recorded, and bounded by the weekly limit | Known gap, see the README |
| A4 | Another subscriber's use leaks into yours | Never | `two devices share one limit`, crash test compares each subscriber |
| A5 | A bad request, or a model that is not in the plan | Refused before it reaches the provider | `bad requests never reach the provider` |
| A6 | The client asks for a longer reply under a second name | Both names get our length | `near the limit, a huge message is refused` |
