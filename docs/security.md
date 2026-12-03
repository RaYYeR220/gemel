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
on-chain checks, so they hold across instances. A click that ends up sending nothing gets its orders back.

## Checks before anything is signed

1. The click and order limits. A refusal answers `429` with `Retry-After`.
2. The service guard. It refuses if the reads are stale (or take more than 8 s), the pool is paused, the clearing
   contract owes Reactive or is under its lREACT floor, or a hook on a chain the click sends on owes its callback proxy.
   A hook's debt only delays its own fills. A refusal answers `503 {reason}`, and the buttons show that reason.
3. The action's plan: the side and size of each order. A drain the policy would not act on answers `409`.
4. The signer's funds. The signer needs at least 0.0005 ETH on each chain it sends on. It also needs at least 0.5 USDC
   or 0.0003 gETH in each input its orders take, or the orders' total if that is larger.
5. The limits again, then the click is counted, all within the same tick.
6. Inside the signer lock, the funds are checked again against balances read afresh, less what this instance has
   broadcast and not yet seen confirmed. Two clicks at once cannot both spend the same USDC.

Requests that a browser marks as coming from another site are refused.

## Nonces

Each chain has one async lock. Inside the lock, the nonce is the higher of two counts:

- the send endpoint's pending count;
- this instance's own count (one past the last nonce it broadcast), trusted for 20 s after its last change.

After 20 s, a count gone wrong (a dropped transaction, another instance sending) heals by itself.

The lock is held only until the transactions are broadcast. A click that waits more than 8 s for the lock gets
`503 busy` with `Retry-After`. If a send is refused for its nonce (`nonce too low`, `replacement underpriced`), it is
signed again once, with a fresh nonce. A refused broadcast, or one whose receipt does not come, moves the instance's
count back down to that nonce, so a nonce the chain never took is used again rather than skipped. A burst takes the
Base lock and then the Unichain lock, always in that order.

## Answers within the time limit

A click waits for its receipts for at most 18 s from its arrival; time spent waiting for the lock comes out of that.
An order whose receipt has not come by then is returned as pending with its transaction hash, linked on the page. A
transaction that confirmed without placing an order answers `502` with its hash. A burst returns every transaction it
broadcast: as an order, as pending, or as failed.
