# Security notes: the demo signer

The `/app` page has five buttons that send real testnet orders without a wallet. A server-side key signs them. This
page covers what that key can do and what stops it from being drained.

## The key

- The key lives in one environment variable, `GEMEL_DEMO_KEY`, on the server. Only
  `apps/web/lib/server/demo/signer.ts` reads it. That module starts with `import 'server-only'`, so a build fails if
  any browser code imports it.
- The key signs locally (viem `privateKeyToAccount`) and never leaves the process. Error messages name the variable,
  never its value. Responses carry only an error code. The server log gets an error's name and first line, with
  anything key-shaped masked.
- A unit test (`demo_keyNeverInClientCode`, `demo_keyNeverInBuiltClientChunks`) checks that no client component
  references the variable or the server modules, and that the built client chunks do not contain the variable name or
  the key.
- The key is a testnet-only demo key. It holds a few USDC and a little gETH and ETH per chain, and nothing else.

## What a click can spend

Sizes are fixed: a buy takes 0.2 USDC and a sell 0.00012 gETH. A burst sends five orders of each on the two chains.
The "Empty Base's gETH" button sends one Base buy sized from the pool. It is the smallest buy that takes Base under the
clearing contract's inventory watermark (a quarter of the gETH inventory), plus 10%. Nothing is sent in any of these
cases:

- The buy would cost more than `DEMO_DRAIN_MAX_USDC`, or more than the signer holds.
- The clearing contract's gETH move slot holds the next move back: a move is still under way, or moves are paused after
  a failed one.

The button then shows Base's inventory, the reason, and the last inventory move. A deposit waiting to land also delays
a move; no view exposes that, so the copy says so instead of claiming the move starts at once.

## Limits

| Variable | Default | Meaning |
|---|---|---|
| `DEMO_IP_PER_MIN` | 6 | Clicks per visitor in any 60 s |
| `DEMO_IP_PER_DAY` | 30 | Clicks per visitor per UTC day |
| `DEMO_IP_ORDERS_PER_DAY` | 20 | Orders per visitor per UTC day; a burst counts as 10 |
| `DEMO_DAILY_CAP` | 60 | Orders across all visitors per UTC day; a burst counts as 10 |
| `DEMO_RC_FLOOR_LREACT` | 3 | The clearing contract's lREACT balance below which nothing is sent |
| `DEMO_DRAIN_MAX_USDC` | 6 | The largest buy "Empty Base's gETH" may send |

The visitor is identified by `x-real-ip`, or else the first `x-forwarded-for` entry. An IPv6 address counts by its
/64, so one subscriber's prefix is one visitor. These headers are trusted because the host sets them: on Vercel, the
platform overwrites `x-real-ip` and `x-forwarded-for` with the client's address, so a client cannot choose its own.
Behind a host that passes these headers through from the client, the per-visitor limits would not hold. The global
daily cap and the on-chain checks still would.

The limits are kept in memory, **per server instance**. A host that runs several instances at once multiplies them by
the instance count, and a cold start resets them. The clearing contract's lREACT floor and the signer's own balances are
on-chain checks, so they hold across instances.

A click counts against the limits once it passes its checks. Its orders are given back in two cases only: the click
broadcast nothing, or the send endpoint definitively refused every broadcast it made. Anything that may have reached the
chain counts as consumed. That includes a broadcast that timed out or got a gateway error. The click itself always
counts.

## Checks before anything is broadcast

1. The click and order limits. A refusal answers `429` with `Retry-After`.
2. The service guard. It refuses in any of these cases, answering `503 {reason}`, and the buttons show that reason:
   - its reads did not answer within 8 s, or by 4 s before the click's end, whichever is sooner;
   - the reads are stale;
   - the pool is paused;
   - the clearing contract owes Reactive, or is under its lREACT floor;
   - a hook on a chain the click sends on owes its callback proxy. A hook's debt only delays its own fills.
3. The action's plan: the side and size of each order. A drain the policy would not act on answers `409`.
4. The signer's funds. The signer needs at least 0.0005 ETH on each chain it sends on. It also needs at least 0.5 USDC
   or 0.0003 gETH in each input its orders take, or the orders' total if that is larger.
5. The limits again, then the click is counted, all within the same tick.
6. Inside the signer lock, the funds are checked again, against balances read afresh less what this instance has
   broadcast and not seen confirmed. A broadcast stops counting 3 s after its receipt, or after 150 s without one. On
   one server instance, two clicks at once cannot both spend the same USDC.

Requests that a browser marks as coming from another site are refused.

## Nonces

The demo keeps no nonce count of its own. Each chain has one lock, and a click does this inside it:

1. Read the nonce `n`: the pending transaction count from the chain's send endpoint (`sepolia.base.org`,
   `sepolia.unichain.org`). That endpoint faces the sequencer and counts what it has pooled.
2. Check the funds afresh.
3. Sign `n` (a burst signs `n` to `n + 4`) and broadcast.
4. Keep holding the lock until the endpoint's pending count reaches one past the highest nonce whose broadcast was not
   refused: `n + 1` for a swap, `n + 5` for a burst. The count is polled every 150 ms for at most 2.5 s, and never past
   the click's end. A burst polls both chains at once, holding both locks, until 1.75 s before the click's end.

A count that cannot be read is no nonce: the click answers `503 busy` with `Retry-After`, nothing is signed, and its
orders are given back.

If the count does not move in that time, the lock is released anyway. The next click, on this instance or any other,
reads the count again. So a transaction that was dropped has its nonce used again, and one that was pooled is skipped.

Every demo transaction on a chain carries the same pinned fees:

| Chain | Tip | Fee cap |
|---|---|---|
| Base | 0.002 gwei | 0.1 gwei |
| Unichain | 0.002 gwei | 0.05 gwei |

The caps are far above the testnets' base fees (0.005 and 0.0005 gwei when they were set). Because the fees never
change, a transaction signed again at a nonce the pool already holds can never replace the pooled one: a replacement
must pay more. That happens when the count lags behind the pool. The endpoint then answers `replacement transaction
underpriced`, a refusal. The pooled transaction stands, and the click is refunded.
No transaction is signed again within a click, and no broadcast is repeated.

A burst takes the Base lock and then the Unichain lock, always in that order.

A failed broadcast is sorted as follows:

- **Refused** (not sent): only the validation errors a node returns before a transaction enters its pool. These are
  insufficient funds, intrinsic gas too low, a fee cap below the block's base fee, a gas limit above the block's, an
  invalid sender, `nonce too low` and `replacement transaction underpriced`.
- **Accepted:** `already known`, because the pool holds the transaction.
- **Unknown:** everything else, including a broadcast with no answer within 4.5 s. It counts as sent and is returned
  with its hash.

The broadcast is sent exactly once, to exactly one endpoint: no request retry, and no second endpoint. A second attempt
of a transaction that already reached the pool can come back `nonce too low` (if it was mined in between). That would
read as a refusal and refund an order that was sent. A second endpoint can answer for a different pool. One attempt
keeps the answer, or its absence, true.

## Time limit per click

Each click has 18 s from its arrival.

- **Reads and lock.** Every step before a broadcast must end by 4 s before the click's end: the guard's reads, the
  quote, the wait for the signer lock (at most 8 s), the pending-count read, the fresh balance read and signing. A
  burst's steps end 1.75 s earlier still, for its timing. A click that misses this answers `503 busy` with
  `Retry-After`; it broadcast nothing, so its orders are given back.
- **Requests.** Every request the demo signer makes to an endpoint gives up after 4 s. Reads are tried once more; the
  broadcast is not.
- **Broadcast.** A broadcast is waited for for at most 4.5 s.
- **Receipts.** The pending-count poll stops at the click's end (for a burst, 1.75 s before it), and the receipt wait
  stops at the click's end. An order whose receipt has
  not come by then is returned as pending, with its transaction hash linked on the page.
- **Endpoint outcomes.** A broadcast with no clear answer answers `502` with its hash. A transaction that confirmed
  without placing an order answers `502` with its hash. A broadcast the endpoint refused answers `502`, and nothing was
  sent.
- **Bursts.** A burst returns every transaction it handed to an endpoint: as an order, as pending, or as failed.

When a drain is refused, the last inventory move is waited for for at most 4 s. The answer then goes out without it.

The longest a click can take is the 14 s by which every step before a broadcast must end, plus the 4.5 s broadcast cap:
18.5 s, inside the route's 30 s.
